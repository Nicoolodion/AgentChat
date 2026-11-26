"""
Sandbox egress policy — default-deny outbound network access for user code.

The sandbox container has broad network reach (bridge network in dev, a VPN
tunnel in prod). Prompt-injected code in `ipython`/`shell` could otherwise probe
internal services (192.168.x.x, cloud metadata, docker bridge peers). The web
tools already carry their own SSRF guard; this module extends the same
philosophy to arbitrary code execution.

Policy (enforced at DNS + socket level):
  - Public internet: allowed on ANY port (any address not in a
    private/loopback/link-local range).
  - Loopback (localhost / 127.0.0.0/8 / ::1): allowed, so a session can talk to
    the dev server / HTTP app it just started itself, EXCEPT the sandbox's own
    service ports (SANDBOX_SERVICE_PORTS, default 8080 = this API server), which
    user code must never reach.
  - LAN docker services the agent legitimately talks to (by hostname/IP+port):
    searxng for web_search, the local OCR/whisper engines (8181/8182).
  - Everything else (RFC1918, link-local, CGNAT, cloud metadata, .local/.internal
    hostnames resolving to private IPs) is blocked.

Set SANDBOX_EGRESS_MODE=off to disable (local-lab setups where the sandbox must
reach LAN hosts). Default is enforce.
"""

import ipaddress
import os
import socket
from typing import Iterable

EGRESS_MODE = os.environ.get("SANDBOX_EGRESS_MODE", "enforce").strip().lower()

# Ports the sandbox legitimately connects to on allowlisted LAN services. This
# is a LAN allowlist only: public hosts are reachable on any port.
DEFAULT_ALLOWED_PORTS = {80, 443, 8080, 8181, 8182}
_ALLOWED_PORTS = set(DEFAULT_ALLOWED_PORTS)
_extra_ports = os.environ.get("SANDBOX_EGRESS_ALLOWED_PORTS", "")
for _p in _extra_ports.split(","):
    _p = _p.strip()
    if _p.isdigit():
        _ALLOWED_PORTS.add(int(_p))

# Hostnames that resolve to LAN/docker services the sandbox may reach.
ALLOWED_HOSTS = {
    "searxng",
    "searxng:8080",
}

# Loopback (localhost) is generally allowed so user code can reach servers it
# started itself (dev servers, local HTTP APIs). Excluded are the sandbox's own
# root-run services, which must not be reachable from user code.
LOCAL_ENGINE_PORTS = {8181, 8182}


def _sandbox_service_ports() -> set[int]:
    """Ports of the sandbox's own root-run services (never loopback-allowed).

    Defaults to the API server port (8080, overridable with SANDBOX_PORT) plus
    any explicit SANDBOX_SERVICE_PORTS list.
    """
    ports: set[int] = {8080}
    for raw in (
        os.environ.get("SANDBOX_PORT", ""),
        os.environ.get("SANDBOX_SERVICE_PORTS", ""),
    ):
        for part in raw.split(","):
            part = part.strip()
            if part.isdigit():
                ports.add(int(part))
    return ports


SANDBOX_SERVICE_PORTS = _sandbox_service_ports()
# Unprivileged ports only: nothing above 1023 is a sandbox infrastructure port
# other than the explicit service ports above.
LOOPBACK_MIN_PORT = 1024

# CIDR ranges that are never allowed as arbitrary egress destinations.
BLOCKED_NETS = [
    ipaddress.ip_network("0.0.0.0/8"),
    ipaddress.ip_network("10.0.0.0/8"),
    ipaddress.ip_network("100.64.0.0/10"),   # CGNAT
    ipaddress.ip_network("127.0.0.0/8"),     # loopback
    ipaddress.ip_network("169.254.0.0/16"),  # link-local / cloud metadata
    ipaddress.ip_network("172.16.0.0/12"),
    ipaddress.ip_network("192.0.0.0/24"),
    ipaddress.ip_network("192.168.0.0/16"),
    ipaddress.ip_network("198.18.0.0/15"),
    ipaddress.ip_network("224.0.0.0/4"),     # multicast
    ipaddress.ip_network("240.0.0.0/4"),     # reserved
    ipaddress.ip_network("::/128"),          # unspecified
    ipaddress.ip_network("::1/128"),         # loopback
    ipaddress.ip_network("fc00::/7"),        # unique-local
    ipaddress.ip_network("fe80::/10"),       # link-local
    ipaddress.ip_network("ff00::/8"),        # multicast
]

# Addresses that count as "the machine itself" for the loopback rule.
# 0.0.0.0 / :: are the "unspecified" address; connecting to them reaches the
# local machine on Linux, which is how many dev servers print their URL.
_LOOPBACK_NETS = (
    ipaddress.ip_network("127.0.0.0/8"),
    ipaddress.ip_network("::1/128"),
    ipaddress.ip_network("0.0.0.0/32"),
    ipaddress.ip_network("::/128"),
    # IPv4-mapped loopback (::ffff:127.0.0.1) as Python reports it on
    # dual-stack sockets.
    ipaddress.ip_network("::ffff:127.0.0.0/104"),
)

# Hostnames that may ONLY be reached via the allowlisted LAN services
# (e.g. docker-internal names). Anything else that resolves to a blocked range
# is rejected.
_LAN_ONLY_HOST_SUFFIXES = (".internal", ".local", ".lan", ".docker.internal")


class EgressBlockedError(PermissionError):
    """Raised when user code attempts a connection the sandbox policy forbids."""


def _host_is_allowed_lan(host: str, port: int) -> bool:
    """True when the host is one of the sandbox's legitimate LAN services."""
    if port not in _ALLOWED_PORTS:
        return False
    host = host.strip().lower()
    # Docker-internal service names (searxng).
    if host in ALLOWED_HOSTS or host.split(":")[0] in ALLOWED_HOSTS:
        return True
    # Local OCR/whisper engines (loopback) — only on their own ports.
    if port in LOCAL_ENGINE_PORTS:
        if host in ("localhost", "::1", "127.0.0.1"):
            return True
        try:
            if ipaddress.ip_address(host.split("%")[0]).is_loopback:
                return True
        except ValueError:
            pass
    return False


def is_private_ip(ip: str) -> bool:
    """True when the IP literal is in a blocked/private range."""
    try:
        addr = ipaddress.ip_address(str(ip).split("%")[0])
    except ValueError:
        return True  # not parseable -> treat as unsafe
    return any(addr in net for net in BLOCKED_NETS)


def is_loopback_ip(ip: str) -> bool:
    """True when the IP literal belongs to the machine itself (127/8, ::1)."""
    try:
        addr = ipaddress.ip_address(str(ip).split("%")[0])
    except ValueError:
        return False
    return any(addr in net for net in _LOOPBACK_NETS)


def is_loopback_port_allowed(port: int) -> bool:
    """Loopback is allowed for user services, never for sandbox infrastructure."""
    try:
        port = int(port)
    except (TypeError, ValueError):
        return False
    return LOOPBACK_MIN_PORT <= port <= 65535 and port not in SANDBOX_SERVICE_PORTS


def _ips_for_host(host: str) -> Iterable[str]:
    """Resolve a host to IP literals (all A/AAAA records)."""
    host = host.strip().strip("[]")
    if not host:
        return []
    # Bare IP literal — no DNS needed.
    try:
        ipaddress.ip_address(host)
        return [host]
    except ValueError:
        pass
    try:
        infos = socket.getaddrinfo(host, None, proto=socket.IPPROTO_TCP)
        return {info[4][0] for info in infos}
    except socket.gaierror:
        return []


def is_egress_allowed(host: str, port: int) -> bool:
    """Decide whether a connection to (host, port) may proceed.

    Blocks DNS-rebinding the same way the web-tools SSRF guard does: the
    hostname is resolved here and every resolved address must be acceptable.
    """
    if EGRESS_MODE == "off":
        return True
    try:
        port = int(port)
    except (TypeError, ValueError):
        return False
    if port <= 0 or port > 65535:
        return False

    host = host.strip().lower()
    if _host_is_allowed_lan(host, port):
        return True

    ips = list(_ips_for_host(host))
    if not ips:
        return False  # unresolvable -> deny

    blocked = [ip for ip in ips if is_private_ip(ip)]
    if not blocked:
        # Public destination: allowed on any port (matches the documented
        # policy; the old port allowlist wrongly also gated public hosts).
        return True
    if all(is_loopback_ip(ip) for ip in blocked):
        # The session's own machine: allow its user-started services, deny the
        # sandbox API/engine ports.
        return is_loopback_port_allowed(port)
    return False


def assert_egress_allowed(host: str, port: int) -> None:
    """Raise EgressBlockedError when (host, port) is not allowed."""
    if not is_egress_allowed(host, port):
        raise EgressBlockedError(
            f"egress to {host}:{port} denied by sandbox network policy "
            f"(SANDBOX_EGRESS_MODE={EGRESS_MODE})"
        )
