"""Tests for the raw streaming file transfer + manifest routes.

The sandbox server normally drops to a per-session uid; these tests run as a
normal user so we monkeypatch ``as_session_uid`` to a no-op context manager and
isolate the workspace root in a tmp directory.
"""
import base64
import contextlib
import hashlib
import os
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "app" / "lib"))

import isolation  # noqa: E402
import sandbox_server  # noqa: E402


@pytest.fixture()
def client(tmp_path, monkeypatch):
    monkeypatch.setattr(isolation, "WORKSPACE_ROOT", tmp_path)
    monkeypatch.setattr(sandbox_server, "WORKSPACE_ROOT", tmp_path)
    monkeypatch.setattr(sandbox_server, "SANDBOX_AUTH_TOKEN", "test-token")
    monkeypatch.setattr(sandbox_server, "as_session_uid", lambda _sid: contextlib.nullcontext())
    sandbox_server.app.config.update(TESTING=True)
    with sandbox_server.app.test_client() as test_client:
        yield test_client


SID = "session-stream-1"
AUTH = {"Authorization": "Bearer test-token"}


def _url(action: str, **params: str) -> str:
    from urllib.parse import urlencode

    query = {"session_id": SID, **params}
    return f"/file/{action}?{urlencode(query)}"


# ── Auth ─────────────────────────────────────────────────────────────────────


def test_stream_and_download_require_sandbox_token(client):
    res = client.post(_url("stream", path="upload/a.bin"), data=b"hi")
    assert res.status_code == 401
    res = client.get(_url("download", path="upload/a.bin"))
    assert res.status_code == 401


# ── Upload ───────────────────────────────────────────────────────────────────


def test_stream_upload_raw_roundtrip_with_sha256(client, tmp_path):
    payload = b"hello streaming world" * 100
    digest = hashlib.sha256(payload).hexdigest()
    res = client.post(
        _url("stream", path="upload/file.bin", sha256=digest),
        data=payload,
        headers=AUTH,
        content_type="application/octet-stream",
    )
    assert res.status_code == 200, res.get_json()
    body = res.get_json()
    assert body["success"] is True
    assert body["size"] == len(payload)
    assert body["sha256"] == digest

    target = tmp_path / SID / "upload" / "file.bin"
    assert target.read_bytes() == payload
    # No temp upload files left behind.
    assert not list(target.parent.glob(".upload-*.tmp"))


def test_stream_upload_supports_nested_paths_and_overwrite(client, tmp_path):
    for content in (b"first", b"second-longer"):
        res = client.post(
            _url("stream", path="output/deep/nested/result.txt"),
            data=content,
            headers=AUTH,
        )
        assert res.status_code == 200
    assert (tmp_path / SID / "output" / "deep" / "nested" / "result.txt").read_bytes() == b"second-longer"


def test_stream_upload_empty_file(client, tmp_path):
    res = client.post(
        _url("stream", path="upload/empty.bin"),
        data=b"",
        headers=AUTH,
    )
    assert res.status_code == 200
    body = res.get_json()
    assert body["size"] == 0
    assert body["sha256"] == hashlib.sha256(b"").hexdigest()
    assert (tmp_path / SID / "upload" / "empty.bin").read_bytes() == b""


def test_stream_upload_sha256_mismatch_leaves_no_target(client, tmp_path):
    res = client.post(
        _url("stream", path="upload/mismatch.bin", sha256="0" * 64),
        data=b"actual",
        headers=AUTH,
    )
    assert res.status_code == 422
    assert not (tmp_path / SID / "upload" / "mismatch.bin").exists()
    assert not list((tmp_path / SID / "upload").glob(".upload-*.tmp"))


def test_stream_upload_rejects_invalid_sha256_param(client):
    res = client.post(
        _url("stream", path="upload/a.bin", sha256="not-a-hash"),
        data=b"x",
        headers=AUTH,
    )
    assert res.status_code == 400


def test_stream_upload_enforces_size_cap(client, tmp_path, monkeypatch):
    monkeypatch.setattr(sandbox_server, "SANDBOX_MAX_STREAM_BYTES", 16)
    res = client.post(
        _url("stream", path="upload/big.bin"),
        data=b"x" * 17,
        headers=AUTH,
    )
    assert res.status_code == 413
    assert not (tmp_path / SID / "upload" / "big.bin").exists()
    assert not list((tmp_path / SID / "upload").glob(".upload-*.tmp"))

    ok = client.post(
        _url("stream", path="upload/fits.bin"),
        data=b"x" * 16,
        headers=AUTH,
    )
    assert ok.status_code == 200


def test_stream_upload_base64_encoding(client, tmp_path):
    import base64

    payload = b"base64-streamed"
    res = client.post(
        _url("stream", path="upload/b64.bin", encoding="base64"),
        data=base64.b64encode(payload),
        headers=AUTH,
    )
    assert res.status_code == 200
    assert (tmp_path / SID / "upload" / "b64.bin").read_bytes() == payload


def test_stream_upload_rejects_traversal_and_bad_session(client, tmp_path):
    for bad_path in ("../escape.bin", "upload/../../escape.bin", "/../../etc/passwd"):
        res = client.post(_url("stream", path=bad_path), data=b"x", headers=AUTH)
        assert res.status_code == 400, bad_path
    assert not (tmp_path / "escape.bin").exists()

    res = client.post(
        f"/file/stream?session_id=bad..id&path=upload/a.bin", data=b"x", headers=AUTH
    )
    assert res.status_code == 400

    res = client.post("/file/stream?path=upload/a.bin", data=b"x", headers=AUTH)
    # default session_id is tolerated
    assert res.status_code == 200


def test_stream_upload_blocks_symlink_escape(client, tmp_path):
    outside = tmp_path / "outside"
    outside.mkdir()
    session_dir = tmp_path / SID
    session_dir.mkdir(parents=True, exist_ok=True)
    (session_dir / "upload").mkdir(exist_ok=True)
    (session_dir / "upload" / "link").symlink_to(outside, target_is_directory=True)

    res = client.post(
        _url("stream", path="upload/link/evil.txt"),
        data=b"pwned",
        headers=AUTH,
    )
    assert res.status_code == 400
    assert not (outside / "evil.txt").exists()


def test_stream_upload_rejects_directory_target(client, tmp_path):
    target_dir = tmp_path / SID / "upload" / "adir"
    target_dir.mkdir(parents=True)
    res = client.post(
        _url("stream", path="upload/adir"),
        data=b"x",
        headers=AUTH,
    )
    assert res.status_code in (400, 409)
    assert target_dir.is_dir()


# ── Download ─────────────────────────────────────────────────────────────────


def test_download_full_and_range(client, tmp_path):
    payload = bytes(range(256)) * 4
    target = tmp_path / SID / "output" / "data.bin"
    target.parent.mkdir(parents=True)
    target.write_bytes(payload)

    res = client.get(_url("download", path="output/data.bin"), headers=AUTH)
    assert res.status_code == 200
    assert res.data == payload
    assert res.headers["Content-Length"] == str(len(payload))
    assert res.headers["Accept-Ranges"] == "bytes"
    assert res.headers["Content-Type"] == "application/octet-stream"

    res = client.get(
        _url("download", path="output/data.bin"),
        headers={**AUTH, "Range": "bytes=10-19"},
    )
    assert res.status_code == 206
    assert res.data == payload[10:20]
    assert res.headers["Content-Range"] == f"bytes 10-19/{len(payload)}"

    res = client.get(
        _url("download", path="output/data.bin"),
        headers={**AUTH, "Range": "bytes=-8"},
    )
    assert res.status_code == 206
    assert res.data == payload[-8:]

    res = client.get(
        _url("download", path="output/data.bin"),
        headers={**AUTH, "Range": "bytes=999999-"},
    )
    assert res.status_code == 416


def test_download_missing_and_traversal(client, tmp_path):
    res = client.get(_url("download", path="output/missing.bin"), headers=AUTH)
    assert res.status_code == 404

    res = client.get(_url("download", path="../../etc/passwd"), headers=AUTH)
    assert res.status_code == 400

    res = client.get(
        "/file/download?session_id=bad%2Fid&path=upload/a.bin", headers=AUTH
    )
    assert res.status_code == 400


def test_download_rejects_directory(client, tmp_path):
    (tmp_path / SID / "output" / "folder").mkdir(parents=True)
    res = client.get(_url("download", path="output/folder"), headers=AUTH)
    assert res.status_code == 400


# ── Manifest ─────────────────────────────────────────────────────────────────


def test_file_manifest_lists_files_with_hashes_and_skips_symlinks(client, tmp_path):
    base = tmp_path / SID
    (base / "upload" / "sub").mkdir(parents=True)
    (base / "output").mkdir(parents=True)
    (base / "upload" / "a.txt").write_text("alpha", encoding="utf-8")
    (base / "upload" / "sub" / "b.bin").write_bytes(b"bravo")
    (base / "output" / "c.pdf").write_bytes(b"%PDF-1.4")
    (base / "upload" / ".upload-abc.tmp").write_bytes(b"partial")

    outside = tmp_path / "secret.txt"
    outside.write_text("do-not-leak", encoding="utf-8")
    (base / "upload" / "escape-link").symlink_to(outside)

    res = client.post(
        "/file/manifest",
        json={"session_id": SID},
        headers=AUTH,
    )
    assert res.status_code == 200, res.get_json()
    body = res.get_json()
    assert body["success"] is True
    files = {item["path"]: item for item in body["files"]}
    assert set(files) == {"upload/a.txt", "upload/sub/b.bin", "output/c.pdf"}
    assert files["upload/a.txt"]["size"] == 5
    assert files["upload/a.txt"]["sha256"] == hashlib.sha256(b"alpha").hexdigest()
    assert files["upload/a.txt"]["mime_type"] == "text/plain"
    assert files["upload/sub/b.bin"]["sha256"] == hashlib.sha256(b"bravo").hexdigest()
    assert files["output/c.pdf"]["mime_type"] == "application/pdf"
    assert body["total_bytes"] == len(b"alpha") + len(b"bravo") + len(b"%PDF-1.4")
    assert body["truncated"] is False


def test_file_manifest_subdirectory_and_max_files(client, tmp_path):
    base = tmp_path / SID
    (base / "upload").mkdir(parents=True)
    for i in range(5):
        (base / "upload" / f"f{i}.txt").write_text(str(i), encoding="utf-8")
    (base / "output").mkdir(parents=True)
    (base / "output" / "other.txt").write_text("x", encoding="utf-8")

    res = client.post(
        "/file/manifest",
        json={"session_id": SID, "path": "upload", "max_files": 2},
        headers=AUTH,
    )
    assert res.status_code == 200
    body = res.get_json()
    assert len(body["files"]) == 2
    assert body["truncated"] is True
    assert all(item["path"].startswith("upload/") for item in body["files"])

    res = client.post("/file/manifest", json={"session_id": "bad/id"}, headers=AUTH)
    assert res.status_code == 400

    res = client.post(
        "/file/manifest",
        json={"session_id": SID, "path": "../../"},
        headers=AUTH,
    )
    assert res.status_code == 400


# ── Regression: streaming edge cases / security hardening ────────────────────


def test_stream_upload_json_content_type_body_is_not_parsed_as_command(client, tmp_path):
    payload = b'{"session_id":"not-a-valid-session","data":1}'
    res = client.post(
        _url("stream", path="upload/raw.json"),
        data=payload,
        headers={**AUTH, "Content-Type": "application/json"},
    )
    assert res.status_code == 200, res.get_json()
    assert (tmp_path / SID / "upload" / "raw.json").read_bytes() == payload


def test_stream_upload_base64_accepts_wrapped_base64(client, tmp_path):
    payload = b"base64 payload with line wrapping" * 3
    encoded = base64.encodebytes(payload)  # includes newlines every 76 chars
    res = client.post(
        _url("stream", path="upload/wrapped.bin", encoding="base64"),
        data=encoded,
        headers=AUTH,
    )
    assert res.status_code == 200, res.get_json()
    assert (tmp_path / SID / "upload" / "wrapped.bin").read_bytes() == payload


def test_base64_upload_decoder_rejects_data_after_padding_across_chunks():
    with pytest.raises(sandbox_server._StreamBadRequest):
        list(sandbox_server._iter_decoded_upload_chunks(iter([b"QQ==", b"AAAA"]), "base64", 1024))
    with pytest.raises(sandbox_server._StreamBadRequest):
        list(sandbox_server._iter_decoded_upload_chunks(iter([b"QQ==AAAA"]), "base64", 1024))
    chunks = list(
        sandbox_server._iter_decoded_upload_chunks(iter([b"QUJD", b"RA=="]), "base64", 1024)
    )
    assert b"".join(chunks) == b"ABCD"


def test_stream_upload_unicode_path_roundtrip(client, tmp_path):
    name = "output/résumé 100% #? weird.txt"
    payload = "héllo wörld".encode("utf-8")
    res = client.post(_url("stream", path=name), data=payload, headers=AUTH)
    assert res.status_code == 200, res.get_json()
    assert (tmp_path / SID / "output" / "résumé 100% #? weird.txt").read_bytes() == payload

    res = client.get(_url("download", path=name), headers=AUTH)
    assert res.status_code == 200
    assert res.data == payload

    res = client.post(
        "/file/manifest",
        json={"session_id": SID, "path": "output"},
        headers=AUTH,
    )
    assert res.status_code == 200
    files = {item["path"]: item for item in res.get_json()["files"]}
    assert files[name]["size"] == len(payload)
    assert files[name]["sha256"] == hashlib.sha256(payload).hexdigest()


def test_download_zero_byte_full_range_and_head(client, tmp_path):
    target = tmp_path / SID / "output" / "zero.bin"
    target.parent.mkdir(parents=True)
    target.write_bytes(b"")

    res = client.get(_url("download", path="output/zero.bin"), headers=AUTH)
    assert res.status_code == 200
    assert res.data == b""
    assert res.headers["Content-Length"] == "0"

    res = client.get(
        _url("download", path="output/zero.bin"),
        headers={**AUTH, "Range": "bytes=0-"},
    )
    assert res.status_code == 416
    assert res.headers.get("Content-Range") == "bytes */0"

    payload = b"abcdef"
    (target.parent / "six.bin").write_bytes(payload)
    res = client.head(_url("download", path="output/six.bin"), headers=AUTH)
    assert res.status_code == 200
    assert res.headers["Content-Length"] == str(len(payload))
    assert res.data == b""


def test_download_range_invalid_variants_return_json_416(client, tmp_path):
    target = tmp_path / SID / "output" / "data.bin"
    target.parent.mkdir(parents=True)
    target.write_bytes(b"abc")

    huge = "9" * 5000
    for bad_range in (
        f"bytes={huge}-",
        f"bytes=-{huge}",
        "bytes=-0",
        "bytes=5-2",
        "bytes=0-1,3-4",
        "bytes =0-1",
        "bytes=٠-١",
    ):
        res = client.get(
            _url("download", path="output/data.bin"),
            headers={**AUTH, "Range": bad_range},
        )
        assert res.status_code == 416, bad_range
        assert res.is_json, bad_range
        assert res.headers.get("Content-Range") == "bytes */3", bad_range

    res = client.get(
        _url("download", path="output/data.bin"),
        headers={**AUTH, "Range": "Bytes=0-1"},
    )
    assert res.status_code == 206
    assert res.data == b"ab"
    assert res.headers["Content-Range"] == "bytes 0-1/3"


def test_download_streams_multiple_chunks_and_survives_concurrent_delete(
    client, tmp_path, monkeypatch
):
    target = tmp_path / SID / "output" / "gone.bin"
    target.parent.mkdir(parents=True)
    payload = b"0123456789abcdef" * 10
    target.write_bytes(payload)
    monkeypatch.setattr(sandbox_server, "_STREAM_CHUNK_BYTES", 7)

    real_open = os.open

    def open_then_unlink(path, flags, *args, **kwargs):
        fd = real_open(path, flags, *args, **kwargs)
        if Path(path) == target:
            target.unlink()
        return fd

    monkeypatch.setattr(sandbox_server.os, "open", open_then_unlink)
    res = client.get(_url("download", path="output/gone.bin"), headers=AUTH)
    assert res.status_code == 200
    assert res.data == payload
    assert res.headers["Content-Length"] == str(len(payload))
    assert not target.exists()


def test_stream_permission_errors_are_json_403(client, tmp_path):
    if os.geteuid() == 0:
        pytest.skip("root bypasses chmod permission checks")
    locked = tmp_path / SID / "upload" / "locked"
    locked.mkdir(parents=True)
    locked.chmod(0o500)
    try:
        res = client.post(_url("stream", path="upload/locked/file.bin"), data=b"x", headers=AUTH)
        assert res.status_code == 403
        assert res.is_json
        assert not (locked / "file.bin").exists()
    finally:
        locked.chmod(0o700)

    secret = tmp_path / SID / "output" / "secret.bin"
    secret.parent.mkdir(parents=True, exist_ok=True)
    secret.write_bytes(b"secret")
    secret.chmod(0o000)
    try:
        res = client.get(_url("download", path="output/secret.bin"), headers=AUTH)
        assert res.status_code == 403
        assert res.is_json
    finally:
        secret.chmod(0o600)


def test_file_manifest_skips_sandbox_internal_entries_but_keeps_dotfiles(client, tmp_path):
    base = tmp_path / SID
    (base / "upload").mkdir(parents=True)
    (base / "output").mkdir(parents=True)
    (base / ".home" / "cache").mkdir(parents=True)
    (base / ".home" / "cache" / "junk").write_text("junk", encoding="utf-8")
    (base / ".tmp").mkdir()
    (base / ".tmp" / "scratch").write_text("scratch", encoding="utf-8")
    (base / ".iso_migrated").write_text("1", encoding="utf-8")
    (base / "upload" / "a.txt").write_text("alpha", encoding="utf-8")
    (base / "output" / ".env").write_text("kept", encoding="utf-8")

    res = client.post("/file/manifest", json={"session_id": SID}, headers=AUTH)
    assert res.status_code == 200, res.get_json()
    body = res.get_json()
    assert [item["path"] for item in body["files"]] == ["output/.env", "upload/a.txt"]
    assert body["total_bytes"] == len("kept") + len("alpha")


def test_file_manifest_reports_empty_and_unicode_files(client, tmp_path):
    base = tmp_path / SID
    (base / "output" / "nested").mkdir(parents=True)
    (base / "output" / "empty.bin").write_bytes(b"")
    (base / "output" / "nested" / "résumé #1.txt").write_text("ok", encoding="utf-8")

    res = client.post(
        "/file/manifest", json={"session_id": SID, "path": "output"}, headers=AUTH
    )
    assert res.status_code == 200, res.get_json()
    files = {item["path"]: item for item in res.get_json()["files"]}
    assert set(files) == {"output/empty.bin", "output/nested/résumé #1.txt"}
    assert files["output/empty.bin"]["size"] == 0
    assert files["output/empty.bin"]["sha256"] == hashlib.sha256(b"").hexdigest()


def test_file_manifest_skips_symlinked_directories_and_rejects_symlink_root(client, tmp_path):
    base = tmp_path / SID
    (base / "upload").mkdir(parents=True)
    (base / "upload" / "real.txt").write_text("real", encoding="utf-8")
    outside = tmp_path / "outside-dir"
    outside.mkdir()
    (outside / "secret.txt").write_text("secret", encoding="utf-8")
    (base / "upload" / "dirlink").symlink_to(outside, target_is_directory=True)

    res = client.post(
        "/file/manifest", json={"session_id": SID, "path": "upload"}, headers=AUTH
    )
    assert res.status_code == 200, res.get_json()
    assert [item["path"] for item in res.get_json()["files"]] == ["upload/real.txt"]

    res = client.post(
        "/file/manifest", json={"session_id": SID, "path": "upload/dirlink"}, headers=AUTH
    )
    assert res.status_code == 400


def test_file_manifest_rejects_non_object_and_malformed_json(client):
    res = client.post(
        "/file/manifest", data=b"[1, 2]", content_type="application/json", headers=AUTH
    )
    assert res.status_code == 400
    assert res.is_json

    res = client.post(
        "/file/manifest", data=b"{not json", content_type="application/json", headers=AUTH
    )
    assert res.status_code == 400
    assert res.is_json

    res = client.post("/file/manifest", json={"session_id": SID, "path": 0}, headers=AUTH)
    assert res.status_code == 400


def test_file_manifest_handles_concurrent_delete_and_permission_errors(
    client, tmp_path, monkeypatch
):
    base = tmp_path / SID
    (base / "upload").mkdir(parents=True)
    vanish = base / "upload" / "vanishing.txt"
    keep = base / "upload" / "keep.txt"
    vanish.write_text("gone", encoding="utf-8")
    keep.write_text("kept", encoding="utf-8")

    real_open = os.open

    def flaky_open(path, flags, *args, **kwargs):
        if Path(path) == vanish:
            raise FileNotFoundError(str(path))
        return real_open(path, flags, *args, **kwargs)

    monkeypatch.setattr(sandbox_server.os, "open", flaky_open)
    res = client.post(
        "/file/manifest", json={"session_id": SID, "path": "upload"}, headers=AUTH
    )
    assert res.status_code == 200, res.get_json()
    assert [item["path"] for item in res.get_json()["files"]] == ["upload/keep.txt"]
    monkeypatch.setattr(sandbox_server.os, "open", real_open)

    if os.geteuid() == 0:
        pytest.skip("root bypasses chmod permission checks")
    unreadable = base / "upload" / "unreadable.txt"
    unreadable.write_text("no-access", encoding="utf-8")
    unreadable.chmod(0o000)
    try:
        res = client.post(
            "/file/manifest", json={"session_id": SID, "path": "upload"}, headers=AUTH
        )
        assert res.status_code == 403
        assert res.is_json
    finally:
        unreadable.chmod(0o600)

    locked_dir = base / "upload" / "locked"
    locked_dir.mkdir()
    locked_dir.chmod(0o000)
    try:
        res = client.post(
            "/file/manifest", json={"session_id": SID, "path": "upload/locked"}, headers=AUTH
        )
        assert res.status_code == 403
        assert res.is_json
    finally:
        locked_dir.chmod(0o700)


def test_file_manifest_hides_known_internal_work_entries_only(client, tmp_path):
    base = tmp_path / SID
    (base / "upload").mkdir(parents=True)
    (base / "output").mkdir(parents=True)
    for name in (".docx-work", ".session_images", ".kimi_pptd_runtime"):
        d = base / name
        d.mkdir()
        (d / "state").write_text("internal", encoding="utf-8")
    for name in (".session_state.pkl", ".session_state", ".session_globals.json"):
        (base / name).write_text("internal", encoding="utf-8")
    (base / "upload" / "user.txt").write_text("user", encoding="utf-8")
    (base / "upload" / ".env").write_text("kept-dotfile", encoding="utf-8")
    (base / "output" / ".custom").write_text("kept", encoding="utf-8")

    res = client.post("/file/manifest", json={"session_id": SID}, headers=AUTH)
    assert res.status_code == 200, res.get_json()
    paths = [item["path"] for item in res.get_json()["files"]]
    assert paths == ["output/.custom", "upload/.env", "upload/user.txt"]


def test_fix_alloc_ownership_heals_session_root_subtree(tmp_path, monkeypatch):
    base = tmp_path / SID
    nested = base / "output" / "a" / "b"
    nested.mkdir(parents=True)
    (nested / "report.docx").write_bytes(b"PK")
    monkeypatch.setattr(sandbox_server, "WORKSPACE_ROOT", tmp_path)

    calls = []

    def fake_repair(session_id, root, **kwargs):
        calls.append((session_id, Path(root), kwargs))

    monkeypatch.setattr(sandbox_server, "repair_tree_ownership", fake_repair)
    sandbox_server._fix_alloc_ownership(SID, "/")

    assert calls == [
        (SID, base.resolve(), {"dir_mode": None, "ensure_file_owner_rw": False})
    ]


def test_fix_alloc_ownership_repairs_nested_dirs_recursively(tmp_path, monkeypatch):
    if os.geteuid() != 0:
        pytest.skip("requires root for chown")
    base = tmp_path / SID
    nested = base / "output" / "a" / "b"
    nested.mkdir(parents=True)
    leaf = nested / "report.docx"
    leaf.write_bytes(b"PK")
    for p in (base / "output", base / "output" / "a", nested, leaf):
        os.chown(p, 1001, 1001)
    monkeypatch.setattr(sandbox_server, "WORKSPACE_ROOT", tmp_path)
    monkeypatch.setattr(isolation, "WORKSPACE_ROOT", tmp_path)

    sandbox_server._fix_alloc_ownership(SID, "/")
    auid, agid = isolation.alloc_ids(SID)
    for p in (nested, leaf):
        st = p.stat()
        assert (st.st_uid, st.st_gid) == (auid, agid), p
