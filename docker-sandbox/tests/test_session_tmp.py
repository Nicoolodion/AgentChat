"""Per-session TMPDIR isolation (regression for the dotnet docx_build failure).

.NET implements named mutexes as files under ``$TMPDIR/.dotnet/shm`` and the
NuGet first-run migration runner takes a ``NuGet-Migrations`` mutex. With
TMPDIR=/tmp shared by root and every session uid, a root `dotnet --version`
health probe created that entry root-owned, and every later session build died
with:

    System.IO.IOException: The system cannot open the device or file
    specified. : 'NuGet-Migrations'

The fix gives every session its own TMPDIR (isolation.session_tmp_dir) which is
exported by the sandbox run env and by python_exec.
"""
import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "app" / "lib"))

import isolation  # noqa: E402
import python_exec  # noqa: E402


def test_session_tmp_dir_is_per_session_and_inside_the_workspace(tmp_path, monkeypatch):
    monkeypatch.setattr(isolation, "WORKSPACE_ROOT", tmp_path)
    a = isolation.session_tmp_dir("session-a")
    b = isolation.session_tmp_dir("session-b")

    assert a.is_dir() and b.is_dir()
    assert a != b
    # Inside the session's own tree, so it is inside the uid-owned workspace.
    assert a.parent.name == "session-a"
    assert b.parent.name == "session-b"
    if os.geteuid() == 0:
        assert a.stat().st_mode & 0o777 == 0o700


def test_session_tmp_dir_is_idempotent(tmp_path, monkeypatch):
    monkeypatch.setattr(isolation, "WORKSPACE_ROOT", tmp_path)
    first = isolation.session_tmp_dir("s1")
    (first / "keep.txt").write_text("x")
    again = isolation.session_tmp_dir("s1")
    assert again == first
    assert (again / "keep.txt").read_text() == "x"


def test_python_exec_env_points_tmpdir_at_the_session_tree(tmp_path, monkeypatch):
    """run_python must export the per-session TMPDIR to user code."""
    monkeypatch.setattr(isolation, "WORKSPACE_ROOT", tmp_path)
    captured = {}

    def fake_popen(cmd, **kw):
        captured["env"] = kw.get("env", {})
        raise RuntimeError("stop-after-env-capture")

    monkeypatch.setattr(python_exec.subprocess, "Popen", fake_popen)
    result = python_exec.run_python("print('x')", "env-session", 5, tmp_path)
    assert "error" in result
    env = captured["env"]
    expected = str(isolation.session_tmp_dir("env-session"))
    assert env["TMPDIR"] == expected
    assert env["TMP"] == expected
    assert env["TEMP"] == expected
    assert Path(env["HOME"]).name == ".home"


def test_alloc_run_env_isolates_tmpdir_and_profile(tmp_path, monkeypatch):
    """The sandbox run env must export the per-session TMPDIR/HOME to tools."""
    import pytest

    try:
        import sandbox_server  # noqa: PLC0415  (heavy; optional in plain envs)
    except Exception as exc:  # pragma: no cover - env without flask/PIL etc.
        pytest.skip(f"sandbox_server not importable here: {exc}")

    monkeypatch.setattr(isolation, "WORKSPACE_ROOT", tmp_path)
    monkeypatch.setattr(sandbox_server, "WORKSPACE_ROOT", tmp_path)

    env = sandbox_server._alloc_run_env("env-check")
    session_root = tmp_path / "env-check"
    assert env["TMPDIR"] == str(session_root / ".tmp")
    assert env["TMP"] == env["TMPDIR"]
    assert env["TEMP"] == env["TMPDIR"]
    assert env["TMPDIR"] != "/tmp"
    assert env["HOME"] == str(session_root / ".home")
    assert env["DOTNET_CLI_HOME"] == env["HOME"]
    assert env["NUGET_PACKAGES"].startswith(env["HOME"])
    # The DOTNET_CLI_HOME/NUGET dirs must not be shared with another session.
    other = sandbox_server._alloc_run_env("other-session")
    assert other["TMPDIR"] != env["TMPDIR"]
    assert other["HOME"] != env["HOME"]


def test_session_dirs_repair_foreign_nested_ownership(tmp_path, monkeypatch):
    """A recursive app chown (or legacy root probe) must be healed on access."""
    import pytest

    if os.geteuid() != 0:
        pytest.skip("requires root for chown")

    monkeypatch.setattr(isolation, "WORKSPACE_ROOT", tmp_path)
    sid = "repair-session"
    auid, agid = isolation.alloc_ids(sid)
    foreign = 1001

    tmp_dir = tmp_path / sid / ".tmp" / ".dotnet" / "shm"
    tmp_dir.mkdir(parents=True)
    mutex = tmp_dir / "NuGet-Migrations"
    mutex.write_text("", encoding="utf-8")
    for p in (tmp_dir, mutex):
        os.chown(p, foreign, foreign)
    tmp_dir.chmod(0o700)

    home_dir = tmp_path / sid / ".home" / "nuget" / "packages"
    home_dir.mkdir(parents=True)
    pkg = home_dir / "pkg.nupkg"
    pkg.write_text("x", encoding="utf-8")
    for p in (home_dir, pkg):
        os.chown(p, foreign, foreign)
    home_dir.chmod(0o700)

    healed_tmp = isolation.session_tmp_dir(sid)
    healed_home = isolation.session_home(sid)

    for p in (
        healed_tmp,
        healed_tmp / ".dotnet",
        healed_tmp / ".dotnet" / "shm",
        mutex,
    ):
        st = p.stat()
        assert (st.st_uid, st.st_gid) == (auid, agid), p
    assert healed_tmp.stat().st_mode & 0o777 == 0o700
    assert (healed_tmp / ".dotnet").stat().st_mode & 0o777 == 0o700
    assert (healed_tmp / ".dotnet" / "shm").stat().st_mode & 0o777 == 0o700

    for p in (
        healed_home,
        healed_home / "nuget",
        healed_home / "nuget" / "packages",
        pkg,
    ):
        st = p.stat()
        assert (st.st_uid, st.st_gid) == (auid, agid), p
    assert healed_home.stat().st_mode & 0o777 == 0o700


def test_prepare_session_with_migration_repairs_stale_marker(tmp_path, monkeypatch):
    import pytest

    if os.geteuid() != 0:
        pytest.skip("requires root for chown")

    monkeypatch.setattr(isolation, "WORKSPACE_ROOT", tmp_path)
    sid = "stale-marker-session"
    auid, agid = isolation.alloc_ids(sid)
    session_dir = tmp_path / sid
    nested = session_dir / "output" / "nested"
    nested.mkdir(parents=True)
    leaf = nested / "report.docx"
    leaf.write_bytes(b"PK")
    marker = session_dir / ".iso_migrated"
    marker.write_text("1", encoding="utf-8")
    for p in (session_dir, session_dir / "output", nested, leaf, marker):
        os.chown(p, 1001, 1001)

    isolation.prepare_session_with_migration(sid)

    assert session_dir.stat().st_uid == auid
    assert nested.stat().st_uid == auid
    assert leaf.stat().st_uid == auid
    assert marker.read_text(encoding="utf-8") == f"2:{auid}:{agid}"
    assert marker.stat().st_uid == auid


def test_prepare_session_with_migration_marker_gate(tmp_path, monkeypatch):
    """A matching root+marker skips repair; a stale marker re-runs it."""
    monkeypatch.setattr(isolation, "WORKSPACE_ROOT", tmp_path)
    # Run as the current user so chown/chmod succeeds without root.
    monkeypatch.setattr(
        isolation, "alloc_ids", lambda _sid: (os.geteuid(), os.getegid())
    )
    calls = []
    monkeypatch.setattr(
        isolation, "_fix_tree_ownership", lambda sid: calls.append(sid)
    )
    sid = "marker-gate"

    isolation.prepare_session_with_migration(sid)
    assert calls == [sid]
    isolation.prepare_session_with_migration(sid)
    assert calls == [sid]

    marker = tmp_path / sid / ".iso_migrated"
    marker.write_text("1", encoding="utf-8")
    isolation.prepare_session_with_migration(sid)
    assert calls == [sid, sid]


def test_repair_tree_ownership_skips_symlinks_and_never_follows(tmp_path, monkeypatch):
    monkeypatch.setattr(isolation, "WORKSPACE_ROOT", tmp_path)
    sid = "symlink-repair"
    home = tmp_path / sid / ".home"
    nested = home / "nested"
    nested.mkdir(parents=True)
    (nested / "file.txt").write_text("x", encoding="utf-8")
    outside = tmp_path / "outside-target"
    outside.mkdir()
    outside_file = outside / "secret.txt"
    outside_file.write_text("secret", encoding="utf-8")
    link = home / "link"
    link.symlink_to(outside, target_is_directory=True)

    seen = []

    def fake_lchown(path, uid, gid):
        seen.append(Path(path))
        return True

    monkeypatch.setattr(isolation.os, "lchown", fake_lchown)
    isolation.session_home(sid)

    assert home in seen
    assert nested in seen
    assert nested / "file.txt" in seen
    assert link not in seen
    assert outside not in seen
    assert outside_file not in seen


def test_alloc_run_env_creates_owned_nuget_and_xdg_dirs(tmp_path, monkeypatch):
    import pytest

    try:
        import sandbox_server  # noqa: PLC0415  (heavy; optional in plain envs)
    except Exception as exc:  # pragma: no cover - env without flask/PIL etc.
        pytest.skip(f"sandbox_server not importable here: {exc}")

    monkeypatch.setattr(isolation, "WORKSPACE_ROOT", tmp_path)
    monkeypatch.setattr(sandbox_server, "WORKSPACE_ROOT", tmp_path)
    env = sandbox_server._alloc_run_env("env-dirs")
    home = Path(env["HOME"])
    auid, agid = isolation.alloc_ids("env-dirs")

    for key in (
        "HOME",
        "DOTNET_CLI_HOME",
        "XDG_CACHE_HOME",
        "XDG_CONFIG_HOME",
        "XDG_DATA_HOME",
        "NUGET_PACKAGES",
        "NUGET_HTTP_CACHE_PATH",
        "NUGET_SCRATCH",
        "TMPDIR",
    ):
        p = Path(env[key])
        assert p.is_dir(), (key, p)
    assert Path(env["DOTNET_CLI_HOME"]) == home
    for key in (
        "XDG_CACHE_HOME",
        "XDG_CONFIG_HOME",
        "XDG_DATA_HOME",
        "NUGET_PACKAGES",
        "NUGET_HTTP_CACHE_PATH",
        "NUGET_SCRATCH",
    ):
        assert Path(env[key]).is_relative_to(home), key
    assert Path(env["TMPDIR"]).is_dir()
    if os.geteuid() == 0:
        for key in (
            "HOME",
            "XDG_CACHE_HOME",
            "XDG_CONFIG_HOME",
            "XDG_DATA_HOME",
            "NUGET_PACKAGES",
            "NUGET_HTTP_CACHE_PATH",
            "NUGET_SCRATCH",
            "TMPDIR",
        ):
            st = Path(env[key]).stat()
            assert (st.st_uid, st.st_gid) == (auid, agid), key


def test_run_python_prepares_session_and_exports_nuget_env(tmp_path, monkeypatch):
    monkeypatch.setattr(isolation, "WORKSPACE_ROOT", tmp_path)
    sid = "py-env-session"
    prepared = []
    original_prepare = isolation.prepare_session_with_migration
    monkeypatch.setattr(
        isolation,
        "prepare_session_with_migration",
        lambda s: (prepared.append(s), original_prepare(s))[1],
    )
    captured = {}

    def fake_popen(cmd, **kw):
        captured["env"] = kw.get("env", {})
        raise RuntimeError("stop-after-env-capture")

    monkeypatch.setattr(python_exec.subprocess, "Popen", fake_popen)
    python_exec.run_python("print('x')", sid, 5, tmp_path)

    assert prepared == [sid]
    env = captured["env"]
    home = Path(env["HOME"])
    assert env["DOTNET_CLI_HOME"] == str(home)
    assert Path(env["XDG_CACHE_HOME"]).is_dir()
    assert Path(env["XDG_CONFIG_HOME"]).is_dir()
    assert Path(env["XDG_DATA_HOME"]).is_dir()
    assert Path(env["NUGET_PACKAGES"]).is_dir()
    assert Path(env["NUGET_HTTP_CACHE_PATH"]).is_dir()
    assert Path(env["NUGET_SCRATCH"]).is_dir()
    assert Path(env["TMPDIR"]) == tmp_path / sid / ".tmp"


# ── NuGet/dotnet first-run seeding, reset, and env pinning ───────────────────

def test_prepare_session_runtime_seeds_nuget_migration_marker(tmp_path, monkeypatch):
    monkeypatch.setattr(isolation, "WORKSPACE_ROOT", tmp_path)
    sid = "marker-seed-session"
    home, tmp = isolation.prepare_session_runtime(sid)
    marker = home / ".local" / "share" / "NuGet" / "Migrations" / "1"
    assert marker.is_file()
    assert marker.read_text(encoding="utf-8") == ""
    assert (home / ".dotnet").is_dir()
    assert (tmp / ".dotnet").is_dir()
    if os.geteuid() == 0:
        auid, agid = isolation.alloc_ids(sid)
        for p in (
            home,
            tmp,
            home / ".local" / "share" / "NuGet" / "Migrations",
            marker,
            home / ".dotnet",
            tmp / ".dotnet",
        ):
            st = p.stat()
            assert (st.st_uid, st.st_gid) == (auid, agid), p
    if os.geteuid() == 0:
        assert isolation.verify_alloc_ownership(sid, [home, tmp]) == []


def test_reset_session_dotnet_state_clears_mutex_and_reseeds_marker(tmp_path, monkeypatch):
    monkeypatch.setattr(isolation, "WORKSPACE_ROOT", tmp_path)
    sid = "reset-dotnet-session"
    home, tmp = isolation.prepare_session_runtime(sid)
    mutex = tmp / ".dotnet" / "shm" / "NuGet-Migrations"
    mutex.parent.mkdir(parents=True, exist_ok=True)
    mutex.write_text("stale", encoding="utf-8")
    marker = home / ".local" / "share" / "NuGet" / "Migrations" / "1"
    marker.write_text("stale", encoding="utf-8")
    outside = tmp_path / "outside"
    outside.mkdir()
    keep = outside / "keep.txt"
    keep.write_text("keep", encoding="utf-8")
    link = tmp / ".dotnet" / "outside-link"
    link.symlink_to(outside, target_is_directory=True)

    isolation.reset_session_dotnet_state(sid)

    assert not mutex.exists()
    assert not link.exists() and not link.is_symlink()
    assert keep.exists()
    assert (tmp / ".dotnet").is_dir() and not (tmp / ".dotnet").is_symlink()
    assert (tmp / ".dotnet" / "shm").is_dir()
    assert marker.is_file()
    assert marker.read_text(encoding="utf-8") == ""
    if os.geteuid() == 0:
        auid, agid = isolation.alloc_ids(sid)
        for p in (home, tmp, marker, tmp / ".dotnet"):
            st = p.stat()
            assert (st.st_uid, st.st_gid) == (auid, agid), p


def test_reset_session_dotnet_state_replaces_symlinked_dotnet_dir(tmp_path, monkeypatch):
    import shutil  # noqa: PLC0415

    monkeypatch.setattr(isolation, "WORKSPACE_ROOT", tmp_path)
    sid = "reset-symlink-session"
    _home, tmp = isolation.prepare_session_runtime(sid)
    outside = tmp_path / "outside-target"
    outside.mkdir()
    keep = outside / "keep.txt"
    keep.write_text("keep", encoding="utf-8")
    shutil.rmtree(tmp / ".dotnet")
    (tmp / ".dotnet").symlink_to(outside, target_is_directory=True)

    isolation.reset_session_dotnet_state(sid)

    assert not (tmp / ".dotnet").is_symlink()
    assert (tmp / ".dotnet").is_dir()
    assert keep.exists()


def test_verify_alloc_ownership_reports_missing_and_foreign(tmp_path, monkeypatch):
    import pytest  # noqa: PLC0415

    monkeypatch.setattr(isolation, "WORKSPACE_ROOT", tmp_path)
    sid = "verify-owner-session"
    current = os.geteuid()
    other = 1 if current == 0 else current + 1
    monkeypatch.setattr(isolation, "alloc_ids", lambda _sid: (other, other))
    present = tmp_path / "present"
    present.mkdir()
    missing = tmp_path / "missing"
    bad = isolation.verify_alloc_ownership(sid, [present, missing])
    assert present in bad
    assert missing in bad
    with pytest.raises(PermissionError):
        isolation.assert_session_runtime_ownership(sid, [present])


def test_clean_shared_tmp_dotnet_removes_symlink_without_following(tmp_path):
    target = tmp_path / "target"
    target.mkdir()
    keep = target / "keep.txt"
    keep.write_text("x", encoding="utf-8")
    link = tmp_path / ".dotnet"
    link.symlink_to(target, target_is_directory=True)

    assert isolation.clean_shared_tmp_dotnet(link) is True
    assert not link.exists() and not link.is_symlink()
    assert keep.read_text(encoding="utf-8") == "x"
    assert isolation.clean_shared_tmp_dotnet(link) is False


def test_alloc_run_env_pins_dotnet_msbuild_isolation(tmp_path, monkeypatch):
    import pytest  # noqa: PLC0415

    try:
        import sandbox_server  # noqa: PLC0415
    except Exception as exc:  # pragma: no cover
        pytest.skip(f"sandbox_server not importable here: {exc}")

    monkeypatch.setattr(isolation, "WORKSPACE_ROOT", tmp_path)
    monkeypatch.setattr(sandbox_server, "WORKSPACE_ROOT", tmp_path)
    env = sandbox_server._alloc_run_env("msbuild-env-session")
    assert env["MSBUILDDISABLENODEREUSE"] == "1"
    assert env["DOTNET_CLI_USE_MSBUILD_SERVER"] == "0"
    assert env["DOTNET_SKIP_FIRST_TIME_EXPERIENCE"] == "1"
    home = Path(env["HOME"])
    marker = home / ".local" / "share" / "NuGet" / "Migrations" / "1"
    assert marker.is_file()


def test_shell_session_env_pins_isolation_vars_after_persisted_overlay(tmp_path, monkeypatch):
    import contextlib  # noqa: PLC0415
    import time  # noqa: PLC0415
    import pytest  # noqa: PLC0415

    try:
        import sandbox_server  # noqa: PLC0415
    except Exception as exc:  # pragma: no cover
        pytest.skip(f"sandbox_server not importable here: {exc}")

    sid = "shell-env-session-1"
    monkeypatch.setattr(isolation, "WORKSPACE_ROOT", tmp_path)
    monkeypatch.setattr(sandbox_server, "WORKSPACE_ROOT", tmp_path)
    monkeypatch.setattr(sandbox_server, "SHELL_STATE_DIR", tmp_path / ".shell_sessions")
    monkeypatch.setattr(sandbox_server, "SANDBOX_AUTH_TOKEN", "test-token")
    monkeypatch.setattr(
        sandbox_server,
        "as_session_uid",
        lambda _sid: contextlib.nullcontext(),
    )

    stale_env = {key: f"/stale/{key}" for key in isolation.ISOLATION_ENV_KEYS}
    stale_env["KEEP_ME"] = "custom"
    sandbox_server._write_shell_state(
        sid,
        {
            "session_id": sid,
            "cwd": ".",
            "env": stale_env,
            "started_at": time.time(),
            "updated_at": time.time(),
        },
    )

    captured = {}

    def fake_run_as_alloc(session_id, argv, env, cwd, timeout, **kwargs):
        captured["env"] = env
        return {
            "stdout": "",
            "stderr": "",
            "exit_code": 0,
            "timed_out": False,
            "error": None,
        }

    monkeypatch.setattr(sandbox_server, "_run_as_alloc", fake_run_as_alloc)
    sandbox_server.app.config.update(TESTING=True)
    with sandbox_server.app.test_client() as client:
        res = client.post(
            "/shell/session",
            json={"session_id": sid, "command": "echo hi", "timeout": 5},
            headers={"Authorization": "Bearer test-token"},
        )
    assert res.status_code == 200, res.get_json()
    env = captured["env"]
    home = tmp_path / sid / ".home"
    tmp = tmp_path / sid / ".tmp"
    expected = {
        "HOME": str(home),
        "TMPDIR": str(tmp),
        "TMP": str(tmp),
        "TEMP": str(tmp),
        "DOTNET_CLI_HOME": str(home),
        "NUGET_PACKAGES": str(home / "nuget" / "packages"),
        "NUGET_HTTP_CACHE_PATH": str(home / "nuget" / "http-cache"),
        "NUGET_SCRATCH": str(home / "nuget" / "scratch"),
        "XDG_CACHE_HOME": str(home / ".cache"),
        "XDG_CONFIG_HOME": str(home / ".config"),
        "XDG_DATA_HOME": str(home / ".local" / "share"),
    }
    for key, value in expected.items():
        assert env[key] == value, (key, env.get(key))
    assert env["KEEP_ME"] == "custom"
    assert env["MSBUILDDISABLENODEREUSE"] == "1"
    assert env["DOTNET_CLI_USE_MSBUILD_SERVER"] == "0"


def test_probe_env_forces_private_dotnet_xdg_and_seeds_marker(tmp_path, monkeypatch):
    import pytest  # noqa: PLC0415

    try:
        import sandbox_server  # noqa: PLC0415
    except Exception as exc:  # pragma: no cover
        pytest.skip(f"sandbox_server not importable here: {exc}")

    probe_root = tmp_path / ".sb-probe"
    monkeypatch.setattr(sandbox_server, "_PROBE_ROOT", probe_root)
    monkeypatch.setattr(
        sandbox_server, "clean_shared_tmp_dotnet", lambda *a, **k: False
    )
    env = sandbox_server._probe_env()
    home = probe_root / "home"
    tmp = probe_root / "tmp"
    assert env["HOME"] == str(home)
    assert env["TMPDIR"] == str(tmp)
    assert env["TMP"] == str(tmp)
    assert env["TEMP"] == str(tmp)
    for key in (
        "DOTNET_CLI_HOME",
        "XDG_CACHE_HOME",
        "XDG_CONFIG_HOME",
        "XDG_DATA_HOME",
        "NUGET_PACKAGES",
        "NUGET_HTTP_CACHE_PATH",
        "NUGET_SCRATCH",
    ):
        assert Path(env[key]).is_relative_to(home), key
        assert Path(env[key]).is_dir(), key
    marker = home / ".local" / "share" / "NuGet" / "Migrations" / "1"
    assert marker.is_file()
    assert env["MSBUILDDISABLENODEREUSE"] == "1"
    assert env["DOTNET_CLI_USE_MSBUILD_SERVER"] == "0"
