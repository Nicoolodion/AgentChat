"""Unit tests for the persistent-shell state helpers (pure logic)."""
import os
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "app" / "lib"))

import shell_session  # noqa: E402


# ── env parsing / diff ────────────────────────────────────────────────────────

def test_parse_env_nul_handles_values_with_newlines():
    blob = b"FOO=bar\x00MULTI=a\nb\x00BAD\x00=emptykey\x00EMPTY=\x00"
    env = shell_session.parse_env_nul(blob)
    assert env["FOO"] == "bar"
    assert env["MULTI"] == "a\nb"
    assert env["EMPTY"] == ""
    assert "BAD" not in env


def test_compute_env_delta_keeps_changes_drops_defaults_and_volatile():
    base = {"PATH": "/usr/bin", "HOME": "/root"}
    captured = {
        "PATH": "/usr/bin",          # unchanged -> drop
        "HOME": "/root",             # unchanged -> drop
        "MY_VAR": "custom",          # changed -> keep
        "PWD": "/somewhere",         # volatile -> drop
        "SHLVL": "2",                # volatile -> drop
    }
    delta = shell_session.compute_env_delta(base, captured)
    assert delta == {"MY_VAR": "custom"}


def test_compute_env_delta_persists_overridden_default():
    base = {"PATH": "/usr/bin"}
    captured = {"PATH": "/venv/bin:/usr/bin"}
    assert shell_session.compute_env_delta(base, captured) == {
        "PATH": "/venv/bin:/usr/bin"
    }


# ── cwd normalization ─────────────────────────────────────────────────────────

def test_normalize_cwd_root_and_subdir(tmp_path):
    root = str(tmp_path)
    assert shell_session.normalize_cwd(root, root) == "."
    sub = tmp_path / "temp"
    sub.mkdir()
    assert shell_session.normalize_cwd(str(sub), root) == "temp"


def test_normalize_cwd_rejects_escape(tmp_path):
    root = str(tmp_path / "ws")
    os.makedirs(root)
    assert shell_session.normalize_cwd("/etc", root) == "."
    assert shell_session.normalize_cwd(str(tmp_path), root) == "."


def test_normalize_cwd_empty(tmp_path):
    assert shell_session.normalize_cwd("", str(tmp_path)) == "."


# ── state persistence ─────────────────────────────────────────────────────────

def test_save_and_load_roundtrip(tmp_path):
    path = str(tmp_path / "s.json")
    shell_session.save_state_atomic(path, {"cwd": "temp", "env": {"A": "1"}})
    loaded = shell_session.load_state(path, ttl_seconds=60)
    assert loaded == {"cwd": "temp", "env": {"A": "1"}}


def test_load_state_missing_returns_none(tmp_path):
    assert shell_session.load_state(str(tmp_path / "nope.json"), 60) is None


def test_load_state_expired_returns_none(tmp_path):
    path = tmp_path / "s.json"
    shell_session.save_state_atomic(str(path), {"cwd": "."})
    old = time.time() - 1000
    os.utime(path, (old, old))
    assert shell_session.load_state(str(path), ttl_seconds=60) is None
    assert shell_session.is_expired(str(path), 60) is True


def test_is_expired_disabled_when_ttl_zero(tmp_path):
    path = tmp_path / "s.json"
    shell_session.save_state_atomic(str(path), {"cwd": "."})
    assert shell_session.is_expired(str(path), 0) is False


def test_load_state_corrupt_returns_none(tmp_path):
    path = tmp_path / "s.json"
    path.write_text("{not json", encoding="utf-8")
    assert shell_session.load_state(str(path), 60) is None


def test_compute_env_delta_drops_isolation_owned_keys():
    base = {"HOME": "/session/home", "TMPDIR": "/session/tmp", "PATH": "/usr/bin"}
    captured = {
        "HOME": "/root",
        "TMPDIR": "/tmp",
        "TMP": "/tmp",
        "TEMP": "/tmp",
        "DOTNET_CLI_HOME": "/root",
        "NUGET_PACKAGES": "/tmp/nuget",
        "NUGET_HTTP_CACHE_PATH": "/tmp/nuget-http",
        "NUGET_SCRATCH": "/tmp/nuget-scratch",
        "XDG_CACHE_HOME": "/tmp/cache",
        "XDG_CONFIG_HOME": "/tmp/config",
        "XDG_DATA_HOME": "/tmp/data",
        "PATH": "/usr/bin",
        "CUSTOM": "1",
    }
    assert shell_session.compute_env_delta(base, captured) == {"CUSTOM": "1"}
