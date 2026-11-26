"""Unit tests for the sandbox egress policy (pure logic, no network)."""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "app" / "lib"))

import egress_policy  # noqa: E402


def test_public_ip_allowed():
    assert egress_policy.is_egress_allowed("93.184.216.34", 443)
    assert egress_policy.is_egress_allowed("example.com", 443)


def test_private_ranges_blocked():
    for ip in ("192.168.1.1", "10.0.0.5", "172.16.0.1", "172.31.255.254",
               "127.0.0.1", "169.254.169.254", "100.64.0.1"):
        assert not egress_policy.is_egress_allowed(ip, 443), ip


def test_ipv6_private_blocked():
    assert not egress_policy.is_egress_allowed("::1", 443)
    assert not egress_policy.is_egress_allowed("fe80::1", 443)
    assert not egress_policy.is_egress_allowed("fd00::1", 443)


def test_unresolvable_host_blocked():
    assert not egress_policy.is_egress_allowed("no-such-host.invalid", 443)


def test_public_host_allowed_on_any_port():
    # Public internet is allowed on any port (the port allowlist is a LAN
    # allowlist only). The old code gated public hosts on 80/443/8080 too,
    # which broke legitimate dev/API traffic on other ports.
    def fake_getaddrinfo(host, *a, **kw):
        import socket
        return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", 0))]

    import socket as _socket
    orig = egress_policy.socket.getaddrinfo
    egress_policy.socket.getaddrinfo = fake_getaddrinfo
    try:
        for port in (22, 3000, 5432, 8443, 9000):
            assert egress_policy.is_egress_allowed("example.com", port), port
    finally:
        egress_policy.socket.getaddrinfo = orig


def test_loopback_allowed_for_session_services_but_not_sandbox_api():
    # A session may query the dev server it started itself...
    assert egress_policy.is_egress_allowed("localhost", 3000)
    assert egress_policy.is_egress_allowed("localhost", 8000)
    assert egress_policy.is_egress_allowed("127.0.0.1", 50051)
    # ...but never the sandbox's own API service ports.
    assert not egress_policy.is_egress_allowed("127.0.0.1", 8080)
    assert not egress_policy.is_egress_allowed("localhost", 8080)
    assert not egress_policy.is_egress_allowed("::1", 8080)
    # Privileged loopback ports stay blocked (no unprivileged service there).
    assert not egress_policy.is_egress_allowed("127.0.0.1", 80)


def test_lan_service_hostnames_allowed():
    # searxng + localhost engines are the sandbox's legitimate LAN services.
    assert egress_policy.is_egress_allowed("searxng", 8080)
    assert egress_policy.is_egress_allowed("localhost", 8181)
    assert egress_policy.is_egress_allowed("127.0.0.1", 8182)


def test_lan_service_requires_allowed_port():
    # Even an allowed hostname cannot be reached on a non-allowed port.
    assert not egress_policy.is_egress_allowed("searxng", 22)
    # Privileged loopback ports stay blocked.
    assert not egress_policy.is_egress_allowed("127.0.0.1", 443)
    assert not egress_policy.is_egress_allowed("localhost", 443)
    assert not egress_policy.is_egress_allowed("::1", 443)
    # ...and so do the sandbox's own service ports.
    assert not egress_policy.is_egress_allowed("127.0.0.1", 8080)


def test_assert_raises_on_blocked():
    import pytest  # noqa: PLC0415
    with pytest.raises(egress_policy.EgressBlockedError):
        egress_policy.assert_egress_allowed("192.168.1.1", 443)
    # Allowed destination does not raise.
    egress_policy.assert_egress_allowed("93.184.216.34", 443)


def test_egress_mode_off_disables():
    import importlib  # noqa: PLC0415
    import os  # noqa: PLC0415
    old = os.environ.get("SANDBOX_EGRESS_MODE")
    os.environ["SANDBOX_EGRESS_MODE"] = "off"
    try:
        importlib.reload(egress_policy)
        assert egress_policy.is_egress_allowed("192.168.1.1", 443)
        assert egress_policy.is_egress_allowed("10.0.0.5", 22)
    finally:
        if old is None:
            os.environ.pop("SANDBOX_EGRESS_MODE", None)
        else:
            os.environ["SANDBOX_EGRESS_MODE"] = old
        importlib.reload(egress_policy)


def test_unspecified_address_behaves_like_loopback():
    assert egress_policy.is_egress_allowed("0.0.0.0", 8000)
    assert not egress_policy.is_egress_allowed("0.0.0.0", 8080)
