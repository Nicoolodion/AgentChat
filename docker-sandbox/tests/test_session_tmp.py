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
