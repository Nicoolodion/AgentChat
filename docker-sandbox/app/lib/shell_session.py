"""
Persistent-shell *state* helpers (no live process).

The sandbox API runs under gunicorn ``sync`` workers (2 by default) with no
session affinity, so a long-lived interactive shell process owned by one worker
would not be reachable from the next request. Instead, a "shell session" is a
small on-disk state record — the last working directory plus the environment
variables the user changed. Each ``shell_session`` call runs a fresh
``/bin/sh -c`` with that state restored, then writes back the resulting cwd/env.

Because nothing stays resident, there is no process to run 24/7; the state file
is dropped after an idle TTL (or immediately on ``close``). This persists the
things that actually matter across calls — ``cd`` and ``export`` / ``source
venv/bin/activate`` — while non-exported shell variables, aliases, functions
and background jobs intentionally do not persist.

Pure stdlib (json/os/re/time) so it is unit-testable without the server.
"""

import json
import os
import time
from typing import Any, Optional

from isolation import ISOLATION_ENV_KEYS

# Environment variables that change on their own and must never be persisted
# (they would pin stale values or leak process internals).
VOLATILE_ENV_KEYS = {
    "_",
    "SHLVL",
    "PWD",
    "OLDPWD",
    "RANDOM",
    "SECONDS",
    "PS1",
    "PS2",
    "PS4",
}

# Upper bounds so a session cannot bloat the state file with a huge env.
MAX_ENV_BYTES = 256 * 1024
MAX_ENV_KEYS = 512


def parse_env_nul(blob: bytes) -> dict[str, str]:
    """Parse the output of ``env -0`` (NUL-separated ``KEY=VALUE`` records)."""
    env: dict[str, str] = {}
    for chunk in blob.split(b"\x00"):
        if not chunk:
            continue
        text = chunk.decode("utf-8", "replace")
        eq = text.find("=")
        if eq <= 0:
            continue
        env[text[:eq]] = text[eq + 1 :]
    return env


def compute_env_delta(
    base: dict[str, str], captured: dict[str, str]
) -> dict[str, str]:
    """Return the env vars to persist: those differing from the fresh default.

    ``base`` is the environment injected at process start (before the session's
    persisted overlay is applied for diffing purposes it must be the CLEAN
    default). ``captured`` is the post-command environment. Anything that still
    equals the default is dropped; volatile keys are always dropped. Oversized
    results return ``{}`` (persist nothing) rather than a truncated env.
    """
    delta: dict[str, str] = {}
    for key, value in captured.items():
        if key in VOLATILE_ENV_KEYS:
            continue
        # Isolation-owned variables are pinned by the server on every launch;
        # never persist a stale/user override (e.g. HOME=/root, TMPDIR=/tmp).
        if key in ISOLATION_ENV_KEYS:
            continue
        if base.get(key) == value:
            continue
        delta[key] = value

    if len(delta) > MAX_ENV_KEYS:
        return {}
    try:
        encoded = json.dumps(delta).encode("utf-8")
    except (TypeError, ValueError):
        return {}
    if len(encoded) > MAX_ENV_BYTES:
        return {}
    return delta


def normalize_cwd(raw_cwd: str, session_root: str) -> str:
    """Clamp a captured ``pwd`` to a workspace-relative directory.

    Returns ``"."`` for the workspace root and whenever the cwd escaped the
    workspace (so a later call can never be pointed outside it).
    """
    raw = (raw_cwd or "").strip()
    if not raw:
        return "."
    try:
        root = os.path.realpath(session_root)
        target = os.path.realpath(raw)
    except (OSError, ValueError):
        return "."
    if target == root:
        return "."
    if target.startswith(root + os.sep):
        rel = os.path.relpath(target, root)
        if rel == "." or rel.startswith(".."):
            return "."
        return rel.replace(os.sep, "/")
    return "."


def load_state(
    path: str, ttl_seconds: int, *, now: Optional[float] = None
) -> Optional[dict[str, Any]]:
    """Load a session state file, returning ``None`` when missing or expired."""
    now = time.time() if now is None else now
    try:
        st = os.stat(path)
    except OSError:
        return None
    if ttl_seconds and ttl_seconds > 0 and now - st.st_mtime > ttl_seconds:
        return None
    try:
        with open(path, "r", encoding="utf-8") as f:
            data = json.load(f)
    except (OSError, ValueError):
        return None
    return data if isinstance(data, dict) else None


def is_expired(path: str, ttl_seconds: int, *, now: Optional[float] = None) -> bool:
    """True when a state file is older than the idle TTL (never true if TTL<=0)."""
    if not ttl_seconds or ttl_seconds <= 0:
        return False
    now = time.time() if now is None else now
    try:
        return now - os.stat(path).st_mtime > ttl_seconds
    except OSError:
        return False


def save_state_atomic(path: str, state: dict[str, Any]) -> None:
    """Atomically write the session state (tmp + os.replace)."""
    tmp = f"{path}.tmp.{os.getpid()}"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(state, f)
    os.replace(tmp, path)


__all__ = [
    "VOLATILE_ENV_KEYS",
    "MAX_ENV_BYTES",
    "MAX_ENV_KEYS",
    "parse_env_nul",
    "compute_env_delta",
    "normalize_cwd",
    "load_state",
    "is_expired",
    "save_state_atomic",
]
