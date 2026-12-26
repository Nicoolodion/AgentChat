"""
Persistent, streaming, leak-proof Python execution for the agent sandbox.

Each session keeps its variables across calls by serializing the interpreter
globals to disk (dill when available, JSON fallback) between executions.

A fresh `python -c` subprocess runs each code block under its own OS process
group (``start_new_session=True``). On timeout the *whole process group* is
killed (SIGKILL), so child processes the user's code spawned (multiprocessing,
``subprocess.Popen``, C threads holding the GIL) are cleaned up reliably
instead of leaking.

Output is streamed line-by-line in real time. The wrapper marks its final
result JSON with a sentinel token so the manager can distinguish code output
from the result record.
"""

import base64
import io
import ipaddress
import json
import os
import queue
import re
import shlex
import signal
import socket
import subprocess
import sys
import threading
import time
from pathlib import Path
from typing import Any, Callable, Optional

MAX_OUTPUT_SIZE = 10 * 1024 * 1024  # 10MB
MAX_EXECUTION_TIME = int(os.environ.get("SANDBOX_MAX_EXECUTION_TIME", "300"))
# Wall-clock bound for one DNS lookup in the shell egress pre-scan. getaddrinfo
# has no timeout of its own and the pre-scan runs inside the single-threaded
# sandbox API, so a stalled resolver must never stall the whole sandbox.
_DNS_TIMEOUT_SECONDS = float(os.environ.get("SANDBOX_DNS_TIMEOUT", "2"))

# Sentinel wrapping the final result JSON. Uses an unlikely byte sequence so
# user output is never mistaken for the result record.
_RESULT_TOKEN = "\x1e__SANDBOX_RESULT__\x1e"

# Environment variables whose names look like secrets/credentials are stripped
# from the environment inherited by user code so a compromised session cannot
# exfiltrate provider keys or other secrets via /proc/self/environ or os.environ.
_SECRET_ENV_RE = re.compile(
    r"(PASS|SECRET|TOKEN|CREDENTIAL|API[_-]?KEY|PRIVATE[_-]?KEY|ACCESS[_-]?KEY|"
    r"SIGNING[_-]?KEY|CONNECTION|DSN|DATABASE|DB_(URL|DSN|NAME|USER|PASSWORD)|"
    r"CERT|CLIENT[_-]?SECRET)",
    re.IGNORECASE,
)


def build_sanitized_env(
    base: Optional[dict] = None,
    *,
    session_workspace: Optional[Path] = None,
    keep: tuple = (),
) -> dict:
    """Return a copy of the environment with secret-bearing variables removed.

    Runtime/runtime-support variables (PATH, HOME, TMPDIR, locale, NUGET_*, the
    matplotlib backend, WORKSPACE_DIR) are preserved; anything else matching a
    secret-shaped name is dropped so it is not handed to user code.
    """
    env = dict(base if base is not None else os.environ)
    for k in list(env):
        if k in keep:
            continue
        if _SECRET_ENV_RE.search(k):
            del env[k]
    if session_workspace is not None:
        env["WORKSPACE_DIR"] = str(session_workspace)
    return env


def ensure_session_dirs(session_id: str, workspace_root: Path) -> Path:
    session_workspace = workspace_root / session_id
    for sub in ("upload", "output", "temp"):
        (session_workspace / sub).mkdir(parents=True, exist_ok=True)
    return session_workspace


# ── Shared egress helpers ─────────────────────────────────────────────────────
# Pure/stdlib-only helpers shared by the execution wrapper and by the shell
# pre-scan in sandbox_server.py. They live here (not in egress_policy) so they
# can be unit-tested without the server's heavy imports. The blocked ranges
# mirror egress_policy.BLOCKED_NETS; keep the two in sync.
_BLOCKED_HOST_NETS = (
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
)

# URL authority and bare host:port tokens. The bare form requires a dotted
# hostname or an IPv4 literal so clock times (``12:30``) and option flags are
# not mistaken for a network target.
_URL_RE = re.compile(r"([A-Za-z][A-Za-z0-9+.\-]*)://([^\s/'\"`<>]+)", re.IGNORECASE)
_BARE_HOSTPORT_RE = re.compile(
    r"(?<![A-Za-z0-9_.-])([A-Za-z][A-Za-z0-9.-]*|(?:\d{1,3}\.){3}\d{1,3}):(\d{1,5})(?![0-9])"
)
# scp/rsync/git "user@host:/path" form (no port).
_SCP_TARGET_RE = re.compile(r"[^\s@]+@(\[[^\]\s]+\]|[A-Za-z0-9_.\-]+):")

# URL schemes and their default ports (None = port unknown).
_URL_DEFAULT_PORTS = {
    "http": 80,
    "https": 443,
    "ws": 80,
    "wss": 443,
    "ftp": 21,
    "ftps": 990,
    "sftp": 22,
    "ssh": 22,
    "git": 9418,
}

# Programs that take a network target as a bare argument. Only for these is a
# bare private-IP/hostname token treated as an egress target; anywhere else
# (grep/sed/echo/cat writing a config file...) a private IP is just data and
# must not be blocked.
_NET_CLIENT_PROGRAMS = {
    "curl", "curl.exe", "wget", "wget2", "nc", "ncat", "netcat", "telnet",
    "ssh", "scp", "sftp", "ftp", "lftp", "ping", "ping6", "traceroute",
    "tracert", "mtr", "dig", "nslookup", "host", "whois", "socat", "nmap",
    "aria2c", "yt-dlp", "youtube-dl", "smbclient", "smbget", "showmount",
    "snmpwalk", "snmpget", "ldapsearch", "mysql", "psql", "redis-cli",
    "mongosh", "mongo", "openssl", "grpcurl", "kcat", "kafkacat",
    "mosquitto_pub", "mosquitto_sub", "autossh", "sshpass", "rpcclient",
    "nmblookup", "mount.cifs", "rsync", "git", "svn", "hg",
}

# Programs where a bare single-label argument really is a host (``ssh app``,
# ``ping searxng``). For the others a single label is a subcommand/flag value
# (``openssl req``, ``mysql --help``), so it must not trigger a DNS lookup.
_SINGLE_LABEL_HOST_PROGRAMS = {
    "ssh", "scp", "sftp", "ftp", "lftp", "ping", "ping6", "nc", "ncat",
    "netcat", "telnet", "rsync", "dig", "nslookup", "host", "whois", "nmap",
    "autossh", "sshpass", "smbclient", "showmount", "rpcclient", "nmblookup",
}

# Flags whose value IS the target host.
_HOST_FLAGS = {"-h", "--host", "--hostname", "--url", "--server", "-u", "--connect"}

# Common file extensions: a dotted token like "report.docx" is a file, not a
# hostname, and must not cost a DNS lookup.
_FILE_EXT_RE = re.compile(
    r"\.(?:pem|key|crt|csr|txt|md|json|csv|tsv|log|py|sh|bash|js|ts|cs|csproj|"
    r"html?|xml|ya?ml|toml|ini|cfg|conf|zip|tar|gz|tgz|bz2|xz|7z|rar|docx?|"
    r"xlsx?|pptx?|pdf|png|jpe?g|gif|svg|webp|bmp|mp3|mp4|wav|avi|mov|db|sqlite|"
    r"whl|egg|so|dll|exe|dylib|bin|class|jar|lock)$",
    re.IGNORECASE,
)
_HOSTNAME_RE = re.compile(
    r"^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?"
    r"(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$"
)


def _is_ip_literal(tok: str) -> bool:
    try:
        ipaddress.ip_address((tok or "").strip("[]").split("%")[0])
        return True
    except ValueError:
        return False


def _is_host_candidate(tok: str, program: str) -> bool:
    """True when a bare command token is plausibly a host to connect to."""
    tok = (tok or "").strip()
    if not tok or tok in (".", ".."):
        return False
    if tok.startswith(("-", "/", ".", "~", "$", "%", "*", "{", "'", '"')):
        return False
    if "/" in tok or "\\" in tok:
        return False
    if tok.isdigit() or _FILE_EXT_RE.search(tok):
        return False
    if _is_ip_literal(tok):
        return True
    if tok.lower() == "localhost":
        return True
    if _HOSTNAME_RE.match(tok):
        return True
    if program in _SINGLE_LABEL_HOST_PROGRAMS and re.fullmatch(
        r"[A-Za-z][A-Za-z0-9_-]*", tok
    ):
        return True
    return False


# curl/wget flags that pin an address (or bypass TLS/address checks) even for a
# public URL. Matched as whole flags only: the old unanchored "-k" also matched
# innocuous arguments like "--key", "--keep-*" or "report-keys.md" and blocked
# perfectly valid commands.
_EGRESS_BYPASS_FLAGS = re.compile(
    r"(?:^|[\s\"'=])"
    r"(?:--resolve|--connect-to|--interface|--dns-servers|--local-port|"
    r"--bind-address|--interface-address)"
    r"(?=$|[\s\"'=:])", re.IGNORECASE,
)

# Python one-liners from the shell bypass the wrapper's socket guard, so a
# private target inside a python -c/heredoc invocation must still be caught.
_PY_NETWORK_RE = re.compile(
    r"\b(python3?|pypy3?)\b.*\b(socket|requests|urllib|http\.client|httpx|aiohttp|"
    r"ftplib|smtplib|telnetlib|paramiko)\b",
    re.IGNORECASE | re.DOTALL,
)


def _host_port_from_authority(authority: str) -> tuple[str, Optional[int]]:
    """Split a URL authority / host:port token into (host, port|None)."""
    authority = (authority or "").strip()
    if "@" in authority:
        authority = authority.rsplit("@", 1)[1]
    if authority.startswith("["):
        end = authority.find("]")
        host = authority[1:end] if end != -1 else authority.strip("[]")
        rest = authority[end + 1:] if end != -1 else ""
        port = rest[1:] if rest.startswith(":") else ""
        return host, int(port) if port.isdigit() else None
    if authority.count(":") == 1:
        host, _, port = authority.partition(":")
        if port.isdigit():
            return host, int(port)
    return authority.split(":", 1)[0], None


def is_private_host_literal(host: str) -> bool:
    """True when ``host`` is an IP literal in a blocked range.

    Hostnames are not resolved here and always return False — callers that need
    DNS-aware blocking use :func:`hostname_is_blocked`.
    """
    host = (host or "").strip().strip("[]")
    if not host:
        return False
    try:
        addr = ipaddress.ip_address(host.split("%")[0])
    except ValueError:
        return False
    return any(addr in net for net in _BLOCKED_HOST_NETS)


def is_loopback_host_literal(host: str) -> bool:
    """True when ``host`` is an IP literal on the loopback range."""
    host = (host or "").strip().strip("[]")
    if not host:
        return False
    try:
        addr = ipaddress.ip_address(host.split("%")[0])
    except ValueError:
        return False
    return (
        addr.is_loopback
        or addr.is_unspecified
        or (addr.version == 6 and addr.ipv4_mapped is not None and addr.ipv4_mapped.is_loopback)
    )


def extract_shell_hosts(command: str) -> set[str]:
    """Extract candidate hostnames from ``http(s)://`` URLs and bare
    ``host:port`` tokens in a shell command. Pure string work (no DNS)."""
    return {host for host, _port in extract_shell_targets(command)}


def _iter_simple_commands(command: str) -> list[list[str]]:
    """Split a shell command into simple commands (token lists)."""
    try:
        lexer = shlex.shlex(command or "", posix=True, punctuation_chars=";&|()")
        lexer.whitespace_split = True
        tokens = list(lexer)
    except ValueError:
        tokens = re.split(r"(\s+|[;&|()])", command or "")
    out: list[list[str]] = []
    cur: list[str] = []
    for tok in tokens:
        if tok in (";", "&&", "||", "|", "&", "(", ")"):
            if cur:
                out.append(cur)
                cur = []
        elif tok.strip():
            cur.append(tok)
    if cur:
        out.append(cur)
    return out


_WRAPPER_PROGRAMS = {"sudo", "env", "command", "exec", "time", "nohup", "nice", "xargs"}


def _program_info(tokens: list[str]) -> tuple[str, int]:
    """(program basename, token index) of a simple command.

    Skips VAR=value prefixes and wrapper programs (sudo/env/nohup/...).
    """
    for idx, tok in enumerate(tokens):
        if "=" in tok and not tok.startswith("-") and tok.split("=", 1)[0].isidentifier():
            continue  # VAR=value prefix
        if tok in _WRAPPER_PROGRAMS:
            continue
        return tok.rsplit("/", 1)[-1].lower(), idx
    return "", 0


def extract_shell_targets(command: str) -> set[tuple[str, Optional[int]]]:
    """Extract network targets ``(host, port|None)`` from a shell command.

    Sources:
      * every ``scheme://authority`` URL (default ports filled in per scheme),
      * every bare ``host:port`` token,
      * ``user@host:path`` (scp/rsync/git) tokens,
      * bare host/IP arguments of network client programs (curl, ssh, nc...).

    A private IP inside a non-network command (``grep 10.0.0.5 log``,
    ``sed -i 's/10.0.0.1/…/'``, writing a config file) is NOT a target.
    """
    command = command or ""
    targets: set[tuple[str, Optional[int]]] = set()

    for match in _URL_RE.finditer(command):
        host, port = _host_port_from_authority(match.group(2))
        if host:
            scheme = match.group(1).lower()
            if port is None:
                port = _URL_DEFAULT_PORTS.get(scheme)
            targets.add((host, port))

    for match in _BARE_HOSTPORT_RE.finditer(command):
        targets.add((match.group(1), int(match.group(2))))

    for match in _SCP_TARGET_RE.finditer(command):
        host = match.group(1).strip("[]")
        if host:
            targets.add((host, None))

    for tokens in _iter_simple_commands(command):
        program, prog_idx = _program_info(tokens)
        if program not in _NET_CLIENT_PROGRAMS:
            continue
        # Tokens that are an option VALUE are not targets (``ssh -i key.pem``,
        # ``openssl req --key foo``); host flags are.
        expect_value = False
        expect_host = False
        for tok in tokens[prog_idx + 1:]:
            if not tok:
                continue
            if tok.startswith("@") and program in ("dig", "nslookup"):
                # `dig @10.0.0.5 example.com`
                server = tok[1:]
                if _is_host_candidate(server, program):
                    targets.add((server.strip("[]"), 53))
                continue
            if tok.startswith("-"):
                if "=" in tok:
                    continue  # --flag=value
                if tok in _HOST_FLAGS:
                    expect_host = True
                else:
                    expect_value = True
                continue
            if expect_value:
                expect_value = False
                continue
            host_tok = tok.split("@", 1)[1] if "@" in tok else tok
            if _URL_RE.match(host_tok):
                continue  # already handled above
            if ":" in host_tok:
                head, _, tail = host_tok.partition(":")
                if tail.startswith("/") or tail.startswith("~"):
                    head = head.strip("[]")
                    if head and _is_host_candidate(head, program):
                        targets.add((head, None))
                    expect_host = False
                    continue
                host, port = _host_port_from_authority(host_tok)
                if host and _is_host_candidate(host.strip("[]"), program):
                    targets.add((host.strip("[]"), port))
                expect_host = False
                continue
            if expect_host:
                expect_host = False
                expect_value = False
                if _is_host_candidate(host_tok, program):
                    targets.add((host_tok.strip("[]"), None))
                continue
            if _is_host_candidate(host_tok, program):
                targets.add((host_tok.strip("[]"), None))
            expect_value = False

    return targets


def _resolve_bounded(host: str) -> list[str]:
    """Resolve ``host`` to IP literals with a hard wall-clock bound.

    The shell pre-scan runs synchronously inside the (single-threaded) sandbox
    API, and getaddrinfo has no timeout: a slow/unreachable resolver would stall
    the whole sandbox. On timeout the host is treated as unresolvable (allowed
    by callers, like a plain DNS failure) — this is defense-in-depth, not a
    security boundary.
    """
    result: dict[str, list[str]] = {}

    def _work() -> None:
        try:
            infos = socket.getaddrinfo(host, None)
        except Exception:
            result["ips"] = []
            return
        ips: list[str] = []
        for info in infos:
            try:
                ips.append(str(info[4][0]))
            except (IndexError, TypeError):
                continue
        result["ips"] = ips

    worker = threading.Thread(target=_work, daemon=True)
    worker.start()
    worker.join(_DNS_TIMEOUT_SECONDS)
    if worker.is_alive():
        return []
    return result.get("ips", [])


def hostname_is_blocked(host: str) -> bool:
    """True when ``host`` is a blocked IP literal or DNS-resolves to one.

    Loopback-aware: see :func:`shell_target_is_blocked` for the port-aware
    decision used by the shell pre-scan. DNS failure returns False: the shell
    command's own connect then fails, or the name is genuinely unreachable, so
    there is nothing to block.
    """
    host = (host or "").strip().strip("[]")
    if not host:
        return False
    if is_private_host_literal(host):
        return not is_loopback_host_literal(host)
    for ip in _resolve_bounded(host):
        if is_private_host_literal(ip) and not is_loopback_host_literal(ip):
            return True
    return False


def _loopback_port_allowed(port: Optional[int]) -> bool:
    """Port-aware loopback rule, shared with egress_policy."""
    try:
        import egress_policy as _egress
    except Exception:  # pragma: no cover - egress_policy always ships alongside
        return port is not None and 1024 <= port <= 65535
    if port is None:
        # Unknown port: a loopback target without a port is not a meaningful
        # egress destination (e.g. `ping 127.0.0.1`); allow it.
        return True
    return _egress.is_loopback_port_allowed(port)


def shell_target_is_blocked(host: str, port: Optional[int] = None) -> bool:
    """Port-aware blocked decision for one extracted shell target."""
    host = (host or "").strip().strip("[]")
    if not host:
        return False
    if is_private_host_literal(host):
        if is_loopback_host_literal(host):
            return not _loopback_port_allowed(port)
        return True
    for ip in _resolve_bounded(host):
        if not is_private_host_literal(ip):
            continue
        if is_loopback_host_literal(ip):
            if not _loopback_port_allowed(port):
                return True
            continue
        return True
    return False


def shell_command_has_blocked_egress(command: str) -> bool:
    """True when a shell command visibly targets a forbidden address.

    Blocks private/LAN/metadata destinations, DNS names that resolve to them,
    and curl/wget flags that pin an address. Loopback is allowed (a session may
    query the dev server it started itself) except on the sandbox's own service
    ports. Private IP literals in non-network commands are treated as data.

    This is defense-in-depth string matching, NOT a security boundary: the real
    containment is the per-session UID + container netns + host/VPN firewall,
    and the socket-level guard for `ipython`.
    """
    if _EGRESS_BYPASS_FLAGS.search(command or ""):
        return True
    for host, port in extract_shell_targets(command):
        if shell_target_is_blocked(host, port):
            return True
    # `python3 -c 'socket.connect(...)'` from the shell skips the wrapper guard,
    # so scan bare private IP literals there too.
    if _PY_NETWORK_RE.search(command or ""):
        for lit in re.findall(
            r"(?<![\w.])(?:\d{1,3}\.){3}\d{1,3}(?![\w.])", command or ""
        ):
            if is_private_host_literal(lit) and not is_loopback_host_literal(lit):
                return True
    return False


def _build_wrapper(code: str, session_workspace: Path) -> str:
    """Build the Python wrapper script that runs user code and prints a
    sentinel-delimited result JSON as its final line.

    User ``print()`` output goes straight to the real stdout (flushed) so the
    manager can stream it as it happens. The wrapper only redirects stderr to a
    buffer (so tracebacks/warnings are captured into the result) and writes
    the final result via the sentinel.
    """
    ws = str(session_workspace)
    local_libs = os.path.join(ws, "python_libs")
    lib_dir = str(Path(__file__).resolve().parent)
    return f'''
import sys, json, base64, io, os, traceback, time

os.chdir({ws!r})
os.environ["WORKSPACE_DIR"] = {ws!r}

local_libs = {local_libs!r}
if local_libs not in sys.path:
    sys.path.insert(0, local_libs)

# Server lib dir (egress_policy.py lives here). Inserted after local_libs and at
# index 0 so a user-writable python_libs/egress_policy.py cannot shadow the real
# policy. Without this, the empty sys.path entry for `-c` tracks the CWD (which
# we changed to the session workspace above), the import fails, and the egress
# guard below silently no-ops.
lib_dir = {lib_dir!r}
if lib_dir not in sys.path:
    sys.path.insert(0, lib_dir)

TOKEN = {_RESULT_TOKEN!r}

# ── Egress policy (default-deny outbound) ─────────────────────────────────
# Patch the network chokepoints user code reaches through the `socket` module:
#   * socket.create_connection — requests/urllib3/http.client high level
#   * socket.socket.connect / connect_ex — raw socket() users
#   * socket.getaddrinfo / gethostbyname — DNS resolution of blocked names
#   * HTTPConnection.connect — belt-and-braces for http.client
# The policy (public-internet + allowlisted LAN services + loopback user
# services, minus the sandbox's own service ports) lives in egress_policy.py;
# SANDBOX_EGRESS_MODE=off disables it for LAN-lab setups.
#
# Honest limitation: this is defense-in-depth, NOT a security boundary. Code
# that does not go through the `socket` module — libc connect(2) via ctypes, a
# C extension that opens its own fd, or `_socket` used directly — is not
# covered. The real containment is the container network namespace plus the
# host/gluetun firewall.
try:
    import socket as _socket
    import threading as _threading
    import egress_policy as _egress

    _egress_tls = _threading.local()

    def _guard_host_port(host, port):
        if host:
            _egress.assert_egress_allowed(host, port)

    def _guard_sockaddr(family, address):
        # Only INET/INET6 connect() addresses carry (host, port); AF_UNIX and
        # friends are local filesystem paths.
        if family not in (_socket.AF_INET, _socket.AF_INET6):
            return
        if isinstance(address, tuple) and len(address) >= 2:
            # connect() receives the post-DNS numeric address, not the original
            # hostname. For an allowlisted LAN service (searxng) the resolved
            # bridge IP is private, so a bare re-check would reject it even
            # though the hostname lookup already passed. Let connect() through
            # to any IP that an allowed lookup returned.
            if address[0] in getattr(_egress_tls, "allowed_ips", ()):
                return
            _guard_host_port(address[0], address[1])

    _orig_create_connection = _socket.create_connection
    def _guarded_create_connection(address, *a, **kw):
        if isinstance(address, tuple) and len(address) >= 2:
            _guard_host_port(address[0], address[1])
        return _orig_create_connection(address, *a, **kw)
    _socket.create_connection = _guarded_create_connection

    _orig_socket_connect = _socket.socket.connect
    def _guarded_socket_connect(self, address, *a, **kw):
        _guard_sockaddr(self.family, address)
        return _orig_socket_connect(self, address, *a, **kw)
    _socket.socket.connect = _guarded_socket_connect

    _orig_socket_connect_ex = _socket.socket.connect_ex
    def _guarded_socket_connect_ex(self, address, *a, **kw):
        _guard_sockaddr(self.family, address)
        return _orig_socket_connect_ex(self, address, *a, **kw)
    _socket.socket.connect_ex = _guarded_socket_connect_ex

    _orig_getaddrinfo = _socket.getaddrinfo
    def _guarded_getaddrinfo(host, *a, **kw):
        infos = _orig_getaddrinfo(host, *a, **kw)
        # Reject names that resolve into a blocked range. The port-aware policy
        # also keeps allowlisted LAN services (searxng:8080, loopback engine
        # ports) reachable. Re-entrancy guard: the policy resolves via
        # getaddrinfo(host, None); that inner call skips the check, and this
        # flag makes it explicit.
        port = kw.get("port", a[0] if a else None)
        if host and port is not None and not getattr(_egress_tls, "checking", False):
            try:
                port = int(port)
            except (TypeError, ValueError):
                port = None
            if port is not None:
                _egress_tls.checking = True
                try:
                    _egress.assert_egress_allowed(host, port)
                finally:
                    _egress_tls.checking = False
                # Lookup passed the policy: remember the resolved IPs so the
                # subsequent numeric connect() to one of them (the normal
                # create_connection path) is not re-blocked. Only IPs from an
                # allowed lookup are added, so a direct connect() to a private
                # IP literal stays blocked.
                allowed = getattr(_egress_tls, "allowed_ips", None)
                if allowed is None:
                    allowed = set()
                    _egress_tls.allowed_ips = allowed
                for info in infos:
                    try:
                        allowed.add(info[4][0])
                    except (IndexError, TypeError):
                        pass
        return infos
    _socket.getaddrinfo = _guarded_getaddrinfo

    if hasattr(_socket, "gethostbyname"):
        _orig_gethostbyname = _socket.gethostbyname
        _ghb_allowed = {{"localhost"}} | set(getattr(_egress, "ALLOWED_HOSTS", ()))
        def _guarded_gethostbyname(host):
            ip = _orig_gethostbyname(host)
            if _egress.is_private_ip(ip) and (host or "").strip().lower() not in _ghb_allowed:
                raise _egress.EgressBlockedError(
                    "gethostbyname(%r) resolves to blocked address %s" % (host, ip)
                )
            return ip
        _socket.gethostbyname = _guarded_gethostbyname

    # http.client (and urllib.request, which reuses its HTTPConnection) builds
    # its own socket; patch connect once, with the original bound to avoid the
    # loop-closure pitfall of reassigning it per iteration.
    try:
        import http.client as _http_client
        _orig_http_connect = _http_client.HTTPConnection.connect
        def _guarded_http_connect(self, *ca, **ckw):
            _egress.assert_egress_allowed(self.host, self.port)
            return _orig_http_connect(self, *ca, **ckw)
        _http_client.HTTPConnection.connect = _guarded_http_connect
    except Exception:
        pass
except Exception:
    pass

# Restore persisted globals from the previous call.
exec_globals = {{"__name__": "__main__", "__builtins__": __builtins__}}
state_file = os.path.join({ws!r}, ".session_state.pkl")
json_state_file = os.path.join({ws!r}, ".session_globals.json")

restored = {{}}
try:
    import dill  # type: ignore
    if os.path.exists(state_file):
        with open(state_file, "rb") as f:
            restored = dill.load(f) or {{}}
except Exception:
    restored = {{}}
# JSON fallback (kept for backward-compat with sessions created before dill).
if not restored and os.path.exists(json_state_file):
    try:
        with open(json_state_file, "r") as f:
            restored = json.load(f)
    except Exception:
        restored = {{}}
if restored:
    for _k, _v in restored.items():
        exec_globals[_k] = _v

err_buffer = io.StringIO()

result = {{"stdout": "", "stderr": "", "images": [], "error": None,
           "execution_time_ms": 0, "persisted_count": 0}}

# Real-time stdout: user prints go to the real stdout, flushed per write
# (`-u` + explicit flush). We do NOT redirect stdout so streaming works.
real_stdout = sys.stdout

class FlushingStream:
    def __init__(self, underlying):
        self.underlying = underlying
    def write(self, s):
        n = self.underlying.write(s)
        try:
            self.underlying.flush()
        except Exception:
            pass
        return n
    def flush(self):
        try:
            self.underlying.flush()
        except Exception:
            pass
    def isatty(self):
        return getattr(self.underlying, "isatty", lambda: False)()

sys.stdout = FlushingStream(sys.__stdout__)

import time as _time
import io as _io

# File-like objects (real files, HTTPResponse, StringIO, ...) must NEVER be
# persisted across calls: dill records their path + mode and, on the NEXT call's
# restore, REOPENS the file with that mode. For "w"/"wb" handles that silently
# truncates the just-written file to 0 bytes — which is exactly why back-to-back
# web_download (or any tool that opens a file at module scope) lost every file
# except the last. They are also useless across process boundaries (the
# underlying fd is gone), so dropping them is strictly safe. io.IOBase is the
# precise base covered; it does not match arbitrary user objects.
def _persistable(_v):
    try:
        if isinstance(_v, _io.IOBase):
            return False
    except Exception:
        return False
    return True

def _persist_session_globals(_globals, _wrapper_keys):
    persist = {{}}
    skipped = 0
    try:
        import dill  # type: ignore
        for _k, _v in _globals.items():
            if _k.startswith("__"):
                continue
            # Skip the wrapper's OWN names (exec_globals, result, _time, ...).
            # Previously this was a name blacklist that also contained "time",
            # "json", "os", ... so a user `import time` was silently dropped
            # every call and the next call raised NameError — the "ipython lost
            # my session" bug. Restored names are NOT in _wrapper_keys, so they
            # (and anything the user defines) survive the rewrite.
            if _k in _wrapper_keys:
                continue
            if not _persistable(_v):
                skipped += 1
                continue
            try:
                dill.dumps(_v)
                persist[_k] = _v
            except Exception:
                skipped += 1
        with open(state_file, "wb") as _f:
            dill.dump(persist, _f)
    except Exception:
        # Fallback: keep JSON-serializable globals only.
        persist = {{}}
        for _k, _v in _globals.items():
            if _k.startswith("__") or _k in _wrapper_keys:
                continue
            if not _persistable(_v):
                skipped += 1
                continue
            try:
                json.dumps(_v)
                persist[_k] = _v
            except Exception:
                skipped += 1
        try:
            with open(json_state_file, "w") as _f:
                json.dump(persist, _f)
        except Exception:
            pass
    return len(persist)

# Snapshot the names the wrapper itself put in the namespace. Anything else is
# user state (including imported modules) and is persisted; restored entries
# are excluded from this snapshot so they are re-written, not lost.
_wrapper_keys = set(exec_globals) - set(restored)

start = _time.time()
try:
    old_stderr = sys.stderr
    sys.stderr = err_buffer
    try:
        exec({code!r}, exec_globals)
    finally:
        sys.stderr = old_stderr
except Exception as e:
    result["error"] = traceback.format_exc()
finally:
    result["execution_time_ms"] = int((_time.time() - start) * 1000)
    result["stderr"] = err_buffer.getvalue()
    # Persist the namespace even when the code raised. Previously this ran only
    # on success, so any error skipped the state write and returned
    # persisted_count 0 — which the model read as "session reset" and answered
    # by rebuilding every helper from scratch.
    try:
        result["persisted_count"] = _persist_session_globals(exec_globals, _wrapper_keys)
    except Exception:
        pass


# Collect matplotlib-generated images saved into the session image dir.
image_dir = os.path.join({ws!r}, ".session_images")
try:
    os.makedirs(image_dir, exist_ok=True)
    for _fname in os.listdir(image_dir):
        _fpath = os.path.join(image_dir, _fname)
        try:
            with open(_fpath, "rb") as _img:
                _b64 = base64.b64encode(_img.read()).decode("ascii")
                _mime = "image/png" if _fname.endswith(".png") else "image/jpeg"
                result["images"].append("data:" + _mime + ";base64," + _b64)
        except Exception:
            pass
    # Clear the image dir so a later call doesn't re-emit old images.
    for _fname in os.listdir(image_dir):
        try:
            os.remove(os.path.join(image_dir, _fname))
        except Exception:
            pass
except Exception:
    pass

real_stdout.write("\\n" + TOKEN + json.dumps(result) + TOKEN + "\\n")
real_stdout.flush()
'''


def _stream_reader(pipe, tag: str, out_q: "queue.Queue[tuple[str, str]]"):
    """Read lines from one pipe and push (tag, line) to the queue. Pushes a
    single (tag, "") sentinel on EOF so the consumer knows that stream closed."""
    if pipe is None:
        out_q.put((tag, ""))
        return
    try:
        for line in pipe:
            out_q.put((tag, line))
    except Exception:
        pass
    out_q.put((tag, ""))  # EOF sentinel for this stream


def run_python(
    code: str,
    session_id: str,
    timeout: int,
    workspace_root: Path,
    on_chunk: Optional[Callable[[str, str], None]] = None,
) -> dict[str, Any]:
    """Execute Python code with persistent session state.

    If ``on_chunk`` is provided, it is called in real time as
    ``on_chunk(stream, text)`` for every stdout/stderr line (stream is
    ``"stdout"`` or ``"stderr"``), enabling streaming output to the UI.

    The interpreter runs as the session's dedicated uid (full privilege drop in
    the child via preexec_fn) so user code cannot touch other sessions'
    workspaces (audit 2.1/2.3). The parent (server) stays root and only reads
    the child's pipes.
    """
    from isolation import (  # local import to avoid cycle
        drop_to_session,
        alloc_ids,
        prepare_session_runtime,
        prepare_session_with_migration,
    )

    # Heal/own the session tree as root BEFORE creating the per-call dirs and
    # dropping the child to the alloc uid: legacy root-created dirs and the
    # app container's recursive chown both left session subtrees foreign-owned.
    prepare_session_with_migration(session_id)
    session_workspace = ensure_session_dirs(session_id, workspace_root)
    _auid, _agid = alloc_ids(session_id)
    for owned_dir in (
        session_workspace,
        session_workspace / "upload",
        session_workspace / "output",
        session_workspace / "temp",
    ):
        try:
            os.lchown(owned_dir, _auid, _agid)
            os.chmod(owned_dir, 0o700)
        except OSError:
            pass
    image_dir = session_workspace / ".session_images"
    image_dir.mkdir(parents=True, exist_ok=True)
    # The parent (root) creates this dir; hand it to the session uid so the
    # dropped child can write matplotlib figures into it (audit: .session_images
    # was previously left root-owned and unreadable by the session uid).
    try:
        os.lchown(image_dir, _auid, _agid)
        image_dir.chmod(0o700)
    except OSError:
        pass
    for f in image_dir.iterdir():
        try:
            f.unlink()
        except Exception:
            pass

    wrapper = _build_wrapper(code, session_workspace)
    env = build_sanitized_env(os.environ.copy(), session_workspace=session_workspace)
    _home, _tmp = prepare_session_runtime(session_id)
    env["HOME"] = str(_home)
    env["DOTNET_CLI_HOME"] = str(_home)
    env["XDG_CACHE_HOME"] = str(_home / ".cache")
    env["XDG_CONFIG_HOME"] = str(_home / ".config")
    env["XDG_DATA_HOME"] = str(_home / ".local" / "share")
    env["DOTNET_CLI_TELEMETRY_OPTOUT"] = env.get("DOTNET_CLI_TELEMETRY_OPTOUT", "1")
    env["DOTNET_NOLOGO"] = "1"
    env["DOTNET_SKIP_FIRST_TIME_EXPERIENCE"] = "1"
    env["NUGET_PACKAGES"] = str(_home / "nuget" / "packages")
    env["NUGET_HTTP_CACHE_PATH"] = str(_home / "nuget" / "http-cache")
    env["NUGET_SCRATCH"] = str(_home / "nuget" / "scratch")
    # Per-session TMPDIR: dotnet (and friends) create fixed-name entries under
    # $TMPDIR that must be owned by the calling uid; /tmp is shared with root
    # and other sessions, so a root probe could poison them (see
    # isolation.session_tmp_dir). This also keeps scratch files in-session.
    env["TMPDIR"] = str(_tmp)
    env["TMP"] = str(_tmp)
    env["TEMP"] = str(_tmp)
    env["MPLBACKEND"] = env.get("MPLBACKEND") or "Agg"
    cmd = [sys.executable, "-u", "-c", wrapper]

    timeout = min(timeout, MAX_EXECUTION_TIME)
    deadline = time.time() + timeout

    try:
        proc = subprocess.Popen(
            cmd,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            bufsize=1,
            env=env,
            start_new_session=True,  # own process group → killpg works
            preexec_fn=drop_to_session(session_id),
        )
    except Exception as e:
        return {
            "stdout": "",
            "stderr": "",
            "images": [],
            "error": f"Failed to start python: {e}",
            "execution_time_ms": 0,
        }

    out_q: "queue.Queue[tuple[str, str]]" = queue.Queue()
    t_out = threading.Thread(target=_stream_reader, args=(proc.stdout, "out", out_q), daemon=True)
    t_err = threading.Thread(target=_stream_reader, args=(proc.stderr, "err", out_q), daemon=True)
    t_out.start()
    t_err.start()
    eof_seen = {"out": False, "err": False}

    stdout_buf: list[str] = []
    stderr_buf: list[str] = []
    result: dict[str, Any] | None = None
    timed_out = False

    while True:
        remaining = deadline - time.time()
        if remaining <= 0:
            timed_out = True
            break
        try:
            stream, line = out_q.get(timeout=remaining)
        except queue.Empty:
            timed_out = True
            break
        if line == "":
            eof_seen[stream] = True
            if all(eof_seen.values()):
                break
            continue

        if stream == "out" and _RESULT_TOKEN in line:
            inner = line[line.index(_RESULT_TOKEN) + len(_RESULT_TOKEN):]
            if _RESULT_TOKEN in inner:
                inner = inner[: inner.index(_RESULT_TOKEN)]
            try:
                result = json.loads(inner.strip())
            except Exception:
                result = None
            before = line[: line.index(_RESULT_TOKEN)]
            if before:
                stdout_buf.append(before)
                if on_chunk:
                    on_chunk("stdout", before)
            break

        if stream == "out":
            stdout_buf.append(line)
            if on_chunk:
                on_chunk("stdout", line)
        else:
            stderr_buf.append(line)
            if on_chunk:
                on_chunk("stderr", line)

    if timed_out:
        try:
            os.killpg(os.getpgid(proc.pid), signal.SIGKILL)
        except Exception:
            try:
                proc.kill()
            except Exception:
                pass
        try:
            proc.wait(timeout=5)
        except Exception:
            pass
        t_out.join(timeout=2)
        t_err.join(timeout=2)
        stdout_text = "".join(stdout_buf)
        stderr_text = "".join(stderr_buf)
        return {
            "stdout": stdout_text[-MAX_OUTPUT_SIZE:],
            "stderr": stderr_text[-MAX_OUTPUT_SIZE:],
            "images": [],
            "error": f"Execution timed out after {timeout}s",
            "execution_time_ms": int(timeout * 1000),
        }

    # Drain any remaining output quickly.
    proc.wait(timeout=10)
    # Flush queue
    while True:
        try:
            stream, line = out_q.get_nowait()
        except queue.Empty:
            break
        if line == "":
            eof_seen[stream] = True
            continue
        if stream == "out":
            stdout_buf.append(line)
            if on_chunk:
                on_chunk("stdout", line)
        else:
            stderr_buf.append(line)
            if on_chunk:
                on_chunk("stderr", line)
    t_out.join(timeout=2)
    t_err.join(timeout=2)

    stdout_text = "".join(stdout_buf)
    stderr_text = "".join(stderr_buf)

    if result is None:
        # The child crashed or was killed before emitting the result sentinel.
        # Previously this returned error=None, masking the failure as success.
        if proc.returncode is not None and proc.returncode != 0:
            err = f"Python process exited with code {proc.returncode} without emitting a result"
        else:
            err = "Python process ended without emitting a result (crashed or was killed)"
        return {
            "stdout": stdout_text[-MAX_OUTPUT_SIZE:],
            "stderr": stderr_text[-MAX_OUTPUT_SIZE:],
            "images": [],
            "error": err,
            "execution_time_ms": 0,
        }

    if not result.get("stdout"):
        result["stdout"] = stdout_text
    if proc.returncode and proc.returncode != 0 and not result.get("error"):
        result["error"] = f"Subprocess exited with code {proc.returncode}"
    result["stdout"] = result.get("stdout", "")[-MAX_OUTPUT_SIZE:]
    result["stderr"] = (result.get("stderr", "") or stderr_text)[-MAX_OUTPUT_SIZE:]
    return result


__all__ = [
    "run_python",
    "ensure_session_dirs",
    "build_sanitized_env",
    "extract_shell_hosts",
    "extract_shell_targets",
    "hostname_is_blocked",
    "shell_target_is_blocked",
    "shell_command_has_blocked_egress",
    "MAX_OUTPUT_SIZE",
]
