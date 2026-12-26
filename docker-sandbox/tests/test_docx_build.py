"""DOCX build route: per-invocation work dirs + cleanup."""
import contextlib
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "app" / "lib"))

import isolation  # noqa: E402
import sandbox_server  # noqa: E402


SID = "docx-session-1"
AUTH = {"Authorization": "Bearer test-token"}


@pytest.fixture()
def client(tmp_path, monkeypatch):
    monkeypatch.setattr(isolation, "WORKSPACE_ROOT", tmp_path)
    monkeypatch.setattr(sandbox_server, "WORKSPACE_ROOT", tmp_path)
    monkeypatch.setattr(sandbox_server, "SANDBOX_AUTH_TOKEN", "test-token")
    monkeypatch.setattr(sandbox_server, "as_session_uid", lambda _sid: contextlib.nullcontext())
    monkeypatch.setattr(sandbox_server, "SKILLS_ROOT", Path(__file__).resolve().parents[2] / "skills")
    sandbox_server.app.config.update(TESTING=True)
    with sandbox_server.app.test_client() as test_client:
        yield test_client


def test_docx_build_uses_unique_cleanable_work_dirs(client, tmp_path, monkeypatch):
    calls = []

    def fake_run_as_alloc(session_id, cmd, env, cwd, timeout, **kwargs):
        work_dir = Path(env["DOCX_WORK_DIR"])
        calls.append({"work_dir": work_dir, "cwd": Path(cwd), "output": Path(cmd[-1])})
        output = Path(cmd[-1])
        output.parent.mkdir(parents=True, exist_ok=True)
        output.write_bytes(b"PK\x03\x04fake-docx")
        return {
            "stdout": "",
            "stderr": "",
            "exit_code": 0,
            "timed_out": False,
            "error": None,
        }

    monkeypatch.setattr(sandbox_server, "_run_as_alloc", fake_run_as_alloc)

    for name in ("first.docx", "second.docx"):
        res = client.post(
            "/docx/build",
            json={
                "session_id": SID,
                "output_path": f"output/{name}",
                "program_cs": "// build",
            },
            headers=AUTH,
        )
        assert res.status_code == 200, res.get_json()
        assert res.get_json()["success"] is True

    assert len(calls) == 2
    work_dirs = [call["work_dir"] for call in calls]
    assert work_dirs[0] != work_dirs[1]
    for call in calls:
        assert call["cwd"] == call["work_dir"]
        assert call["work_dir"].name.startswith("docx-work-")
        assert call["work_dir"].parent == tmp_path / SID / ".tmp"
        assert call["work_dir"] != tmp_path / SID / ".docx-work"
        assert not call["work_dir"].exists()
        assert call["output"].is_file()


def test_docx_build_cleans_work_dir_on_failure(client, monkeypatch):
    created = []

    def failing_run(session_id, cmd, env, cwd, timeout, **kwargs):
        created.append(Path(env["DOCX_WORK_DIR"]))
        return {
            "stdout": "",
            "stderr": "compile failed",
            "exit_code": 1,
            "timed_out": False,
            "error": None,
        }

    monkeypatch.setattr(sandbox_server, "_run_as_alloc", failing_run)
    res = client.post(
        "/docx/build",
        json={
            "session_id": SID,
            "output_path": "output/fail.docx",
            "program_cs": "// broken",
        },
        headers=AUTH,
    )
    assert res.status_code == 500
    assert created and not created[0].exists()
