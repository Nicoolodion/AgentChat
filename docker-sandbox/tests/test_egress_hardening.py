"""Tests for the hardened egress guards (network-free where possible).

Covers:
  * host extraction from shell commands (URLs + bare ``host:port``)
  * literal + DNS-resolved private-host blocking used by the shell pre-scan
  * the decision helper the raw-socket guard delegates to (egress_policy)
  * the generated Python wrapper still compiles (guards are syntactically valid)

DNS is exercised by monkeypatching ``socket.getaddrinfo``, so no network access
is required. ``sandbox_server`` itself is not imported: its top-level
``fcntl``/heavy imports are Linux/sandbox-only.
"""
import os
import socket
import subprocess
import sys
import textwrap
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "app" / "lib"))

import egress_policy  # noqa: E402
import python_exec  # noqa: E402


# ── Host extraction ───────────────────────────────────────────────────────────

def test_extract_shell_hosts_from_urls_and_bare_hostports():
    assert python_exec.extract_shell_hosts("curl http://app:3000/api") == {"app"}
    assert python_exec.extract_shell_hosts("wget https://conduit:6167/_matrix") == {"conduit"}
    assert python_exec.extract_shell_hosts("curl https://deploy-webhook:9000/deploy") == {
        "deploy-webhook"
    }
    assert python_exec.extract_shell_hosts("curl http://93.184.216.34:443/") == {
        "93.184.216.34"
    }
    assert python_exec.extract_shell_hosts("nc host.example.com:8080") == {"host.example.com"}


def test_extract_shell_hosts_ignores_times_flags_and_paths():
    assert python_exec.extract_shell_hosts("echo 12:30 done") == set()
    assert python_exec.extract_shell_hosts("cmd --flag:1") == set()
    assert python_exec.extract_shell_hosts("export PATH=/usr/bin:/bin") == set()


def test_extract_shell_hosts_strips_userinfo_and_ipv6_brackets():
    assert python_exec.extract_shell_hosts("curl http://user:pw@10.0.0.5:8080/") == {"10.0.0.5"}
    assert python_exec.extract_shell_hosts("curl http://[::1]:8080/") == {"::1"}


# ── Literal + DNS-resolved blocking (shell pre-scan helpers) ──────────────────

def test_is_private_host_literal():
    for ip in ("127.0.0.1", "10.1.2.3", "192.168.1.1", "172.16.0.1",
               "169.254.169.254", "100.64.0.1", "::1", "fd00::1", "fe80::1"):
        assert python_exec.is_private_host_literal(ip), ip
    assert not python_exec.is_private_host_literal("93.184.216.34")
    assert not python_exec.is_private_host_literal("example.com")


def test_hostname_is_blocked_for_literal_and_public_literal():
    assert python_exec.hostname_is_blocked("192.168.1.10")
    assert not python_exec.hostname_is_blocked("93.184.216.34")
    assert not python_exec.hostname_is_blocked("")


def test_hostname_is_blocked_when_name_resolves_private(monkeypatch):
    def fake_getaddrinfo(host, *a, **kw):
        return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("10.0.0.5", 0))]

    monkeypatch.setattr(python_exec.socket, "getaddrinfo", fake_getaddrinfo)
    assert python_exec.hostname_is_blocked("rebind.example")
    # A name resolving to a public address is not blocked.
    monkeypatch.setattr(
        python_exec.socket,
        "getaddrinfo",
        lambda host, *a, **kw: [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", 0))],
    )
    assert not python_exec.hostname_is_blocked("example.com")


def test_hostname_is_blocked_unresolvable_is_not_blocked(monkeypatch):
    def fake_getaddrinfo(host, *a, **kw):
        raise socket.gaierror("no such host")

    monkeypatch.setattr(python_exec.socket, "getaddrinfo", fake_getaddrinfo)
    assert not python_exec.hostname_is_blocked("no-such-host.invalid")


# ── Policy-level hostname resolution + raw-socket guard decision ──────────────

def test_egress_policy_blocks_hostname_resolving_private(monkeypatch):
    monkeypatch.setattr(
        egress_policy.socket,
        "getaddrinfo",
        lambda host, *a, **kw: [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("10.0.0.5", 0))],
    )
    assert not egress_policy.is_egress_allowed("rebind.example", 443)
    with pytest.raises(egress_policy.EgressBlockedError):
        egress_policy.assert_egress_allowed("rebind.example", 443)


def test_raw_socket_connect_guard_blocks_literal_targets():
    """socket.socket.connect/connect_ex hook calls assert_egress_allowed with
    the same (host, port) a raw connect() carries."""
    for host, port in (("127.0.0.1", 443), ("10.0.0.5", 80), ("192.168.1.10", 8080),
                       ("169.254.169.254", 80), ("::1", 443), ("fd00::1", 443)):
        with pytest.raises(egress_policy.EgressBlockedError):
            egress_policy.assert_egress_allowed(host, port)
    # Public host on an allowed port still passes.
    egress_policy.assert_egress_allowed("93.184.216.34", 443)


# ── Wrapper remains valid Python ──────────────────────────────────────────────

def test_generated_wrapper_compiles(tmp_path):
    wrapper = python_exec._build_wrapper("print('hi')", tmp_path)
    compile(wrapper, "<sandbox-wrapper>", "exec")
    assert "socket.socket.connect" in wrapper
    assert "host/gluetun firewall" in wrapper


# ── Raw connect() to an allowlisted LAN host's resolved IP (regression) ───────
#
# web_search reaches SearXNG at http://searxng:8080. urllib resolves the
# hostname and then connect()s to the numeric bridge IP (e.g. 172.24.0.7),
# which is private. The socket.connect hook must not re-block that numeric
# connect when an allowed lookup for the allowlisted hostname produced it.

def _run_wrapper_subprocess(user_code: str, tmp_path: Path) -> str:
    """Run the generated sandbox wrapper in a child process with a fake
    ``searxng`` DNS entry returning a private bridge IP (no real network)."""
    site = tmp_path / "site"
    site.mkdir()
    (site / "sitecustomize.py").write_text(textwrap.dedent(
        """
        import socket
        _real = socket.getaddrinfo
        def _fake(host, *a, **kw):
            if host == "searxng":
                return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("172.24.0.7", 0))]
            return _real(host, *a, **kw)
        socket.getaddrinfo = _fake
        """
    ))
    ws = tmp_path / "ws"
    ws.mkdir()
    wrapper_path = tmp_path / "wrapper.py"
    wrapper_path.write_text(python_exec._build_wrapper(user_code, ws), encoding="utf-8")
    env = dict(os.environ)
    env["PYTHONPATH"] = str(site) + os.pathsep + env.get("PYTHONPATH", "")
    proc = subprocess.run(
        [sys.executable, str(wrapper_path)],
        capture_output=True, text=True, env=env, timeout=60,
    )
    return proc.stdout + proc.stderr


def test_wrapper_allows_numeric_connect_to_allowlisted_lan_ip(tmp_path):
    out = _run_wrapper_subprocess(textwrap.dedent(
        """
        import socket
        socket.getaddrinfo("searxng", 8080)
        s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        s.setblocking(False)
        try:
            s.connect_ex(("172.24.0.7", 8080))
            print("GUARD_PASSED")
        except PermissionError as e:
            print("BLOCKED:" + str(e))
        finally:
            s.close()
        """
    ), tmp_path)
    assert "GUARD_PASSED" in out
    assert "BLOCKED" not in out


def test_wrapper_still_blocks_direct_private_literal_connect(tmp_path):
    out = _run_wrapper_subprocess(textwrap.dedent(
        """
        import socket
        s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        s.setblocking(False)
        try:
            s.connect_ex(("172.24.0.7", 8080))
            print("UNEXPECTED_PASS")
        except PermissionError:
            print("CONTROL_BLOCKED")
        finally:
            s.close()
        """
    ), tmp_path)
    assert "CONTROL_BLOCKED" in out
    assert "UNEXPECTED_PASS" not in out


# ── Over-blocking regressions (valid commands must not be blocked) ────────────
#
# These were the real-world false positives: unanchored "-k" matched "--key",
# "--keep-*" and file names like "report-keys.md"; ANY private IP literal in a
# command (even `grep 10.0.0.5 log` or `sed 's/10.0.0.1/…/'`) was treated as
# egress; and loopback was blocked, so a session could not query the dev server
# it had just started.

def test_private_ip_in_local_data_commands_is_not_egress(monkeypatch):
    # No DNS should even be attempted for these.
    def _boom(host, *a, **kw):
        raise AssertionError(f"unexpected DNS lookup for {host!r}")

    monkeypatch.setattr(python_exec.socket, "getaddrinfo", _boom)
    for cmd in (
        "grep -rn 192.168.0.1 logs/",
        "sed -i 's/10.0.0.1/10.0.0.2/' config.yaml",
        "echo 'nameserver 8.8.8.8' > resolv.conf",
        "cat >> Notes.md <<'EOF'\n10.0.0.5 is the gateway\nEOF",
        "awk '{print $1}' hosts.txt | grep 172.16.0.1",
    ):
        assert not python_exec.shell_command_has_blocked_egress(cmd), cmd


def test_tls_and_key_flags_are_not_egress_bypasses():
    for cmd in (
        "openssl req --key server.key -out server.csr",
        "make -k all",
        "curl --keepalive-time 30 https://example.com/",
        "grep -k 10.0.0.5 file.txt",
        "cat report-keys.md",
    ):
        assert not python_exec.shell_command_has_blocked_egress(cmd), cmd
    # The real address-pinning flags still block.
    for cmd in (
        "curl --resolve example.com:443:10.0.0.5 https://example.com/",
        "curl --connect-to example.com:443:10.0.0.5:443 https://example.com/",
        "curl --interface eth0 http://10.0.0.5/",
    ):
        assert python_exec.shell_command_has_blocked_egress(cmd), cmd


def test_loopback_self_hosted_server_is_reachable():
    # The session's own dev server / HTTP app.
    for cmd in (
        "curl http://localhost:8000/health",
        "curl -s http://127.0.0.1:3000/api",
        "curl http://[::1]:5000/",
        "python3 -m http.server 8000",
        "curl http://localhost:8000 && curl http://localhost:8001",
    ):
        assert not python_exec.shell_command_has_blocked_egress(cmd), cmd
    # The sandbox's own API service port stays blocked on loopback.
    for cmd in (
        "curl http://127.0.0.1:8080/health",
        "curl http://localhost:8080/exec/shell",
    ):
        assert python_exec.shell_command_has_blocked_egress(cmd), cmd


def test_lan_and_metadata_targets_still_blocked(monkeypatch):
    # Docker-style single-label service names resolve to private bridge IPs.
    def fake_getaddrinfo(host, *a, **kw):
        if host in ("app", "searxng"):
            return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("172.24.0.7", 0))]
        raise socket.gaierror("no such host")

    monkeypatch.setattr(python_exec.socket, "getaddrinfo", fake_getaddrinfo)
    for cmd in (
        "curl http://10.0.0.5/admin",
        "ssh root@192.168.1.1",
        "nc 172.16.0.9 22",
        "curl http://169.254.169.254/latest/meta-data/",
        "curl http://app:3000/api",
        "scp secret.txt user@10.0.0.9:/tmp/",
    ):
        assert python_exec.shell_command_has_blocked_egress(cmd), cmd


def test_extract_shell_targets_skips_option_values_and_files():
    assert python_exec.extract_shell_targets("openssl req --key foo -out a.csr") == set()
    assert python_exec.extract_shell_targets("scp report.docx host:/tmp/") == {("host", None)}
    assert python_exec.extract_shell_targets("curl -H 'X-A: 1' http://localhost:9000/") == {
        ("localhost", 9000)
    }


def test_shell_target_is_blocked_is_port_and_loopback_aware():
    assert python_exec.shell_target_is_blocked("127.0.0.1", 8000) is False
    assert python_exec.shell_target_is_blocked("127.0.0.1", 8080) is True
    assert python_exec.shell_target_is_blocked("10.0.0.5", 443) is True
    assert python_exec.shell_target_is_blocked("93.184.216.34", 8443) is False


def test_unspecified_address_behaves_like_loopback():
    # Dev servers print 0.0.0.0:PORT; connecting there reaches the local host.
    assert not python_exec.shell_command_has_blocked_egress("curl http://0.0.0.0:8000/")
    assert python_exec.shell_command_has_blocked_egress("curl http://0.0.0.0:8080/")
    assert python_exec.shell_target_is_blocked("0.0.0.0", 8000) is False
    assert python_exec.shell_target_is_blocked("0.0.0.0", 8080) is True


def test_python_heredoc_with_private_connect_is_blocked():
    """A heredoc from the shell skips the wrapper's socket guard."""
    assert python_exec.shell_command_has_blocked_egress(
        "python3 - <<'EOF'\nimport socket\n"
        "socket.create_connection(('10.0.0.5', 80))\nEOF"
    )
    # Same heredoc that only *prints* an address is data.
    assert not python_exec.shell_command_has_blocked_egress(
        "python3 - <<'EOF'\nprint('192.168.1.1')\nEOF"
    )
