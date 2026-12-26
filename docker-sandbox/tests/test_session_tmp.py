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
