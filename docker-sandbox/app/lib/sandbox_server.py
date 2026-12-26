"""
Chatinterface Agent Sandbox HTTP API Server
Provides isolated code execution, file operations, and document conversion.
"""

import argparse
import base64
import csv
import errno
import fcntl
import hashlib
import io
import json
import logging
import mimetypes
import os
import queue
import re
import shlex
import shutil
import signal
import stat
import subprocess
import sys
import threading
import time
import traceback
import uuid
import zipfile
from contextlib import contextmanager
from datetime import datetime
from pathlib import Path
from typing import Any, Callable, Iterator, Optional

from flask import Flask, request, jsonify, Response
from werkzeug.exceptions import BadRequest

# Local helper module (same directory): persistent, streaming, leak-proof
# Python execution. See python_exec.py for details.
from python_exec import (
    run_python,
    build_sanitized_env,
    shell_command_has_blocked_egress,
)
from shell_policy import RESTRICTED_PATH, is_shell_blacklisted
from isolation import (
    ISOLATION_ENV_KEYS,
    alloc_ids,
    apply_session_env,
    as_session_uid,
    assert_session_runtime_ownership,
    clean_shared_tmp_dotnet,
    drop_to_session,
    prepare_session_runtime,
    prepare_session_with_migration,
    repair_tree_ownership,
    reset_session_dotnet_state,
    seed_dotnet_first_run_state,
    session_home,
    session_tmp_dir,
    verify_alloc_ownership,
)
import ocr as ocr_engine
import audio as audio_engine
import file_tools
import shell_session

# Configure logging
logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(message)s",
    stream=sys.stdout,
)
logger = logging.getLogger("sandbox")

app = Flask(__name__)

# Configuration
WORKSPACE_ROOT = Path(os.environ.get("SANDBOX_WORKSPACE", "/workspace"))
MAX_EXECUTION_TIME = int(os.environ.get("SANDBOX_MAX_EXECUTION_TIME", "300"))
DEFAULT_TIMEOUT = int(os.environ.get("SANDBOX_DEFAULT_TIMEOUT", "60"))
MAX_OUTPUT_SIZE = 10 * 1024 * 1024  # 10MB

# Shared bearer token required on every API route. When unset, the sandbox
# starts (local dev / LAN-lab setups) but every non-health route returns 401 —
# the app's sandbox client must send `Authorization: Bearer <token>` to work.
SANDBOX_AUTH_TOKEN = os.environ.get("SANDBOX_AUTH_TOKEN", "")

# ── Persistent-shell session state ───────────────────────────────────────────
# A "shell session" is an on-disk record (cwd + changed env vars), NOT a live
# process: the API runs under gunicorn sync workers with no session affinity, so
# a resident shell could not be reached reliably from the next request. State is
# root-owned under /workspace/.shell_sessions and is swept after the idle TTL,
# so nothing runs (and nothing lingers) indefinitely.
SHELL_STATE_DIR = WORKSPACE_ROOT / ".shell_sessions"
SHELL_SESSION_TTL_SECONDS = int(
    os.environ.get("SANDBOX_SHELL_SESSION_TTL_SECONDS", "1800")
)
# Cap on retained session records; oldest are evicted beyond this.
SHELL_SESSION_MAX = int(os.environ.get("SANDBOX_SHELL_SESSION_MAX", "200"))

# Per-session UID isolation (see isolation.py). The server runs as root and
# chowns each session directory to a dedicated uid (mode 0700). User code runs
# as that uid via a full privilege drop, so one session cannot touch another's
# files (audit 2.1/2.3).


def _run_as_alloc(
    session_id: str,
    argv: list[str],
    env: dict,
    cwd: str,
    timeout: int,
    on_chunk: Optional[Callable[[str, str], None]] = None,
    kill_group_on_exit: bool = False,
    isolation_env_overrides: Optional[dict[str, str]] = None,
) -> dict:
    """Run ``argv`` as the session's dedicated uid with a process-group timeout.

    Returns ``{stdout, stderr, exit_code, timed_out, error}``.

    ``kill_group_on_exit`` makes the whole process group get SIGKILLed after a
    normal completion too. The persistent-shell route uses it so a command that
    spawned a background job (``foo &``) cannot leave a process running past the
    call — the session model is state-on-disk, not a resident daemon.

    Isolation-owned env vars are re-pinned on a copy immediately before launch
    (after any persisted shell overlay) so stale state cannot override them.
    ``isolation_env_overrides`` allows an explicit alloc-owned override (e.g.
    pptx's throwaway LibreOffice profile) for those keys only.
    """
    launch_env = dict(env)
    apply_session_env(
        launch_env,
        session_id,
        repair=False,
        overrides=isolation_env_overrides,
    )
    proc = subprocess.Popen(
        argv,
        cwd=cwd,
        env=launch_env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        bufsize=1,
        start_new_session=True,
        preexec_fn=drop_to_session(session_id),
    )
    # Capture the group id while the leader is still alive; after proc.wait()
    # getpgid would fail (ESRCH) because the leader has been reaped.
    try:
        _pgid: Optional[int] = os.getpgid(proc.pid)
    except OSError:
        _pgid = None

    out_q: "queue.Queue[tuple[str, str]]" = queue.Queue()

    def reader(pipe, tag: str) -> None:
        try:
            for line in pipe:
                out_q.put((tag, line))
        except Exception:
            pass
        finally:
            out_q.put((tag, ""))

    t_out = threading.Thread(target=reader, args=(proc.stdout, "stdout"), daemon=True)
    t_err = threading.Thread(target=reader, args=(proc.stderr, "stderr"), daemon=True)
    t_out.start()
    t_err.start()

    eof = {"stdout": False, "stderr": False}
    stdout_buf: list[str] = []
    stderr_buf: list[str] = []
    timed_out = False
    deadline = time.time() + timeout
    while True:
        remaining = deadline - time.time()
        if remaining <= 0:
            timed_out = True
            break
        try:
            tag, line = out_q.get(timeout=remaining)
        except queue.Empty:
            timed_out = True
            break
        if line == "":
            eof[tag] = True
            if all(eof.values()):
                break
            continue
        stdout_buf.append(line) if tag == "stdout" else stderr_buf.append(line)
        if on_chunk:
            try:
                on_chunk(tag, line)
            except Exception:
                pass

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
        while True:
            try:
                tag, line = out_q.get_nowait()
            except queue.Empty:
                break
            if line == "":
                continue
            stdout_buf.append(line) if tag == "stdout" else stderr_buf.append(line)
            if on_chunk:
                try:
                    on_chunk(tag, line)
                except Exception:
                    pass
        return {
            "stdout": "".join(stdout_buf)[-MAX_OUTPUT_SIZE:],
            "stderr": "".join(stderr_buf)[-MAX_OUTPUT_SIZE:],
            "exit_code": -1,
            "timed_out": True,
            "error": f"timed out after {timeout}s",
        }

    try:
        proc.wait(timeout=10)
    except Exception:
        pass
    while True:
        try:
            tag, line = out_q.get_nowait()
        except queue.Empty:
            break
        if line == "":
            continue
        stdout_buf.append(line) if tag == "stdout" else stderr_buf.append(line)
        if on_chunk:
            try:
                on_chunk(tag, line)
            except Exception:
                pass
    t_out.join(timeout=2)
    t_err.join(timeout=2)

    # Optional: reap any background children the command left in its group.
    if kill_group_on_exit and _pgid is not None:
        try:
            os.killpg(_pgid, signal.SIGKILL)
        except OSError:
            pass

    return {
        "stdout": "".join(stdout_buf)[-MAX_OUTPUT_SIZE:],
        "stderr": "".join(stderr_buf)[-MAX_OUTPUT_SIZE:],
        "exit_code": proc.returncode if proc.returncode is not None else -1,
        "timed_out": False,
        "error": None,
    }


# Ensure workspace exists
WORKSPACE_ROOT.mkdir(parents=True, exist_ok=True)


def make_error(message: str, status_code: int = 400) -> tuple[Response, int]:
    return jsonify({"error": message, "success": False}), status_code


def make_success(data: dict[str, Any]) -> Response:
    return jsonify({"success": True, **data})


def _json_from_line_stream(text: str) -> Optional[dict]:
    """Return the last JSON object printed on its own line, if any.

    The PDF scripts print one JSON line as their result; anything else on
    stdout is incidental (warnings, progress).
    """
    for line in reversed((text or "").splitlines()):
        line = line.strip()
        if line.startswith("{") and line.endswith("}"):
            try:
                parsed = json.loads(line)
                if isinstance(parsed, dict):
                    return parsed
            except Exception:
                continue
    return None


# session_id values are interpolated into workspace paths and used as alloc
# uid keys. They must never contain path separators or traversal sequences.
# The TS client always sends UUID/cuid ids; "default" is tolerated for legacy
# callers. Every other value must match this safe pattern.
_VALID_SESSION_ID_RE = re.compile(r"^[A-Za-z0-9_-]{8,128}$")


@app.before_request
def _check_auth() -> Optional[tuple]:
    """Require the shared bearer token on every route except /health.

    The health endpoint stays open so the container healthcheck and the app's
    sandbox-reachability probe work without a token. Every other route
    (code exec, file I/O, conversions, OCR/whisper status) returns 401 when the
    token is missing or wrong.
    """
    if request.path == "/health":
        return None
    if not SANDBOX_AUTH_TOKEN:
        return make_error("Sandbox auth token (SANDBOX_AUTH_TOKEN) is not configured", 503)
    header = request.headers.get("Authorization", "")
    expected = f"Bearer {SANDBOX_AUTH_TOKEN}"
    if header != expected:
        return make_error("Unauthorized", 401)
    return None


@app.before_request
def _validate_session_id() -> Optional[tuple]:
    if request.method != "POST":
        return None
    # Streaming uploads carry raw file bytes (a JSON file body included); do
    # not parse/consume that body as a JSON command. The route validates its
    # own session_id query parameter.
    if request.path == "/file/stream":
        return None
    data = request.get_json(silent=True)
    if not isinstance(data, dict) or "session_id" not in data:
        return None
    sid = data.get("session_id")
    if sid == "default":
        return None
    if not isinstance(sid, str) or not _VALID_SESSION_ID_RE.match(sid):
        return make_error(
            "Invalid session_id; must match ^[A-Za-z0-9_-]{8,128}$", 400
        )
    return None


def _capture_failure(prefix: str, jr: dict) -> tuple[Response, int]:
    """Format an alloc-subprocess failure/timeout including captured output.

    ``_run_as_alloc`` already captures stdout/stderr even on timeout; surfacing
    them (mirroring ``_build_pptx_result``) makes opaque "timed out" / failure
    messages self-explanatory in the agent UI.
    """
    stdout = (jr.get("stdout") or "").strip()
    stderr = (jr.get("stderr") or "").strip()
    parts = [prefix]
    if stdout:
        parts.append(f"stdout:\n{stdout}")
    if stderr:
        parts.append(f"stderr:\n{stderr}")
    status = 504 if jr.get("timed_out") else 500
    return make_error("\n".join(parts).strip(), status)


def resolve_workspace_path(session_id: str, sub_path: str = "") -> Path:
    """Resolve a path within the session workspace, preventing traversal."""
    session_workspace = (WORKSPACE_ROOT / session_id).resolve()
    session_workspace.mkdir(parents=True, exist_ok=True)
    # A root-created session root (e.g. first access before the sandbox's
    # prepare_session) must still be traversable by the session's alloc uid.
    # Best-effort when called inside as_session_uid (already the owner).
    _chown_alloc(session_workspace, session_id)
    try:
        os.chmod(session_workspace, 0o700)
    except OSError:
        pass

    if sub_path:
        target = (session_workspace / sub_path.lstrip("/")).resolve()
    else:
        target = session_workspace

    # Security: prevent path traversal outside the workspace. relative_to
    # raises ValueError if target is not within session_workspace, which is
    # stricter and symlink-safer than a str().startswith() prefix check.
    try:
        target.relative_to(session_workspace)
    except ValueError:
        raise ValueError("Path traversal detected")

    return target


def _chown_alloc(path: Path, session_id: str) -> None:
    """Best-effort: hand ownership of a server-created path to the session uid."""
    auid, agid = alloc_ids(session_id)
    try:
        os.lchown(path, auid, agid)
    except OSError:
        pass


def _fix_alloc_ownership(session_id: str, sub_path: str) -> None:
    """Re-assert alloc ownership of a workspace path so the dropped alloc uid
    can traverse to and access it.

    The workspace is a host bind-mount shared with the Node app, which creates
    upload/ (and sometimes deeper) entries as its own uid; the sandbox's
    one-shot migration (gated by ``.iso_migrated``) never re-fixes them.
    ``mkdir(parents=True, exist_ok=True)`` in file_write is a no-op when the
    dir already exists host-owned, so the alloc uid ends up unable to
    traverse/stat the path — surfacing as ``PermissionError`` -> HTML 500 ->
    ``sandbox 500 (non-JSON response)`` for pptx_check/pptx_render and any
    file tool touching a host-created/​uploaded path.

    Runs as root (called before the ``as_session_uid`` block), so ownership is
    fixed regardless of who created the entries. Only the owner is changed —
    existing modes are preserved (an alloc-owned 0700 dir is still traversable
    by its owner, and the 0700 ``<sid>`` root keeps sibling isolation). For a
    directory target the whole subtree is repaired (skipping symlinks); the
    session root itself is accepted (``path="/"``), so root-level manifests
    heal nested host/root-owned dirs. No-op when the path does not (yet) exist
    or lies outside the session workspace.
    """
    auid, agid = alloc_ids(session_id)
    try:
        session_workspace = (WORKSPACE_ROOT / session_id).resolve()
        raw = (sub_path or "").lstrip("/")
        if raw:
            target = (session_workspace / raw).resolve(strict=False)
        else:
            target = session_workspace
    except Exception:
        return
    # Security/containment: never chown outside the session workspace. This
    # mirrors resolve_workspace_path's relative_to guard, so a ``..`` in the
    # raw sub_path cannot trick us into chowning host files.
    try:
        target.relative_to(session_workspace)
    except ValueError:
        return
    # Climb parent dirs up to and including the session workspace.
    chain: list[Path] = []
    cur = target
    while cur not in chain:
        chain.append(cur)
        if cur == session_workspace or cur.parent == cur:
            break
        cur = cur.parent
    if chain and chain[-1] != session_workspace:
        # Target resolved outside the session (containment already checked);
        # keep the whole chain untouched rather than chowning a stray parent.
        return
    # Top-down so traversable ownership is established from the root downwards.
    for p in reversed(chain):
        try:
            os.lchown(p, auid, agid)
        except OSError:
            pass
    # If the target is a directory, repair the entire subtree (symlink-safe) so
    # list/read/delete of nested host-owned entries works — and root path "/"
    # heals root-level nested dirs instead of early-returning.
    if target.is_dir():
        repair_tree_ownership(
            session_id,
            target,
            dir_mode=None,
            ensure_file_owner_rw=False,
        )


def _session_home(session_id: str) -> Path:
    """Per-session alloc-owned HOME (see :func:`isolation.session_home`)."""
    return session_home(session_id)


def _alloc_run_env(session_id: str, *, base: Optional[dict] = None) -> dict:
    """Sanitized env for a subprocess that will drop to the session's alloc uid.

    HOME, TMPDIR and all XDG/NUGET profile/cache vars point at the per-session
    tree so the dropped process never reads or writes shared-root entries in
    /tmp (which would either collide with or be blocked by root-owned entries).

    TMPDIR is per-session on purpose: toolchains create FIXED-NAME entries under
    $TMPDIR (dotnet's named mutexes live in ``$TMPDIR/.dotnet/shm``) and later
    require them to be owned by the calling uid. With TMPDIR=/tmp a root health
    probe (`dotnet --version`) creates /tmp/.dotnet/shm/NuGet-Migrations
    root-owned 0600 and every session build then fails with
    "The system cannot open the device or file specified. : 'NuGet-Migrations'".

    The per-session NuGet migration completion marker is pre-seeded so NuGet
    skips the migration/mutex path entirely, and MSBuild/dotnet side processes
    are disabled so no daemon holds locks past the command.
    """
    env = build_sanitized_env(base)
    apply_session_env(env, session_id)
    return env


def ensure_session_dirs(session_id: str) -> Path:
    """Create the session directory structure owned by its dedicated uid.

    Runs as root: chowns the tree to the session's ``alloc`` uid (mode 0700),
    so user code (which drops to that uid) can access its own files but no
    sibling session can. Subsequent file/docx ops switch effective uid to
    ``alloc`` to touch these files.
    """
    try:
        return prepare_session_with_migration(session_id)
    except Exception as e:
        logger.warning("[isolation] prepare error for %s: %s", session_id, e)
        session_workspace = WORKSPACE_ROOT / session_id
        session_workspace.mkdir(parents=True, exist_ok=True)
        for path in (
            session_workspace,
            session_workspace / "upload",
            session_workspace / "output",
            session_workspace / "temp",
        ):
            try:
                path.mkdir(parents=True, exist_ok=True)
                _chown_alloc(path, session_id)
                os.chmod(path, 0o700)
            except OSError:
                pass
        return session_workspace


# ═══════════════════════════════════════════════════════════════════════════════
# Health
# ═══════════════════════════════════════════════════════════════════════════════

# Root-owned scratch area for the /health probes. It is deliberately stable (not
# a fresh mkdtemp) so dotnet's first-run sentinels persist and probes stay fast,
# and it is mode 0700 root-owned so no session uid can write into it. Without a
# private TMPDIR a root `dotnet --version` creates
# /tmp/.dotnet/shm/NuGet-Migrations root-owned, which then breaks EVERY session
# `dotnet build` (docx_build) with "The system cannot open the device or file
# specified. : 'NuGet-Migrations'".
_PROBE_ROOT = Path("/tmp/.sb-probe")


def _probe_env() -> dict:
    env = dict(os.environ)
    home = _PROBE_ROOT / "home"
    tmp = _PROBE_ROOT / "tmp"
    for d in (
        tmp,
        home,
        home / ".cache",
        home / ".config",
        home / ".local" / "share",
        home / ".local" / "share" / "NuGet" / "Migrations",
        home / ".dotnet",
        home / "nuget" / "packages",
        home / "nuget" / "http-cache",
        home / "nuget" / "scratch",
    ):
        try:
            d.mkdir(mode=0o700, parents=True, exist_ok=True)
            os.chmod(d, 0o700)
        except OSError:
            pass
    # Never let a root health probe inherit or reuse the legacy shared
    # /tmp/.dotnet (foreign-owned/symlink included): sessions must use their own
    # per-session TMPDIR. Also pre-seed the root probe's NuGet marker so
    # `dotnet --version` skips the migration mutex.
    clean_shared_tmp_dotnet()
    try:
        seed_dotnet_first_run_state(home, os.geteuid(), os.getegid())
    except OSError:
        pass
    env["TMPDIR"] = str(tmp)
    env["TMP"] = env["TMPDIR"]
    env["TEMP"] = env["TMPDIR"]
    env["HOME"] = str(home)
    env["DOTNET_CLI_HOME"] = str(home)
    env["XDG_CACHE_HOME"] = str(home / ".cache")
    env["XDG_CONFIG_HOME"] = str(home / ".config")
    env["XDG_DATA_HOME"] = str(home / ".local" / "share")
    env["NUGET_PACKAGES"] = str(home / "nuget" / "packages")
    env["NUGET_HTTP_CACHE_PATH"] = str(home / "nuget" / "http-cache")
    env["NUGET_SCRATCH"] = str(home / "nuget" / "scratch")
    env["DOTNET_CLI_TELEMETRY_OPTOUT"] = "1"
    env["DOTNET_NOLOGO"] = "1"
    env["DOTNET_SKIP_FIRST_TIME_EXPERIENCE"] = "1"
    env["MSBUILDDISABLENODEREUSE"] = "1"
    env["DOTNET_CLI_USE_MSBUILD_SERVER"] = "0"
    return env


@app.route("/health", methods=["GET"])
def health() -> Response:
    """Health check endpoint."""
    checks = {
        "python": True,
        "node": False,
        "playwright": False,
        "libreoffice": False,
        "dotnet": False,
        "isolation": os.geteuid() == 0,
    }

    probe_env = _probe_env()
    try:
        subprocess.run(
            ["node", "--version"], capture_output=True, check=True, timeout=5, env=probe_env
        )
        checks["node"] = True
    except Exception:
        pass

    try:
        import playwright
        checks["playwright"] = True
    except ImportError:
        pass

    try:
        subprocess.run(
            ["libreoffice", "--version"], capture_output=True, check=True, timeout=10,
            env=probe_env,
        )
        checks["libreoffice"] = True
    except Exception:
        pass

    try:
        subprocess.run(
            ["dotnet", "--version"], capture_output=True, check=True, timeout=20, env=probe_env
        )
        checks["dotnet"] = True
    except Exception:
        pass

    all_ok = all(checks.values())
    return jsonify({
        "status": "ok" if all_ok else "degraded",
        "checks": checks,
        "workspace_root": str(WORKSPACE_ROOT),
    })


# ═══════════════════════════════════════════════════════════════════════════════
# Python Execution (IPython-like, persistent per session_id)
# ═══════════════════════════════════════════════════════════════════════════════

# Python execution lives in python_exec.run_python (persistent state, real-time
# streaming, process-group timeouts). The routes below just adapt it to HTTP.


@app.route("/exec/python", methods=["POST"])
def exec_python() -> Response:
    """Execute Python code with persistent session state."""
    data = request.get_json(force=True) or {}
    code = data.get("code", "")
    session_id = data.get("session_id", "default")
    timeout = int(data.get("timeout", DEFAULT_TIMEOUT))

    if not code:
        return make_error("Missing 'code' field", 400)

    logger.info(f"[python] session={session_id} timeout={timeout}")

    result = run_python(code, session_id, timeout, WORKSPACE_ROOT)
    return jsonify(result)


@app.route("/exec/python/stream", methods=["POST"])
def exec_python_stream():
    """Stream Python execution output as it happens.

    Emits a JSON object per line:
      {"t":"stdout","s":"..."} / {"t":"stderr","s":"..."}  — live chunks
      {"t":"result", ...}                                   — final result record
    """
    data = request.get_json(force=True) or {}
    code = data.get("code", "")
    session_id = data.get("session_id", "default")
    timeout = int(data.get("timeout", DEFAULT_TIMEOUT))

    if not code:
        return make_error("Missing 'code' field", 400)

    logger.info(f"[python/stream] session={session_id} timeout={timeout}")

    def generate():
        # Run execution in a worker thread; forward live chunks (stdout/stderr
        # lines) through a queue as newline-delimited JSON, then emit the
        # final result record.
        import queue as _q
        import threading as _t

        out_q: "_q.Queue" = _q.Queue()

        def worker():
            def cb(stream, text):
                out_q.put({"t": stream, "s": text})
            try:
                res = run_python(code, session_id, timeout, WORKSPACE_ROOT, on_chunk=cb)
                out_q.put({"t": "result", "data": res})
            except Exception as e:  # pragma: no cover
                out_q.put({"t": "result", "data": {
                    "stdout": "", "stderr": "", "images": [],
                    "error": str(e), "execution_time_ms": 0,
                }})

        th = _t.Thread(target=worker, daemon=True)
        th.start()
        while True:
            item = out_q.get(timeout=timeout + 10)
            yield json.dumps(item) + "\n"
            if item.get("t") == "result":
                break

    return Response(generate(), mimetype="application/x-ndjson")


# ═══════════════════════════════════════════════════════════════════════════════
# Shell Execution
# ═══════════════════════════════════════════════════════════════════════════════

# ── Shell egress defense-in-depth ─────────────────────────────────────────────
# `sh -c` cannot be intercepted at the socket level (unlike ipython, which runs
# through the patched Python wrapper), so we pre-scan the command. The target
# extraction + decisions live in python_exec (pure/stdlib, unit-tested):
#   * URLs, bare host:port tokens, scp/rsync user@host:path forms and bare
#     host arguments of network client programs are extracted as targets;
#   * a target is blocked when it is RFC1918 / link-local / metadata / CGNAT,
#     or a hostname that DNS-resolves to one;
#   * loopback is allowed so a session can query the dev server it started
#     itself, except the sandbox's own service ports (8080);
#   * a private IP in a NON-network command (grep/sed/echo/writing a config) is
#     data, not egress, and is not blocked;
#   * curl/wget flags that pin an address (--resolve/--connect-to/...) block.
# It is string+resolution matching, NOT a security boundary: obfuscation can
# evade it, and the real containment is the per-session UID + container netns +
# host/gluetun firewall. NOTE: no HTTP(S)_PROXY env vars are exported to shell
# subprocesses; this scan is all the shell path has.


@app.route("/exec/shell", methods=["POST"])
def exec_shell() -> Response:
    """Execute a shell command in the session workspace."""
    data = request.get_json(force=True) or {}
    command = data.get("command", "")
    session_id = data.get("session_id", "default")
    working_dir = data.get("working_dir", "")
    timeout = int(data.get("timeout", DEFAULT_TIMEOUT))

    if not command:
        return make_error("Missing 'command' field", 400)

    if is_shell_blacklisted(command):
        return make_error("Command blocked by security policy", 403)

    if shell_command_has_blocked_egress(command):
        return make_error(
            "Command targets a private/LAN address or uses an egress-bypass "
            "flag (sandbox egress policy). Use web_fetch/web_download for "
            "fetching external URLs.",
            403,
        )

    session_workspace = ensure_session_dirs(session_id)
    cwd = session_workspace
    if working_dir:
        try:
            cwd = resolve_workspace_path(session_id, working_dir)
        except ValueError:
            return make_error("Invalid working directory", 400)

    logger.info(f"[shell] session={session_id} cmd={command[:80]}")

    # Run the command with a secret-scrubbed environment so credentials that
    # happen to be present in the container env are not handed to user code
    # (audit 2.5). HOME points at a per-session alloc-owned .home so tools the
    # agent shells out to (libreoffice, etc.) can write caches without polluting
    # or being blocked by root-owned /tmp entries. umask 077 keeps any files the
    # command creates private within the session's own uid (defense-in-depth for 2.1).
    shell_env = _alloc_run_env(session_id, base=os.environ.copy())
    shell_env["WORKSPACE_DIR"] = str(session_workspace)
    shell_env["PATH"] = RESTRICTED_PATH + os.pathsep + shell_env.get("PATH", "")

    start = time.time()

    # Run under the session's dedicated uid: it cannot reach any other
    # session's workspace (audit 2.1/2.3).
    try:
        jr = _run_as_alloc(
            session_id,
            ["/bin/sh", "-c", command],
            shell_env,
            str(cwd),
            min(timeout, MAX_EXECUTION_TIME),
        )
        duration_ms = int((time.time() - start) * 1000)
        return jsonify({
            "stdout": jr["stdout"],
            "stderr": jr["stderr"],
            "exit_code": jr["exit_code"],
            "error": jr.get("error"),
            "duration_ms": duration_ms,
        })
    except Exception as e:
        logger.exception("[shell] exec failed")
        return jsonify({
            "stdout": "",
            "stderr": str(e),
            "exit_code": -1,
            "error": str(e),
            "duration_ms": int((time.time() - start) * 1000),
        })


# ── Persistent shell session (state on disk, no resident process) ─────────────
# See shell_session.py for the design rationale. Each call:
#   1. loads the session's cwd + persisted env (if not expired),
#   2. runs the command in a fresh /bin/sh with that state restored,
#   3. captures the resulting cwd + env and writes the state back,
#   4. kills any background children so nothing lingers.
# Idle state is swept by a daemon thread after SHELL_SESSION_TTL_SECONDS.


def _shell_state_file(session_id: str) -> Path:
    return SHELL_STATE_DIR / f"{session_id}.json"


def _delete_shell_state(session_id: str) -> None:
    try:
        os.remove(_shell_state_file(session_id))
    except OSError:
        pass


def _write_shell_state(session_id: str, state: dict) -> None:
    SHELL_STATE_DIR.mkdir(parents=True, exist_ok=True)
    try:
        os.chmod(SHELL_STATE_DIR, 0o700)
    except OSError:
        pass
    path = _shell_state_file(session_id)
    shell_session.save_state_atomic(str(path), state)
    try:
        os.chmod(path, 0o600)
    except OSError:
        pass


_shell_reaper_started = False
_shell_reaper_lock = threading.Lock()


def _shell_reaper_loop() -> None:
    """Sweep expired session state + stray /tmp capture files. Daemon thread.

    The reaper only touches root-owned `.shell_sessions` and `/tmp` (never a
    session workspace), and on Linux credentials are per-thread, so it does not
    interfere with the main thread's `as_session_uid` bracketing for file ops.
    """
    while True:
        try:
            now = time.time()
            if SHELL_STATE_DIR.is_dir():
                entries: list[tuple[float, Path]] = []
                for p in SHELL_STATE_DIR.glob("*.json"):
                    try:
                        st = p.stat()
                    except OSError:
                        continue
                    if shell_session.is_expired(str(p), SHELL_SESSION_TTL_SECONDS, now=now):
                        try:
                            p.unlink()
                        except OSError:
                            pass
                    else:
                        entries.append((st.st_mtime, p))
                if SHELL_SESSION_MAX > 0 and len(entries) > SHELL_SESSION_MAX:
                    entries.sort(key=lambda t: t[0])
                    for _, p in entries[: len(entries) - SHELL_SESSION_MAX]:
                        try:
                            p.unlink()
                        except OSError:
                            pass
            # Outstanding cwd/env capture files (server should have removed
            # them; clean up after a crash).
            try:
                for p in Path("/tmp").glob(".sb_shell_*"):
                    try:
                        if now - p.stat().st_mtime > 3600:
                            p.unlink()
                    except OSError:
                        pass
            except OSError:
                pass
        except Exception:
            pass
        time.sleep(60)


def _ensure_shell_reaper() -> None:
    global _shell_reaper_started
    if _shell_reaper_started:
        return
    with _shell_reaper_lock:
        if _shell_reaper_started:
            return
        t = threading.Thread(
            target=_shell_reaper_loop, daemon=True, name="shell-session-reaper"
        )
        t.start()
        _shell_reaper_started = True


@app.route("/shell/session", methods=["POST"])
def shell_session_exec() -> Response:
    """Run a command in a persistent per-session shell (cwd + exported env persist)."""
    _ensure_shell_reaper()

    data = request.get_json(force=True) or {}
    session_id = data.get("session_id", "default")
    command = data.get("command", "")
    if not isinstance(command, str):
        command = str(command)
    do_close = bool(data.get("close", False))
    do_reset = bool(data.get("reset", False))
    timeout = int(data.get("timeout", DEFAULT_TIMEOUT))

    if do_close:
        _delete_shell_state(session_id)
        return make_success({"closed": True, "session_id": session_id})

    if do_reset:
        _delete_shell_state(session_id)

    if not command:
        if do_reset:
            return make_success({
                "reset": True,
                "session_id": session_id,
                "cwd": ".",
                "env_keys": 0,
            })
        return make_error("Missing 'command' field", 400)

    if is_shell_blacklisted(command):
        return make_error("Command blocked by security policy", 403)
    if shell_command_has_blocked_egress(command):
        return make_error(
            "Command targets a private/LAN address or uses an egress-bypass "
            "flag (sandbox egress policy). Use web_fetch/web_download for "
            "fetching external URLs.",
            403,
        )

    session_workspace = ensure_session_dirs(session_id)

    state = shell_session.load_state(
        str(_shell_state_file(session_id)), SHELL_SESSION_TTL_SECONDS
    ) or {}
    persisted_env = state.get("env") if isinstance(state.get("env"), dict) else {}
    persisted_cwd = state.get("cwd") if isinstance(state.get("cwd"), str) else "."
    started_at = state.get("started_at") if isinstance(state.get("started_at"), (int, float)) else time.time()

    # Resolve the persisted cwd inside the workspace; fall back to the root.
    try:
        if persisted_cwd in ("", ".", "/"):
            cwd_path = session_workspace
        else:
            cwd_path = resolve_workspace_path(session_id, persisted_cwd)
    except ValueError:
        cwd_path = session_workspace
    if not cwd_path.exists() or not cwd_path.is_dir():
        cwd_path = session_workspace

    base_env = _alloc_run_env(session_id, base=os.environ.copy())
    base_env["WORKSPACE_DIR"] = str(session_workspace)
    base_env["PATH"] = RESTRICTED_PATH + os.pathsep + base_env.get("PATH", "")

    run_env = dict(base_env)
    for k, v in persisted_env.items():
        if not isinstance(k, str) or not isinstance(v, str):
            continue
        # Scrub isolation-owned keys from persisted state, then re-pin below so
        # stale HOME/TMPDIR/dotnet/NuGet/XDG values can never win.
        if k in ISOLATION_ENV_KEYS:
            continue
        run_env[k] = v
    apply_session_env(run_env, session_id, repair=False)

    # Capture files live in /tmp (mode 1777): the dropped alloc uid can create
    # them, and root can read them back. Unpredictable names avoid collisions.
    token = uuid.uuid4().hex[:12]
    cwd_file = f"/tmp/.sb_shell_cwd_{session_id}_{token}"
    env_file = f"/tmp/.sb_shell_env_{session_id}_{token}"
    wrapped = (
        command
        + "\n__sb_rc=$?\n"
        + f"pwd > {shlex.quote(cwd_file)} 2>/dev/null\n"
        + f"env -0 > {shlex.quote(env_file)} 2>/dev/null\n"
        + "exit $__sb_rc\n"
    )

    logger.info(f"[shell/session] session={session_id} cmd={command[:80]}")
    start = time.time()
    try:
        jr = _run_as_alloc(
            session_id,
            ["/bin/sh", "-c", wrapped],
            run_env,
            str(cwd_path),
            min(timeout, MAX_EXECUTION_TIME),
            kill_group_on_exit=True,
        )
    except Exception as e:
        logger.exception("[shell/session] exec failed")
        for f in (cwd_file, env_file):
            try:
                os.remove(f)
            except OSError:
                pass
        return make_error(f"Shell session error: {e}", 500)

    duration_ms = int((time.time() - start) * 1000)

    new_cwd = persisted_cwd
    new_env = persisted_env
    if not jr.get("timed_out"):
        raw_cwd = ""
        env_blob = b""
        try:
            with open(cwd_file, "r", encoding="utf-8", errors="replace") as f:
                raw_cwd = f.read()
        except OSError:
            pass
        try:
            with open(env_file, "rb") as f:
                env_blob = f.read()
        except OSError:
            pass
        if raw_cwd:
            new_cwd = shell_session.normalize_cwd(raw_cwd, str(session_workspace))
        if env_blob:
            captured = shell_session.parse_env_nul(env_blob)
            new_env = shell_session.compute_env_delta(base_env, captured)

    # Always remove the capture files (even on timeout).
    for f in (cwd_file, env_file):
        try:
            os.remove(f)
        except OSError:
            pass

    # Persist the (possibly unchanged) state so the idle TTL tracks last use.
    try:
        _write_shell_state(
            session_id,
            {
                "session_id": session_id,
                "cwd": new_cwd,
                "env": new_env,
                "started_at": started_at,
                "updated_at": time.time(),
            },
        )
    except OSError:
        pass

    return jsonify({
        "stdout": jr["stdout"],
        "stderr": jr["stderr"],
        "exit_code": jr["exit_code"],
        "error": jr.get("error"),
        "duration_ms": duration_ms,
        "cwd": "/" if new_cwd in ("", ".") else new_cwd,
        "env_keys": len(new_env) if isinstance(new_env, dict) else 0,
        "session_started_at": datetime.fromtimestamp(started_at).isoformat(),
        "persisted": not jr.get("timed_out", False),
    })


# ═══════════════════════════════════════════════════════════════════════════════
# File Operations
# ═══════════════════════════════════════════════════════════════════════════════

SKILLS_ROOT = Path(os.environ.get("SANDBOX_SKILLS_ROOT", "/app/skills"))

# Fonts bundled with the PPTD runtime. `check` measures with these files, but
# `convert`/`screenshot` render through LibreOffice, which only sees fontconfig;
# `_ensure_renderer_fonts` links them into the session's user font dir.
PPTX_RUNTIME_FONTS = SKILLS_ROOT / "pptx" / "scripts" / "runtime" / "fonts"


@app.route("/file/read", methods=["POST"])
def file_read() -> Response:
    data = request.get_json(force=True) or {}
    file_path = data.get("path", "")
    encoding = data.get("encoding", "utf8")
    session_id = data.get("session_id", "default")

    if not file_path:
        return make_error("Missing 'path' field", 400)

    # Allow reading skill files from /app/skills/ (mounted read-only)
    if file_path.startswith("/app/skills/") or file_path.startswith("skills/"):
        skill_rel = file_path.removeprefix("/app/skills/").removeprefix("skills/")
        target = (SKILLS_ROOT / skill_rel).resolve()
        if not str(target).startswith(str(SKILLS_ROOT.resolve())):
            return make_error("Path traversal detected", 400)
        if not target.exists():
            return make_error("File not found", 404)
        if target.is_dir():
            return make_error("Path is a directory", 400)
        try:
            if encoding == "base64":
                content = base64.b64encode(target.read_bytes()).decode("ascii")
            else:
                content = target.read_text(encoding="utf-8", errors="replace")
            return make_success({
                "content": content,
                "encoding": encoding,
                "size": target.stat().st_size,
                "modified_at": datetime.fromtimestamp(target.stat().st_mtime).isoformat(),
            })
        except Exception as e:
            return make_error(f"Read failed: {e}", 500)

    ensure_session_dirs(session_id)
    _fix_alloc_ownership(session_id, file_path)
    try:
        with as_session_uid(session_id):
            target = resolve_workspace_path(session_id, file_path)
            if not target.exists():
                return make_error("File not found", 404)
            if target.is_dir():
                return make_error("Path is a directory", 400)

            if encoding == "base64":
                content = base64.b64encode(target.read_bytes()).decode("ascii")
            else:
                content = target.read_text(encoding="utf-8", errors="replace")

            return make_success({
                "content": content,
                "encoding": encoding,
                "size": target.stat().st_size,
                "modified_at": datetime.fromtimestamp(target.stat().st_mtime).isoformat(),
            })
    except ValueError:
        return make_error("Invalid path", 400)
    except Exception as e:
        return make_error(f"Read failed: {e}", 500)


@app.route("/file/write", methods=["POST"])
def file_write() -> Response:
    data = request.get_json(force=True) or {}
    file_path = data.get("path", "")
    content = data.get("content", "")
    encoding = data.get("encoding", "utf8")
    session_id = data.get("session_id", "default")

    if not file_path:
        return make_error("Missing 'path' field", 400)

    ensure_session_dirs(session_id)
    _fix_alloc_ownership(session_id, file_path)
    try:
        with as_session_uid(session_id):
            target = resolve_workspace_path(session_id, file_path)
            target.parent.mkdir(parents=True, exist_ok=True)
            if encoding == "base64":
                target.write_bytes(base64.b64decode(content))
            else:
                target.write_text(content, encoding="utf-8")

            return make_success({
                "path": str(target),
                "size": target.stat().st_size,
            })
    except ValueError:
        return make_error("Invalid path", 400)
    except Exception as e:
        return make_error(f"Write failed: {e}", 500)


# ── Streaming file transfer + recursive manifest ─────────────────────────────
# Large handoff/staging transfers cannot ride the base64 JSON /file/write and
# /file/read routes (memory + body-size blowup). These routes stream raw bytes
# with a hard byte cap, atomic replace (temp file in the target directory),
# optional SHA-256 verification, single-range resumable downloads, and a
# recursive manifest (relative path, size, MIME, SHA-256) for the cloud bridge.
# Every path goes through resolve_workspace_path (symlink-safe containment).

SANDBOX_MAX_STREAM_BYTES = int(
    os.environ.get("SANDBOX_MAX_STREAM_BYTES", str(1024 * 1024 * 1024))
)
SANDBOX_MANIFEST_MAX_FILES = int(os.environ.get("SANDBOX_MANIFEST_MAX_FILES", "5000"))
_STREAM_CHUNK_BYTES = 256 * 1024
_WORKSPACE_INTERNAL_NAMES = frozenset({
    ".home",
    ".tmp",
    ".iso_migrated",
    ".session_state.pkl",
    ".session_globals.json",
    ".session_state",
    ".session_images",
    ".docx-work",
    ".kimi_pptd_runtime",
})
_BASE64_WHITESPACE = b" \t\r\n\v\f"


class _StreamTooLarge(Exception):
    pass


class _StreamHashMismatch(Exception):
    pass


class _StreamBadRequest(Exception):
    pass


def _iter_decoded_upload_chunks(
    chunks: Iterator[bytes], encoding: str, max_bytes: int
) -> Iterator[bytes]:
    """Decode an upload body chunk stream without buffering the whole payload.

    Raw chunks pass through with a hard byte cap. Base64 accepts standard
    whitespace between groups and enforces that padding only appears at the
    very end: validating each chunk independently would otherwise let padding
    followed by more data through when a chunk boundary splits them.
    """
    written = 0
    if encoding != "base64":
        for chunk in chunks:
            if not chunk:
                continue
            written += len(chunk)
            if written > max_bytes:
                raise _StreamTooLarge()
            yield chunk
        return

    pending = bytearray()
    finished = False
    for chunk in chunks:
        if not chunk:
            continue
        cleaned = chunk.translate(None, _BASE64_WHITESPACE)
        if not cleaned:
            continue
        if finished:
            raise _StreamBadRequest("Invalid base64 payload: data after padding")
        pending.extend(cleaned)
        # Cap the encoded payload before decoding (4/3 overhead).
        if len(pending) + written * 4 // 3 > (max_bytes * 4) // 3 + 8:
            raise _StreamTooLarge()
        usable = len(pending) - (len(pending) % 4)
        if usable == 0:
            continue
        block = bytes(pending[:usable])
        try:
            data = base64.b64decode(block, validate=True)
        except Exception as exc:  # noqa: BLE001
            raise _StreamBadRequest(f"Invalid base64 payload: {exc}") from exc
        del pending[:usable]
        if b"=" in block:
            finished = True
            if pending:
                raise _StreamBadRequest("Invalid base64 payload: data after padding")
        written += len(data)
        if written > max_bytes:
            raise _StreamTooLarge()
        yield data
    if finished:
        return
    if pending:
        raise _StreamBadRequest("Invalid base64 payload: truncated group")


def _stream_session_id() -> Optional[str]:
    """Validate the session_id supplied via query string on streaming routes."""
    sid = request.args.get("session_id", "default")
    if sid == "default":
        return sid
    if not isinstance(sid, str) or not _VALID_SESSION_ID_RE.match(sid):
        return None
    return sid


def _stream_path_arg() -> str:
    path = request.args.get("path", "")
    if not path or "\x00" in path:
        raise _StreamBadRequest("Missing or invalid 'path' query parameter")
    return path


@app.route("/file/stream", methods=["POST"])
def file_stream_upload() -> Response:
    """Raw streaming upload with atomic replace + optional sha256 verification.

    Query params: session_id, path, encoding=raw|base64, sha256 (optional, or
    the X-Sandbox-Sha256 header). Body is the raw file bytes (or base64 text).
    A per-file cap prevents unbounded disk writes. The target path must stay
    inside the session workspace (resolve_workspace_path).
    """
    session_id = _stream_session_id()
    if session_id is None:
        return make_error("Invalid session_id; must match ^[A-Za-z0-9_-]{8,128}$", 400)
    try:
        file_path = _stream_path_arg()
    except _StreamBadRequest as exc:
        return make_error(str(exc), 400)

    encoding = request.args.get("encoding", "raw")
    if encoding not in ("raw", "base64"):
        return make_error("Unsupported encoding; use raw or base64", 400)

    expected_sha = (
        request.headers.get("X-Sandbox-Sha256") or request.args.get("sha256") or ""
    ).strip().lower()
    if expected_sha and not re.fullmatch(r"[0-9a-f]{64}", expected_sha):
        return make_error("Invalid sha256; expected 64 lowercase hex characters", 400)

    ensure_session_dirs(session_id)
    _fix_alloc_ownership(session_id, file_path)

    hasher = hashlib.sha256()
    written = 0
    tmp_path: Optional[Path] = None
    try:
        with as_session_uid(session_id):
            target = resolve_workspace_path(session_id, file_path)
            if target.exists() and target.is_dir():
                return make_error("Path is a directory", 400)
            target.parent.mkdir(parents=True, exist_ok=True)
            tmp_path = target.parent / f".upload-{uuid.uuid4().hex}.tmp"

            with open(tmp_path, "wb") as handle:
                for data in _iter_decoded_upload_chunks(
                    request.stream, encoding, SANDBOX_MAX_STREAM_BYTES
                ):
                    written += len(data)
                    hasher.update(data)
                    handle.write(data)
                handle.flush()
                os.fsync(handle.fileno())

            digest = hasher.hexdigest()
            if expected_sha and digest != expected_sha:
                raise _StreamHashMismatch()
            os.replace(tmp_path, target)
            os.chmod(target, 0o600)
            tmp_path = None
            return make_success({
                "path": str(target),
                "size": written,
                "sha256": digest,
            })
    except _StreamTooLarge:
        return make_error(
            f"Upload exceeds the {SANDBOX_MAX_STREAM_BYTES}-byte streaming file cap", 413
        )
    except _StreamHashMismatch:
        return make_error("SHA-256 mismatch: uploaded bytes differ from the expected digest", 422)
    except _StreamBadRequest as exc:
        return make_error(str(exc), 400)
    except PermissionError:
        return make_error("Permission denied", 403)
    except (IsADirectoryError, NotADirectoryError):
        return make_error("Invalid path", 400)
    except ValueError:
        return make_error("Invalid path", 400)
    except Exception:  # noqa: BLE001
        logger.exception("[stream] unexpected upload failure")
        return make_error("Stream upload failed", 500)
    finally:
        if tmp_path is not None:
            try:
                with as_session_uid(session_id):
                    if tmp_path.exists():
                        tmp_path.unlink()
            except Exception:  # noqa: BLE001
                pass


@app.route("/file/download", methods=["GET"])
def file_download() -> Response:
    """Raw streaming download with optional single-range resume support.

    Query params: session_id, path. Returns application/octet-stream with
    Content-Length/Accept-Ranges; a valid `Range: bytes=start-end` request
    answers 206 with Content-Range (invalid ranges => 416).
    """
    session_id = _stream_session_id()
    if session_id is None:
        return make_error("Invalid session_id; must match ^[A-Za-z0-9_-]{8,128}$", 400)
    try:
        file_path = _stream_path_arg()
    except _StreamBadRequest as exc:
        return make_error(str(exc), 400)

    ensure_session_dirs(session_id)
    _fix_alloc_ownership(session_id, file_path)

    handle = None
    try:
        with as_session_uid(session_id):
            target = resolve_workspace_path(session_id, file_path)
            open_flags = (
                os.O_RDONLY
                | getattr(os, "O_NOFOLLOW", 0)
                | getattr(os, "O_NONBLOCK", 0)
            )
            try:
                fd = os.open(target, open_flags)
            except FileNotFoundError:
                return make_error("File not found", 404)
            except PermissionError:
                return make_error("Permission denied", 403)
            except OSError as exc:
                if exc.errno in (errno.ELOOP, errno.EISDIR, errno.ENOTDIR):
                    return make_error("Invalid path", 400)
                raise
            try:
                file_stat = os.fstat(fd)
                if not stat.S_ISREG(file_stat.st_mode):
                    os.close(fd)
                    return make_error("Path is not a file", 400)
                handle = os.fdopen(fd, "rb")
            except Exception:
                try:
                    os.close(fd)
                except OSError:
                    pass
                raise
            size = file_stat.st_size
    except PermissionError:
        return make_error("Permission denied", 403)
    except (NotADirectoryError, IsADirectoryError):
        return make_error("Invalid path", 400)
    except ValueError:
        return make_error("Invalid path", 400)
    except Exception:  # noqa: BLE001
        logger.exception("[download] unexpected failure")
        return make_error("Download failed", 500)

    def _range_error(message: str) -> tuple[Response, int]:
        handle.close()
        response, status_code = make_error(message, 416)
        response.headers["Content-Range"] = f"bytes */{size}"
        return response, status_code

    start = 0
    end = size - 1
    status = 200
    range_header = request.headers.get("Range", "").strip()
    if range_header:
        match = re.fullmatch(r"(?i:bytes)=([0-9]*)-([0-9]*)", range_header)
        if not match or (not match.group(1) and not match.group(2)):
            return _range_error("Unsupported Range header")
        try:
            if match.group(1) == "":
                # suffix range: last N bytes
                suffix = int(match.group(2))
                if suffix <= 0:
                    return _range_error("Invalid Range header")
                start = max(0, size - suffix)
                end = size - 1
            else:
                start = int(match.group(1))
                end = int(match.group(2)) if match.group(2) else size - 1
        except ValueError:
            return _range_error("Invalid Range header")
        if start > end or start >= size:
            return _range_error("Requested range not satisfiable")
        end = min(end, size - 1)
        status = 206

    length = max(0, end - start + 1)

    def generate():
        try:
            handle.seek(start)
            remaining = length
            while remaining > 0:
                chunk = handle.read(min(_STREAM_CHUNK_BYTES, remaining))
                if not chunk:
                    break
                remaining -= len(chunk)
                yield chunk
        finally:
            try:
                handle.close()
            except Exception:  # noqa: BLE001
                pass

    headers = {
        "Content-Type": "application/octet-stream",
        "Content-Length": str(length),
        "Accept-Ranges": "bytes",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "X-Sandbox-File-Size": str(size),
    }
    if status == 206:
        headers["Content-Range"] = f"bytes {start}-{end}/{size}"
    return Response(generate(), status=status, headers=headers)


@app.route("/file/manifest", methods=["POST"])
def file_manifest() -> Response:
    """Recursive workspace manifest: relative path, size, MIME and SHA-256.

    Skips symlinks (prevents symlink escapes during handoff/staging), skips the
    internal streaming temp files, and caps the number of entries.
    """
    try:
        data = request.get_json(force=True)
    except BadRequest:
        return make_error("Invalid JSON body", 400)
    if data is None:
        data = {}
    if not isinstance(data, dict):
        return make_error("Request body must be a JSON object", 400)
    session_id = data.get("session_id", "default")
    if session_id != "default" and (
        not isinstance(session_id, str) or not _VALID_SESSION_ID_RE.match(session_id)
    ):
        return make_error("Invalid session_id; must match ^[A-Za-z0-9_-]{8,128}$", 400)
    sub_path = data.get("path", "/")
    if sub_path is None or sub_path == "":
        sub_path = "/"
    if not isinstance(sub_path, str) or "\x00" in sub_path:
        return make_error("Invalid 'path' field", 400)
    try:
        max_files = int(data.get("max_files", SANDBOX_MANIFEST_MAX_FILES))
    except (TypeError, ValueError):
        return make_error("Invalid 'max_files' field", 400)
    max_files = max(1, min(max_files, 10000))

    ensure_session_dirs(session_id)
    _fix_alloc_ownership(session_id, sub_path)
    try:
        with as_session_uid(session_id):
            root = resolve_workspace_path(session_id, sub_path)
            if not root.exists():
                return make_error("Directory not found", 404)
            if not root.is_dir():
                return make_error("Path is not a directory", 400)

            workspace = resolve_workspace_path(session_id, "")
            files: list[dict[str, Any]] = []
            total_bytes = 0
            truncated = False
            walk_errors: list[OSError] = []

            def on_walk_error(error: OSError) -> None:
                if not isinstance(error, FileNotFoundError):
                    walk_errors.append(error)

            for current, dir_names, file_names in os.walk(
                root, followlinks=False, onerror=on_walk_error
            ):
                dir_names.sort()
                file_names.sort()
                current_path = Path(current)
                at_workspace_root = current_path == workspace
                # Never descend into symlinked directories or (at the session
                # root) sandbox-internal dirs like .home/.tmp: caches there can
                # be huge and would otherwise exhaust max_files before real
                # workspace files are listed.
                dir_names[:] = [
                    d
                    for d in dir_names
                    if not (current_path / d).is_symlink()
                    and not (at_workspace_root and d in _WORKSPACE_INTERNAL_NAMES)
                ]
                for name in file_names:
                    if len(files) >= max_files:
                        truncated = True
                        break
                    if at_workspace_root and name in _WORKSPACE_INTERNAL_NAMES:
                        continue
                    if name.startswith(".upload-") and name.endswith(".tmp"):
                        continue
                    entry = current_path / name
                    if entry.is_symlink():
                        continue
                    try:
                        resolved = entry.resolve()
                        resolved.relative_to(workspace)
                    except (OSError, ValueError):
                        continue
                    try:
                        fd = os.open(
                            entry,
                            os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0),
                        )
                    except FileNotFoundError:
                        # Deleted concurrently; skip the stale directory entry.
                        continue
                    except PermissionError:
                        raise
                    except OSError:
                        continue
                    try:
                        stat_before = os.fstat(fd)
                        if not stat.S_ISREG(stat_before.st_mode):
                            continue
                        hasher = hashlib.sha256()
                        size_read = 0
                        with os.fdopen(fd, "rb") as entry_handle:
                            fd = -1
                            while True:
                                chunk = entry_handle.read(_STREAM_CHUNK_BYTES)
                                if not chunk:
                                    break
                                size_read += len(chunk)
                                hasher.update(chunk)
                            stat_after = os.fstat(entry_handle.fileno())
                        if (
                            stat_after.st_size != stat_before.st_size
                            or stat_after.st_mtime_ns != stat_before.st_mtime_ns
                            or size_read != stat_after.st_size
                        ):
                            # File changed while hashing; skip the unstable entry.
                            continue
                    except OSError:
                        # Disappeared/changed type mid-read; skip it.
                        continue
                    finally:
                        if fd >= 0:
                            try:
                                os.close(fd)
                            except OSError:
                                pass
                    rel = entry.relative_to(workspace).as_posix()
                    mime_type, _ = mimetypes.guess_type(str(entry))
                    files.append({
                        "path": rel,
                        "size": stat_after.st_size,
                        "mime_type": mime_type,
                        "sha256": hasher.hexdigest(),
                        "modified_at": datetime.fromtimestamp(stat_after.st_mtime).isoformat(),
                    })
                    total_bytes += stat_after.st_size
                if truncated:
                    break

            if walk_errors:
                raise walk_errors[0]
            files.sort(key=lambda item: item["path"])
            return make_success({
                "files": files,
                "total_bytes": total_bytes,
                "truncated": truncated,
            })
    except PermissionError:
        return make_error("Permission denied", 403)
    except (NotADirectoryError, IsADirectoryError):
        return make_error("Invalid path", 400)
    except ValueError:
        return make_error("Invalid path", 400)
    except Exception:  # noqa: BLE001
        logger.exception("[manifest] unexpected failure")
        return make_error("Manifest failed", 500)


@app.route("/file/list", methods=["POST"])
def file_list() -> Response:
    data = request.get_json(force=True) or {}
    dir_path = data.get("path", "/")
    session_id = data.get("session_id", "default")

    # Allow listing skill files from /app/skills/
    if dir_path.startswith("/app/skills/") or dir_path.startswith("skills/"):
        skill_rel = dir_path.removeprefix("/app/skills/").removeprefix("skills/")
        target = (SKILLS_ROOT / skill_rel).resolve() if skill_rel else SKILLS_ROOT.resolve()
        if not str(target).startswith(str(SKILLS_ROOT.resolve())):
            return make_error("Path traversal detected", 400)
        if not target.exists():
            return make_error("Directory not found", 404)
        if not target.is_dir():
            return make_error("Path is not a directory", 400)
        files = []
        try:
            for entry in target.iterdir():
                stat_info = entry.stat()
                mime_type, _ = mimetypes.guess_type(str(entry)) if entry.is_file() else (None, None)
                files.append({
                    "name": entry.name,
                    "path": str(entry),
                    "is_directory": entry.is_dir(),
                    "size": stat_info.st_size if entry.is_file() else 0,
                    "mime_type": mime_type,
                    "modified_at": datetime.fromtimestamp(stat_info.st_mtime).isoformat(),
                })
            files.sort(key=lambda x: (not x["is_directory"], x["name"].lower()))
            return make_success({"files": files})
        except Exception as e:
            return make_error(f"List failed: {e}", 500)

    ensure_session_dirs(session_id)
    _fix_alloc_ownership(session_id, dir_path)
    try:
        with as_session_uid(session_id):
            target = resolve_workspace_path(session_id, dir_path)
            if not target.exists():
                return make_error("Directory not found", 404)
            if not target.is_dir():
                return make_error("Path is not a directory", 400)

            files = []
            for entry in target.iterdir():
                stat_info = entry.stat()
                mime_type, _ = mimetypes.guess_type(str(entry)) if entry.is_file() else (None, None)
                files.append({
                    "name": entry.name,
                    "path": str(entry),
                    "is_directory": entry.is_dir(),
                    "size": stat_info.st_size if entry.is_file() else 0,
                    "mime_type": mime_type,
                    "modified_at": datetime.fromtimestamp(stat_info.st_mtime).isoformat(),
                })

            files.sort(key=lambda x: (not x["is_directory"], x["name"].lower()))
            return make_success({"files": files})
    except ValueError:
        return make_error("Invalid path", 400)
    except Exception as e:
        return make_error(f"List failed: {e}", 500)


@app.route("/file/delete", methods=["POST"])
def file_delete() -> Response:
    data = request.get_json(force=True) or {}
    file_path = data.get("path", "")
    session_id = data.get("session_id", "default")

    if not file_path:
        return make_error("Missing 'path' field", 400)

    ensure_session_dirs(session_id)
    _fix_alloc_ownership(session_id, file_path)
    try:
        with as_session_uid(session_id):
            target = resolve_workspace_path(session_id, file_path)
            if not target.exists():
                return make_error("File not found", 404)

            if target.is_dir():
                shutil.rmtree(target)
            else:
                target.unlink()
            return make_success({"deleted": str(target)})
    except ValueError:
        return make_error("Invalid path", 400)
    except Exception as e:
        return make_error(f"Delete failed: {e}", 500)


@app.route("/file/move", methods=["POST"])
def file_move() -> Response:
    data = request.get_json(force=True) or {}
    source = data.get("source", "")
    destination = data.get("destination", "")
    session_id = data.get("session_id", "default")

    if not source or not destination:
        return make_error("Missing 'source' or 'destination' field", 400)

    ensure_session_dirs(session_id)
    _fix_alloc_ownership(session_id, source)
    _fix_alloc_ownership(session_id, destination)
    try:
        with as_session_uid(session_id):
            src = resolve_workspace_path(session_id, source)
            dst = resolve_workspace_path(session_id, destination)
            if not src.exists():
                return make_error("Source not found", 404)

            dst.parent.mkdir(parents=True, exist_ok=True)
            src.rename(dst)
            return make_success({"source": str(src), "destination": str(dst)})
    except ValueError:
        return make_error("Invalid path", 400)
    except Exception as e:
        return make_error(f"Move failed: {e}", 500)


@app.route("/file/info", methods=["POST"])
def file_info() -> Response:
    data = request.get_json(force=True) or {}
    file_path = data.get("path", "")
    session_id = data.get("session_id", "default")

    if not file_path:
        return make_error("Missing 'path' field", 400)

    ensure_session_dirs(session_id)
    _fix_alloc_ownership(session_id, file_path)
    try:
        with as_session_uid(session_id):
            target = resolve_workspace_path(session_id, file_path)
            if not target.exists():
                return make_error("File not found", 404)

            stat_info = target.stat()
            mime_type, _ = mimetypes.guess_type(str(target)) if target.is_file() else (None, None)
            return make_success({
                "name": target.name,
                "path": str(target),
                "size": stat_info.st_size if target.is_file() else 0,
                "mime_type": mime_type,
                "modified_at": datetime.fromtimestamp(stat_info.st_mtime).isoformat(),
                "is_directory": target.is_dir(),
            })
    except ValueError:
        return make_error("Invalid path", 400)
    except Exception as e:
        return make_error(f"Info failed: {e}", 500)


@app.route("/file/edit", methods=["POST"])
def file_edit() -> Response:
    """Exact-string replacement in a workspace file (atomic for multi-edits).

    Body: ``{ session_id, path, old_string?, new_string?, replace_all?,
    expected_replacements?, edits? }``. ``edits`` (array of the same fields)
    applies several replacements all-or-nothing. Line endings are preserved.
    """
    data = request.get_json(force=True) or {}
    session_id = data.get("session_id", "default")
    file_path = data.get("path", "")

    if not file_path:
        return make_error("Missing 'path' field", 400)
    if file_path.startswith("/app/skills") or file_path.startswith("skills/"):
        return make_error(
            "Editing files under /app/skills is not allowed (read-only mount).", 403
        )

    try:
        edits = file_tools.build_edits_from_args(data)
    except file_tools.EditError as e:
        return make_error(str(e), e.status)

    ensure_session_dirs(session_id)
    _fix_alloc_ownership(session_id, file_path)
    try:
        with as_session_uid(session_id):
            target = resolve_workspace_path(session_id, file_path)
            if not target.exists():
                return make_error(f"File not found: {file_path}", 404)
            if target.is_dir():
                return make_error("Path is a directory", 400)

            with open(target, "rb") as fh:
                head = fh.read(8192)
            if file_tools.is_probably_binary(head):
                return make_error(
                    "Refusing to edit a binary file; use ipython for binary edits.", 400
                )

            # newline="" preserves CRLF exactly (no universal-newline rewrite).
            with open(target, "r", encoding="utf-8", errors="replace", newline="") as fh:
                content = fh.read()

            try:
                new_content, total = file_tools.apply_edits(content, edits)
            except file_tools.EditError as e:
                return make_error(str(e), e.status)

            if new_content == content:
                return make_success({
                    "path": file_path,
                    "size": target.stat().st_size,
                    "replacements": 0,
                    "unchanged": True,
                })

            with open(target, "w", encoding="utf-8", newline="") as fh:
                fh.write(new_content)

            return make_success({
                "path": file_path,
                "size": target.stat().st_size,
                "replacements": total,
            })
    except ValueError:
        return make_error("Invalid path", 400)
    except Exception as e:
        return make_error(f"Edit failed: {e}", 500)


# Directories that are never worth walking during a content search.
_SEARCH_SKIP_DIRS = {".git", ".svn", "node_modules", "__pycache__", ".venv", "venv"}
_MAX_SEARCH_FILES = 20000


@app.route("/file/search", methods=["POST"])
def file_search() -> Response:
    """Regex/literal content search under the workspace (or read-only skills).

    Body: ``{ session_id, pattern, path?, glob?, ignore_case?, fixed_string?,
    context?, max_results?, max_file_bytes? }``. Returns matching lines with
    file path, 1-based line/column, and optional context. Binary and oversized
    files are skipped.
    """
    data = request.get_json(force=True) or {}
    session_id = data.get("session_id", "default")
    sub_path = (data.get("path") or "/").strip() or "/"
    pattern = data.get("pattern")
    glob = data.get("glob") or ""
    ignore_case = bool(data.get("ignore_case", False))
    fixed_string = bool(data.get("fixed_string", False))
    try:
        context = int(data.get("context", 0) or 0)
    except (TypeError, ValueError):
        context = 0
    try:
        max_results = int(data.get("max_results", 50) or 50)
    except (TypeError, ValueError):
        max_results = 50
    try:
        max_file_bytes = int(data.get("max_file_bytes", 2_000_000) or 2_000_000)
    except (TypeError, ValueError):
        max_file_bytes = 2_000_000

    context = max(0, min(context, 5))
    max_results = max(1, min(max_results, 500))
    max_file_bytes = max(1024, min(max_file_bytes, 50 * 1024 * 1024))

    try:
        pat = file_tools.compile_search_pattern(
            pattern, ignore_case=ignore_case, fixed_string=fixed_string
        )
    except file_tools.PatternError as e:
        return make_error(f"Invalid pattern: {e}", 400)
    try:
        glob_re = file_tools.glob_to_regex(glob) if glob else None
    except file_tools.PatternError as e:
        return make_error(f"Invalid glob: {e}", 400)

    is_skills = sub_path.startswith("/app/skills") or sub_path.startswith("skills/")

    matches: list[dict[str, Any]] = []
    files_searched = 0
    files_skipped_binary = 0
    files_skipped_large = 0
    files_visited = 0
    truncated = False
    ctx = None
    ctx_entered = False

    try:
        if is_skills:
            rel = sub_path.removeprefix("/app/skills").removeprefix("skills").lstrip("/")
            skills_root = SKILLS_ROOT.resolve()
            root = (skills_root / rel).resolve() if rel else skills_root
            # Containment: must be the skills root itself or strictly inside it.
            if root != skills_root and not str(root).startswith(str(skills_root) + os.sep):
                return make_error("Path traversal detected", 400)
            display_base = str(skills_root)
            if not root.exists():
                return make_error("Path not found", 404)
            search_root = root if root.is_dir() else root.parent
            single_file = None if root.is_dir() else root
        else:
            ensure_session_dirs(session_id)
            _fix_alloc_ownership(session_id, sub_path)
            ctx = as_session_uid(session_id)
            ctx.__enter__()
            ctx_entered = True
            try:
                session_workspace = (WORKSPACE_ROOT / session_id).resolve()
                root = resolve_workspace_path(session_id, sub_path)
                if not root.exists():
                    return make_error("Path not found", 404)
                search_root = root if root.is_dir() else root.parent
                single_file = None if root.is_dir() else root
                display_base = str(session_workspace)
            except ValueError:
                return make_error("Invalid path", 400)

        def _scan_file(fp: str) -> None:
            nonlocal files_searched, files_skipped_binary, files_skipped_large, truncated
            if truncated:
                return
            try:
                if os.path.getsize(fp) > max_file_bytes:
                    files_skipped_large += 1
                    return
                with open(fp, "rb") as fh:
                    head = fh.read(8192)
                if file_tools.is_probably_binary(head):
                    files_skipped_binary += 1
                    return
                with open(fp, "r", encoding="utf-8", errors="replace") as fh:
                    text = fh.read()
            except OSError:
                return
            files_searched += 1
            for entry in file_tools.find_matches(text.splitlines(), pat, context=context):
                entry["path"] = file_tools.display_path(
                    fp, display_base, is_skills=is_skills
                )
                matches.append(entry)
                if len(matches) >= max_results:
                    truncated = True
                    return

        if single_file is not None:
            _scan_file(str(single_file))
        else:
            for dirpath, dirnames, filenames in os.walk(search_root, followlinks=False):
                dirnames[:] = sorted(
                    d
                    for d in dirnames
                    if d not in _SEARCH_SKIP_DIRS
                    and not os.path.islink(os.path.join(dirpath, d))
                )
                for name in sorted(filenames):
                    if truncated or files_visited >= _MAX_SEARCH_FILES:
                        truncated = truncated or files_visited >= _MAX_SEARCH_FILES
                        break
                    fp = os.path.join(dirpath, name)
                    if os.path.islink(fp):
                        continue
                    if glob_re is not None:
                        rel_path = os.path.relpath(fp, search_root)
                        if not file_tools.glob_matches(glob_re, rel_path):
                            continue
                    files_visited += 1
                    _scan_file(fp)
                if truncated:
                    break
    finally:
        if ctx is not None and ctx_entered:
            ctx.__exit__(None, None, None)

    return make_success({
        "matches": matches,
        "count": len(matches),
        "truncated": truncated,
        "files_searched": files_searched,
        "files_skipped_binary": files_skipped_binary,
        "files_skipped_large": files_skipped_large,
        "root": sub_path,
    })


# ═══════════════════════════════════════════════════════════════════════════════
# Web rendering (Playwright headless) — for JS-heavy SPAs whose static HTML
# is an empty shell. Used as a fallback by the agent's web_fetch tool.
# ═══════════════════════════════════════════════════════════════════════════════

_INTERNAL_SERVICE_HOSTS = {
    "app", "agent-sandbox", "sandbox", "gluetun", "deploy-webhook",
    "webhook", "ntfy", "conduit", "sandbox-watchdog", "watchdog",
    # searxng is deliberately NOT blocked: web_search reaches it via the
    # hardcoded SEARXNG_URL over the docker bridge. web_fetch/web_download/render
    # (which use _block_private_route / the Python guard) never need it.
}


def _block_private_route(url: str) -> bool:
    """Reject private/loopback/internal hosts before launching a browser at them."""
    from urllib.parse import urlparse
    host = (urlparse(url).hostname or "").lower().strip("[]")
    blocked = {"localhost", "metadata.google.internal", "metadata",
              "169.254.169.254", "metadata.aws.internal"}
    if host in blocked or host in _INTERNAL_SERVICE_HOSTS:
        return True
    if host.endswith(".internal") or host.endswith(".local") or host.endswith(".localhost"):
        return True
    import re as _re
    v4 = _re.match(r"^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$", host)
    if v4:
        a, b = int(v4.group(1)), int(v4.group(2))
        if a in (0, 10, 127) or (a == 169 and b == 254) or (a == 172 and 16 <= b <= 31) \
                or (a == 192 and b == 168) or (a == 100 and 64 <= b <= 127):
            return True
    if host in ("::1", "::") or host.startswith("fe80:") or host.startswith("fc") or host.startswith("fd"):
        return True
    return False


@app.route("/web/render", methods=["POST"])
def web_render() -> Response:
    """Render a URL with a headless Chromium and return the fully-built HTML.

    Optional:
      - cookies: list of {name, value, domain?, path?} for authenticated
        browsing of user-specified sites.
      - wait_for: a CSS selector to wait for before capturing (default: waits
        for networkidle, capped, then a short timeout).
      - timeout: total seconds (default 35).
    """
    data = request.get_json(force=True) or {}
    url = data.get("url", "")
    cookies = data.get("cookies", []) or []
    wait_for = data.get("wait_for", "")
    timeout = min(int(data.get("timeout", 35)), 90)

    if not url:
        return make_error("Missing 'url' field", 400)
    if not (url.startswith("http://") or url.startswith("https://")):
        return make_error("Only http(s) URLs can be rendered", 400)
    if _block_private_route(url):
        return make_error("Blocked private/internal host", 400)

    logger.info(f"[web/render] url={url[:80]} cookies={len(cookies)} wait_for={wait_for}")

    try:
        from playwright.sync_api import sync_playwright
    except ImportError:
        return make_error("Playwright is not installed in the sandbox", 500)

    try:
        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True, args=["--no-sandbox"])
            context = browser.new_context(
                user_agent="Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
                           "(KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36",
                viewport={"width": 1280, "height": 1800},
            )
            if cookies:
                norm_cookies = []
                for c in cookies:
                    if not isinstance(c, dict) or not c.get("name") or c.get("value") is None:
                        continue
                    norm_cookies.append({
                        "name": str(c["name"]),
                        "value": str(c["value"]),
                        "domain": c.get("domain") or None,
                        "path": c.get("path") or "/",
                        "httpOnly": bool(c.get("http_only", False)),
                        "secure": bool(c.get("secure", False)),
                    })
                if norm_cookies:
                    try:
                        context.add_cookies(norm_cookies)
                    except Exception as e:
                        logger.warning(f"[web/render] add_cookies failed: {e}")
            page = context.new_page()

            # SSRF guard for subresources: the top-level URL passed the lexical
            # check above, but page JavaScript can still fetch internal services
            # (app:3000, conduit:6167, metadata IPs) via <script>/<img>/fetch.
            # Intercept every request and abort any whose host
            # _block_private_route rejects — the same check used on the URL, so
            # the already-validated navigation itself is not aborted. (Lexical
            # only: a public hostname resolving to a private IP is not caught
            # here; the host/gluetun firewall is the real boundary.)
            def _intercept_private(route):
                try:
                    if _block_private_route(route.request.url):
                        route.abort()
                    else:
                        route.continue_()
                except Exception:
                    try:
                        route.abort()
                    except Exception:
                        pass

            context.route("**/*", _intercept_private)

            try:
                page.goto(url, wait_until="domcontentloaded", timeout=timeout * 1000)
            except Exception as e:
                browser.close()
                return make_error(f"Navigation failed: {e}", 502)

            # SSRF via redirect: the initial URL passed the lexical check, but a
            # redirect may point at a private/internal host. Re-validate the
            # FINAL url after navigation; if it's no longer public, abort.
            try:
                from urllib.parse import urlparse as _urlparse
                final_host = (_urlparse(page.url).hostname or "").lower().strip("[]")
            except Exception:
                final_host = ""
            if _block_private_route(page.url):
                browser.close()
                return make_error(
                    f"Blocked redirect to private/internal host: {final_host or page.url}", 400
                )

            try:
                if wait_for:
                    page.wait_for_selector(wait_for, timeout=timeout * 1000)
                else:
                    # Give SPAs time to hydrate / fetch data.
                    try:
                        page.wait_for_load_state("networkidle", timeout=min(timeout, 8) * 1000)
                    except Exception:
                        pass
            except Exception:
                pass

            html = page.content()
            final_url = page.url
            title = page.title()
            content_type = "text/html"
            browser.close()

        return make_success({
            "url": url,
            "final_url": final_url,
            "title": title,
            "content_type": content_type,
            "html": html[:2_000_000],
            "size": len(html),
        })
    except Exception as e:
        return make_error(f"Render failed: {e}", 500)


# ═══════════════════════════════════════════════════════════════════════════════
# Generic document read (convert any supported document to Markdown)
# ═══════════════════════════════════════════════════════════════════════════════

GENERIC_READ_DEFAULT_CHARS = 50_000
# Keep this below the app's MAX_FILE_TOOL_RESULT_CHARS (80k) so the first page
# reaches the model intact; the `offset`/`next_offset` pair pages through the
# rest. A larger explicit request is clamped server-side.
GENERIC_READ_MAX_CHARS = 60_000
# Bump whenever converter behavior changes so on-disk caches from an older
# sandbox image are not served after a deploy.
GENERIC_READ_CACHE_VERSION = "v5"

GENERIC_READ_ALIASES = {
    "auto": "auto",
    "docx": "docx",
    "doc": "doc",
    "word": "docx",
    "odt": "odt",
    "rtf": "rtf",
    "epub": "epub",
    "pdf": "pdf",
    "xlsx": "xlsx",
    "xlsm": "xlsx",
    "xlsb": "xlsb",
    "xls": "xls",
    "excel": "xlsx",
    "ods": "ods",
    "csv": "csv",
    "tsv": "tsv",
    "pptx": "pptx",
    "ppt": "ppt",
    "odp": "odp",
    "powerpoint": "pptx",
    "html": "html",
    "htm": "html",
    "xhtml": "html",
    "md": "markdown",
    "markdown": "markdown",
    "txt": "text",
    "text": "text",
    "log": "text",
    "ini": "text",
    "cfg": "text",
    "json": "json",
    "xml": "xml",
    "yaml": "yaml",
    "yml": "yaml",
    "toml": "toml",
    "ipynb": "ipynb",
    "notebook": "ipynb",
    "eml": "eml",
    "email": "eml",
}

GENERIC_READ_EXTENSIONS = {
    ".docx": "docx",
    ".doc": "doc",
    ".odt": "odt",
    ".rtf": "rtf",
    ".epub": "epub",
    ".pdf": "pdf",
    ".xlsx": "xlsx",
    ".xlsm": "xlsx",
    ".xlsb": "xlsb",
    ".xls": "xls",
    ".ods": "ods",
    ".csv": "csv",
    ".tsv": "tsv",
    ".pptx": "pptx",
    ".ppt": "ppt",
    ".odp": "odp",
    ".html": "html",
    ".htm": "html",
    ".xhtml": "html",
    ".md": "markdown",
    ".markdown": "markdown",
    ".txt": "text",
    ".log": "text",
    ".ini": "text",
    ".cfg": "text",
    ".json": "json",
    ".xml": "xml",
    ".yaml": "yaml",
    ".yml": "yaml",
    ".toml": "toml",
    ".ipynb": "ipynb",
    ".eml": "eml",
}

GENERIC_READ_TEXT_LIKE = {
    "html",
    "markdown",
    "text",
    "json",
    "xml",
    "yaml",
    "toml",
    "csv",
    "tsv",
    "ipynb",
    "eml",
}

GENERIC_READ_IMAGE_FORMATS = {"docx", "odt", "rtf", "epub", "html", "pptx", "ppt", "odp"}

GENERIC_READ_SUPPORTED_LABEL = (
    "docx/doc/odt/rtf/epub, pdf, xlsx/xlsm/xlsb/xls/ods/csv/tsv, "
    "pptx/ppt/odp, html/markdown/text/json/xml/yaml/toml/ipynb/eml"
)

# Legacy/ODF containers LibreOffice can normalize into a format the Python or
# pandoc converters understand.
GENERIC_READ_LEGACY_TARGETS = {
    "doc": "docx",
    "xls": "xlsx",
    "ppt": "pptx",
    "ods": "xlsx",
    "xlsb": "xlsx",
    "odp": "pptx",
}


def _md_cell(value: Any) -> str:
    text = "" if value is None else str(value)
    return (
        text.replace("\\", "\\\\")
        .replace("|", "\\|")
        .replace("\r", " ")
        .replace("\n", "<br>")
        .strip()
    )


def _rows_to_markdown_table(rows: list[list[str]]) -> str:
    """Render rows as a GFM pipe table. The first row is used as the header."""
    if not rows:
        return "_(empty)_"
    width = max((len(row) for row in rows), default=0)
    if width == 0:
        return "_(empty)_"
    padded = [list(row) + [""] * (width - len(row)) for row in rows]
    lines = [
        "| " + " | ".join(_md_cell(cell) for cell in padded[0]) + " |",
        "| " + " | ".join("---" for _ in range(width)) + " |",
    ]
    for row in padded[1:]:
        lines.append("| " + " | ".join(_md_cell(cell) for cell in row) + " |")
    return "\n".join(lines)


def _read_text_as_session(session_id: str, path: Path) -> str:
    with as_session_uid(session_id):
        raw = path.read_bytes()
    for encoding in ("utf-8-sig", "cp1252", "latin-1"):
        try:
            return raw.decode(encoding)
        except UnicodeDecodeError:
            continue
    return raw.decode("utf-8", errors="replace")


def _read_bytes_as_session(session_id: str, path: Path) -> bytes:
    with as_session_uid(session_id):
        return path.read_bytes()


def _read_head_as_session(session_id: str, path: Path, limit: int = 8192) -> bytes:
    with as_session_uid(session_id):
        with path.open("rb") as fh:
            return fh.read(limit)


def _write_text_as_session(session_id: str, path: Path, text: str) -> None:
    with as_session_uid(session_id):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")


def _sniff_document_format(target: Path) -> Optional[str]:
    """Strong content-based detection for binary/zip/markup containers."""
    try:
        with target.open("rb") as fh:
            head = fh.read(8192)
    except OSError:
        return None
    if not head:
        return None
    if head.startswith(b"%PDF"):
        return "pdf"
    zip_magic = head.startswith(b"PK\x03\x04") or head.startswith(b"PK\x05\x06")
    if zip_magic:
        try:
            with zipfile.ZipFile(target) as zf:
                names = set(zf.namelist())
                if "word/document.xml" in names:
                    return "docx"
                if "xl/workbook.xml" in names:
                    return "xlsx"
                if "ppt/presentation.xml" in names:
                    return "pptx"
                if "mimetype" in names:
                    mime = zf.read("mimetype").decode("ascii", "ignore").strip()
                    if "opendocument.text" in mime:
                        return "odt"
                    if "opendocument.spreadsheet" in mime:
                        return "ods"
                    if "opendocument.presentation" in mime:
                        return "odp"
        except Exception:
            pass
    if head.startswith(b"{\\rtf"):
        return "rtf"
    stripped = head.lstrip()
    lowered = stripped[:512].lower()
    if (
        lowered.startswith(b"<!doctype html")
        or lowered.startswith(b"<html")
        or b"<html" in lowered[:200]
    ):
        return "html"
    return None


def _resolve_document_format(
    session_id: str, target: Path, requested: str
) -> tuple[str, str]:
    """Resolve the conversion workflow from an explicit name or the file itself."""
    requested = (requested or "auto").strip().lower()
    if requested and requested != "auto":
        fmt = GENERIC_READ_ALIASES.get(requested)
        if not fmt:
            raise ValueError(
                f"Unknown format {requested!r}. Supported: auto, {GENERIC_READ_SUPPORTED_LABEL}"
            )
        return fmt, "explicit"

    ext_fmt = GENERIC_READ_EXTENSIONS.get(target.suffix.lower())
    # Text-ish formats are trustworthy from the extension alone (a CSV body can
    # start with arbitrary characters, so content sniffing must not override it).
    if ext_fmt in GENERIC_READ_TEXT_LIKE:
        return ext_fmt, "extension"

    sniffed = _sniff_document_format(target)
    if sniffed:
        return sniffed, "content"
    if ext_fmt:
        return ext_fmt, "extension"

    # Last resort: a UTF-8 text file with no useful extension.
    try:
        head = _read_head_as_session(session_id, target)
    except Exception:
        head = b""
    if head and b"\x00" not in head:
        try:
            head.decode("utf-8")
            return "text", "content"
        except UnicodeDecodeError:
            pass
    raise ValueError(
        f"Unsupported document format for {target.name!r}. Supported: "
        f"{GENERIC_READ_SUPPORTED_LABEL}"
    )


def _pandoc_to_file(
    session_id: str,
    source: Path,
    output: Path,
    media_dir: Optional[Path],
    workspace_root: Path,
) -> None:
    """Convert source to GFM Markdown with pandoc, written to ``output``."""
    cmd = [
        "pandoc",
        str(source),
        "-t",
        "gfm",
        "--wrap=none",
        "--resource-path",
        str(source.parent),
        "-o",
        str(output),
    ]
    if media_dir is not None:
        media_rel = os.path.relpath(media_dir, workspace_root)
        cmd.append(f"--extract-media={media_rel}")
    jr = _run_as_alloc(
        session_id,
        cmd,
        _alloc_run_env(session_id),
        str(workspace_root),
        120,
    )
    if jr.get("timed_out"):
        raise RuntimeError("pandoc conversion timed out")
    if jr.get("exit_code") != 0:
        detail = (jr.get("stderr") or jr.get("stdout") or "").strip()
        raise RuntimeError(f"pandoc conversion failed: {detail[:800] or 'unknown error'}")


def _new_libreoffice_profile(session_id: str) -> Path:
    """Create a private, throwaway LibreOffice user profile for one invocation.

    LibreOffice keeps exactly one user installation per ``HOME`` and locks it
    while it runs. Independent agent tool calls execute concurrently (the
    orchestrator runs a bounded worker pool), so two PPTX actions in the same
    turn — e.g. ``pptx_render`` then ``pptx_screenshot``, or several decks —
    start two ``soffice`` processes on the SAME default profile. The loser
    aborts with::

        LibreOffice 7.4 - Fatal Error: The application cannot be started.
        User installation could not be completed.

    A profile left half-created (or owned by another uid) on the shared
    workspace bind-mount breaks every later run the same way. A fresh profile
    per invocation, on the container-local ``/tmp`` tmpfs, makes profile
    creation race-free and independent of the workspace filesystem. It is
    alloc-owned so the dropped child can write to it; ``/tmp`` is wiped on
    container restart, so a hard-killed worker cannot leak one forever.
    """
    profile = Path("/tmp") / f"lo-profile-{uuid.uuid4().hex}"
    with as_session_uid(session_id):
        profile.mkdir(mode=0o700, parents=True, exist_ok=False)
    return profile


@contextmanager
def _libreoffice_profile(session_id: str) -> Iterator[Path]:
    """Yield a private LibreOffice profile dir and remove it afterwards."""
    profile = _new_libreoffice_profile(session_id)
    try:
        yield profile
    finally:
        shutil.rmtree(profile, ignore_errors=True)


def _libreoffice_convert(
    session_id: str, source: Path, target_ext: str, out_dir: Path
) -> Path:
    """Normalize a legacy/ODF document via headless LibreOffice."""
    with _libreoffice_profile(session_id) as profile:
        home_uri = "file://" + str(profile)
        cmd = [
            "libreoffice",
            "--headless",
            "--nologo",
            "-env:UserInstallation=" + home_uri,
            "--convert-to",
            target_ext,
            "--outdir",
            str(out_dir),
            str(source),
        ]
        jr = _run_as_alloc(
            session_id,
            cmd,
            _alloc_run_env(session_id),
            str(source.parent),
            120,
        )
    if jr.get("timed_out"):
        raise RuntimeError(f"LibreOffice conversion to .{target_ext} timed out")
    if jr.get("exit_code") != 0:
        detail = (jr.get("stderr") or jr.get("stdout") or "").strip()
        raise RuntimeError(
            f"LibreOffice conversion to .{target_ext} failed: "
            f"{detail[:800] or 'unknown error'}"
        )
    expected = out_dir / f"{source.stem}.{target_ext}"
    if expected.exists():
        return expected
    matches = sorted(out_dir.glob(f"*.{target_ext}"))
    if matches:
        return matches[0]
    raise RuntimeError(f"LibreOffice produced no .{target_ext} output")


def _parse_pages_spec(spec: str, total_pages: int) -> list[int]:
    if not spec.strip():
        return list(range(1, total_pages + 1))
    selected: list[int] = []
    for raw in spec.split(","):
        raw = raw.strip()
        if not raw:
            continue
        try:
            if "-" in raw:
                start_s, end_s = raw.split("-", 1)
                start = int(start_s)
                end = int(end_s) if end_s.strip() else total_pages
            else:
                start = end = int(raw)
        except ValueError as exc:
            raise ValueError(f"Invalid pages expression: {raw!r}") from exc
        if start < 1 or end < start:
            raise ValueError(f"Invalid page range: {raw!r}")
        for page in range(start, min(end, total_pages) + 1):
            if page not in selected:
                selected.append(page)
    if not selected:
        raise ValueError(f"No pages selected by {spec!r}")
    return selected


def _find_pdf_tables(page: Any, strategy: str = "lines") -> list[Any]:
    """Find tables, retrying with relaxed tolerances for slightly misaligned
    rect/line borders (common in Word/LaTeX PDF exports).

    ``strategy``:
    - ``lines`` (default): ruled borders (lines + rect edges), then relaxed
      tolerances.
    - ``text``: opt-in whitespace/column detection for borderless tables. It
      can fragment cells on irregularly spaced text, so it is never automatic.
    - ``none``: skip table extraction entirely (text-only read).
    """
    if strategy == "none":
        return []
    try:
        if strategy == "text":
            tables = (
                page.find_tables(
                    table_settings={
                        "vertical_strategy": "text",
                        "horizontal_strategy": "lines",
                        "text_settings": {"x_tolerance": 2, "y_tolerance": 2},
                        "min_words_vertical": 2,
                        "intersection_tolerance": 5,
                        "snap_tolerance": 5,
                        "join_tolerance": 5,
                    }
                )
                or []
            )
        else:
            tables = page.find_tables() or []
    except Exception:
        tables = []
    if tables:
        return tables
    try:
        return (
            page.find_tables(
                table_settings={
                    "vertical_strategy": "lines",
                    "horizontal_strategy": "lines",
                    "intersection_tolerance": 8,
                    "snap_tolerance": 8,
                    "join_tolerance": 8,
                }
            )
            or []
        )
    except Exception:
        return []


def _pdf_page_text_outside_tables(
    page: Any, table_bboxes: list[tuple[float, float, float, float]]
) -> str:
    """Extract page text while excluding characters already covered by tables.

    Used only for overlapping-table layouts, where interleaving by vertical
    position is not possible. Dropping chars whose center lies inside a table
    bbox keeps the prose and avoids duplicating table cell text.
    """
    if not table_bboxes:
        return (page.extract_text() or "").strip()

    def outside(obj: Any) -> bool:
        if obj.get("object_type") != "char":
            return True
        x = (obj.get("x0", 0.0) + obj.get("x1", 0.0)) / 2
        y = (obj.get("top", 0.0) + obj.get("bottom", 0.0)) / 2
        for x0, top, x1, bottom in table_bboxes:
            if x0 <= x <= x1 and top <= y <= bottom:
                return False
        return True

    try:
        return (page.filter(outside).extract_text() or "").strip()
    except Exception:
        return (page.extract_text() or "").strip()


def _pdf_table_markdown(table_obj: Any) -> str:
    try:
        table_rows = table_obj.extract() or []
    except Exception:
        table_rows = []
    if not table_rows:
        return ""
    rows = [
        [
            "" if cell is None else str(cell).replace("\r", " ").replace("\n", " ")
            for cell in row
        ]
        for row in table_rows
    ]
    if not any(any(cell.strip() for cell in row) for row in rows):
        return ""
    return _rows_to_markdown_table(rows)


def _pdf_page_markdown(page: Any, table_strategy: str) -> tuple[str, bool]:
    """Render one PDF page as Markdown with tables in reading order.

    Text is extracted from vertical bands between table bboxes, so a table that
    sits mid-page stays between the prose before and after it. If tables overlap
    vertically (side-by-side layout), interleaving is ambiguous; those pages
    fall back to text-then-tables and report ``overlap=True``.
    """
    found_tables = _find_pdf_tables(page, table_strategy)
    entries: list[tuple[float, float, float, float, Any]] = []
    for table_obj in found_tables:
        bbox = getattr(table_obj, "bbox", None)
        if not bbox:
            continue
        try:
            x0, top, x1, bottom = (float(value) for value in bbox)
        except Exception:
            continue
        entries.append((top, bottom, x0, x1, table_obj))

    if not entries:
        return (page.extract_text() or "").strip(), False

    entries.sort(key=lambda entry: (entry[0], entry[2]))
    max_bottom = float("-inf")
    overlap = False
    for top, bottom, _x0, _x1, _table_obj in entries:
        if top < max_bottom - 0.5:
            overlap = True
            break
        max_bottom = max(max_bottom, bottom)

    if overlap:
        table_bboxes = [
            (x0, top, x1, bottom)
            for top, bottom, x0, x1, _table_obj in entries
        ]
        text = _pdf_page_text_outside_tables(page, table_bboxes)
        chunks = [text] if text else []
        for _top, _bottom, _x0, _x1, table_obj in entries:
            table_md = _pdf_table_markdown(table_obj)
            if table_md:
                chunks.append(table_md)
        return "\n\n".join(chunks).strip(), True

    page_x0, page_top, page_x1, page_bottom = page.bbox
    cursor = page_top
    chunks: list[str] = []
    for top, bottom, _x0, _x1, table_obj in entries:
        if top > cursor + 0.5:
            try:
                band_text = (
                    page.crop((page_x0, cursor, page_x1, top)).extract_text() or ""
                ).strip()
            except Exception:
                band_text = ""
            if band_text:
                chunks.append(band_text)
        table_md = _pdf_table_markdown(table_obj)
        if table_md:
            chunks.append(table_md)
        cursor = max(cursor, bottom)
    if cursor < page_bottom - 0.5:
        try:
            tail_text = (
                page.crop((page_x0, cursor, page_x1, page_bottom)).extract_text() or ""
            ).strip()
        except Exception:
            tail_text = ""
        if tail_text:
            chunks.append(tail_text)
    return "\n\n".join(chunks).strip(), False


def _pdf_to_markdown(
    session_id: str,
    source: Path,
    pages_spec: str,
    table_strategy: str = "lines",
) -> tuple[str, dict[str, Any], list[str]]:
    warnings: list[str] = []
    total = 0
    selected: list[int] = []
    overlap_pages: list[int] = []
    markdown = ""
    try:
        import pdfplumber

        with as_session_uid(session_id):
            with pdfplumber.open(str(source)) as pdf:
                total = len(pdf.pages)
                selected = _parse_pages_spec(pages_spec, total)
                parts: list[str] = []
                empty_pages = 0
                for page_no in selected:
                    page = pdf.pages[page_no - 1]
                    parts.append(f"## Page {page_no}")
                    page_markdown, had_overlap = _pdf_page_markdown(
                        page, table_strategy
                    )
                    if page_markdown:
                        parts.append(page_markdown)
                    else:
                        empty_pages += 1
                    if had_overlap:
                        overlap_pages.append(page_no)
                markdown = "\n\n".join(parts).strip()
                if empty_pages:
                    warnings.append(
                        f"{empty_pages} selected page(s) had no extractable text "
                        "(likely scanned). Use ocr_file for OCR."
                    )
                if overlap_pages:
                    warnings.append(
                        "Overlapping tables on page(s) "
                        + ", ".join(str(page_no) for page_no in overlap_pages)
                        + " could not be interleaved in reading order; those tables "
                        "are appended after the respective page text."
                    )
    except Exception as exc:
        warnings.append(
            f"pdfplumber failed ({exc}); used pypdf text extraction instead"
        )

    # If pdfplumber yielded no real text (scanned PDF / parser failure), try
    # pypdf as a second opinion and keep whichever produced more content.
    if not markdown.replace("## Page", "").strip() or not markdown:
        try:
            from pypdf import PdfReader

            with as_session_uid(session_id):
                reader = PdfReader(str(source))
                total = len(reader.pages)
                selected = _parse_pages_spec(pages_spec, total)
                fallback_parts: list[str] = []
                for page_no in selected:
                    text = (reader.pages[page_no - 1].extract_text() or "").strip()
                    fallback_parts.append(
                        f"## Page {page_no}\n\n" + (text or "_(no extractable text)_")
                    )
                fallback = "\n\n".join(fallback_parts).strip()
            if len(fallback) > len(markdown):
                markdown = fallback
        except Exception as exc:
            if not markdown:
                raise RuntimeError(f"PDF parse failed: {exc}") from exc
            warnings.append(f"pypdf fallback failed ({exc})")

    if not markdown.replace("## Page", "").strip():
        warnings.append(
            "No extractable text found in the PDF. It is probably scanned — use "
            "ocr_file (or image_analyze) for OCR."
        )
    metadata: dict[str, Any] = {
        "page_count": total,
        "pages_included_count": len(selected),
    }
    if pages_spec:
        metadata["pages_requested"] = pages_spec
    return markdown or "_(no extractable text)_", metadata, warnings


def _xlsx_to_markdown(
    session_id: str, source: Path, sheets_filter: list[str]
) -> tuple[str, dict[str, Any], list[str]]:
    from openpyxl import load_workbook

    warnings: list[str] = []
    parts: list[str] = []
    used_sheets: list[str] = []
    formula_count = 0
    uncached_formula_count = 0
    all_sheets: list[str] = []
    with as_session_uid(session_id):
        workbook = load_workbook(filename=str(source), read_only=True, data_only=True)
        formula_workbook = None
        try:
            try:
                # A second read-only handle with data_only=False exposes the
                # formula text. openpyxl cannot return cached values and
                # formulas from one handle, so both are joined cell by cell.
                formula_workbook = load_workbook(
                    filename=str(source), read_only=True, data_only=False
                )
            except Exception as exc:
                warnings.append(
                    f"Could not read formulas ({exc}); only cached values are available."
                )
            all_sheets = list(workbook.sheetnames)
            formula_sheets = (
                set(formula_workbook.sheetnames) if formula_workbook else set()
            )
            wanted = [
                name
                for name in all_sheets
                if not sheets_filter or name in sheets_filter
            ]
            for name in sheets_filter:
                if name not in all_sheets:
                    warnings.append(f"Sheet not found: {name}")
            for name in wanted:
                sheet = workbook[name]
                formula_sheet = (
                    formula_workbook[name]
                    if formula_workbook is not None and name in formula_sheets
                    else None
                )
                formula_rows = (
                    formula_sheet.iter_rows(values_only=True)
                    if formula_sheet is not None
                    else None
                )
                rows: list[list[str]] = []
                for raw_row in sheet.iter_rows(values_only=True):
                    formula_row = next(formula_rows, None) if formula_rows is not None else None
                    width = max(
                        len(raw_row),
                        len(formula_row) if formula_row is not None else 0,
                    )
                    values: list[str] = []
                    for index in range(width):
                        cached = raw_row[index] if index < len(raw_row) else None
                        formula = (
                            formula_row[index]
                            if formula_row is not None and index < len(formula_row)
                            else None
                        )
                        is_formula = isinstance(formula, str) and (
                            formula.startswith("=") or formula.startswith("{=")
                        )
                        if is_formula:
                            formula_count += 1
                            if cached is None:
                                uncached_formula_count += 1
                                values.append(formula)
                                continue
                        values.append("" if cached is None else str(cached))
                    while values and values[-1] == "":
                        values.pop()
                    if any(value.strip() for value in values):
                        rows.append(values)
                parts.append(
                    f"## Sheet: {name}\n\n"
                    + (_rows_to_markdown_table(rows) if rows else "_(empty sheet)_")
                )
                used_sheets.append(name)
        finally:
            workbook.close()
            if formula_workbook is not None:
                formula_workbook.close()
    if uncached_formula_count:
        warnings.append(
            f"{uncached_formula_count} formula cell(s) had no cached value; their "
            "formulas are shown instead. Recalculate the workbook in Excel or "
            "LibreOffice to get computed values."
        )
    metadata = {
        "sheet_count": len(all_sheets),
        "sheets_included": used_sheets,
        "formula_count": formula_count,
        "uncached_formula_count": uncached_formula_count,
    }
    return "\n\n".join(parts).strip() or "_(empty workbook)_", metadata, warnings


def _csv_to_markdown(
    session_id: str, source: Path, delimiter: str
) -> tuple[str, dict[str, Any], list[str]]:
    text = _read_text_as_session(session_id, source)
    rows = list(csv.reader(io.StringIO(text), delimiter=delimiter))
    rows = [row for row in rows if any(cell.strip() for cell in row)]
    return (
        _rows_to_markdown_table(rows),
        {"row_count": len(rows)},
        [],
    )


def _pptx_to_markdown(
    session_id: str,
    source: Path,
    include_images: bool,
    media_dir: Optional[Path],
    media_rel: str,
) -> tuple[str, dict[str, Any], list[str]]:
    from pptx import Presentation
    from pptx.enum.shapes import MSO_SHAPE_TYPE

    warnings: list[str] = []
    parts: list[str] = []
    image_count = 0
    slide_count = 0

    with as_session_uid(session_id):
        presentation = Presentation(str(source))
        slide_count = len(presentation.slides)
        for slide_no, slide in enumerate(presentation.slides, start=1):
            title = ""
            try:
                if slide.shapes.title is not None and slide.shapes.title.has_text_frame:
                    title = slide.shapes.title.text.strip()
            except Exception:
                title = ""
            parts.append(f"## Slide {slide_no}" + (f" — {title}" if title else ""))

            def walk(shapes: Any) -> None:
                nonlocal image_count
                for shape in shapes:
                    shape_type = getattr(shape, "shape_type", None)
                    if shape_type == MSO_SHAPE_TYPE.GROUP:
                        walk(shape.shapes)
                        continue
                    if getattr(shape, "has_text_frame", False):
                        try:
                            is_title = slide.shapes.title is not None and shape == slide.shapes.title
                            text = shape.text_frame.text.strip()
                        except Exception:
                            is_title = False
                            text = ""
                        if text and not is_title:
                            parts.append(text)
                    if getattr(shape, "has_table", False):
                        try:
                            rows = [
                                [cell.text.replace("\n", " ") for cell in row.cells]
                                for row in shape.table.rows
                            ]
                            parts.append(_rows_to_markdown_table(rows))
                        except Exception:
                            pass
                    if include_images and hasattr(shape, "image"):
                        try:
                            image = shape.image
                            ext = (image.ext or "png").lower()
                            image_count += 1
                            if media_dir is not None:
                                media_dir.mkdir(parents=True, exist_ok=True)
                                filename = f"slide{slide_no}_img{image_count}.{ext}"
                                (media_dir / filename).write_bytes(image.blob)
                                parts.append(
                                    f"![Slide {slide_no} image]({media_rel}/{filename})"
                                )
                            else:
                                parts.append(f"_[Image on slide {slide_no}]_")
                        except Exception:
                            pass

            walk(slide.shapes)
            try:
                notes = slide.notes_slide.notes_text_frame.text.strip()
                if notes:
                    parts.append(
                        "> **Notes:** " + notes.replace("\r", " ").replace("\n", " ")
                    )
            except Exception:
                pass

    if include_images and image_count:
        warnings.append(f"Extracted {image_count} slide image(s) to {media_rel}.")
    metadata = {
        "slide_count": slide_count,
        "image_count": image_count,
    }
    return "\n\n".join(parts).strip() or "_(no slide content)_", metadata, warnings


def _eml_to_markdown(
    session_id: str, source: Path, work_dir: Path, workspace_root: Path
) -> tuple[str, dict[str, Any], list[str]]:
    from email import policy
    from email.parser import BytesParser

    raw = _read_bytes_as_session(session_id, source)
    message = BytesParser(policy=policy.default).parsebytes(raw)
    parts: list[str] = ["## Email"]
    for label, header in (
        ("From", "From"),
        ("To", "To"),
        ("Cc", "Cc"),
        ("Date", "Date"),
        ("Subject", "Subject"),
    ):
        value = message.get(header)
        if value:
            parts.append(f"- **{label}:** {value}")

    body = message.get_body(preferencelist=("plain",))
    if body is not None:
        try:
            parts.append(body.get_content().strip())
        except Exception:
            pass
    else:
        html_body = message.get_body(preferencelist=("html",))
        if html_body is not None:
            try:
                html_text = html_body.get_content()
                html_path = work_dir / "email_body.html"
                md_path = work_dir / "email_body.md"
                _write_text_as_session(session_id, html_path, html_text)
                _pandoc_to_file(session_id, html_path, md_path, None, workspace_root)
                parts.append(_read_text_as_session(session_id, md_path).strip())
            except Exception as exc:
                parts.append(f"_(HTML body could not be converted: {exc})_")

    attachments = [
        part.get_filename()
        for part in message.iter_attachments()
        if part.get_filename()
    ]
    if attachments:
        parts.append(
            "### Attachments\n" + "\n".join(f"- {name}" for name in attachments)
        )
    metadata = {"attachment_count": len(attachments)}
    return "\n\n".join(parts).strip() or "_(empty email)_", metadata, []


def _ipynb_to_markdown(
    session_id: str, source: Path
) -> tuple[str, dict[str, Any], list[str]]:
    notebook = json.loads(_read_text_as_session(session_id, source))
    parts: list[str] = []
    code_cells = 0
    for index, cell in enumerate(notebook.get("cells", []), start=1):
        cell_type = cell.get("cell_type", "")
        source_value = cell.get("source", [])
        if isinstance(source_value, list):
            source_text = "".join(str(item) for item in source_value)
        else:
            source_text = str(source_value)
        if cell_type == "markdown":
            if source_text.strip():
                parts.append(source_text.strip())
        elif cell_type == "code":
            code_cells += 1
            parts.append(f"```python\n{source_text.rstrip()}\n```")
            for output in cell.get("outputs", []) or []:
                output_text = ""
                if "text" in output:
                    text_value = output["text"]
                    output_text = (
                        "".join(str(item) for item in text_value)
                        if isinstance(text_value, list)
                        else str(text_value)
                    )
                elif "data" in output:
                    data = output["data"]
                    plain = data.get("text/plain")
                    if plain is not None:
                        output_text = (
                            "".join(str(item) for item in plain)
                            if isinstance(plain, list)
                            else str(plain)
                        )
                if output_text.strip():
                    parts.append(
                        f"**Output {index}:**\n```\n{output_text.strip()}\n```"
                    )
        elif cell_type == "raw" and source_text.strip():
            parts.append(source_text.strip())
    metadata = {
        "cell_count": len(notebook.get("cells", [])),
        "code_cell_count": code_cells,
    }
    return "\n\n".join(part for part in parts if part.strip()) or "_(empty notebook)_", metadata, []


def _prepare_internal_dir(
    session_id: str, path: Path, workspace_root: Path
) -> bool:
    """Create/heal an internal cache directory and verify it is writable.

    Stale cache dirs can be owned by a different sandbox uid or carry a
    restrictive mode from an older image. Runs as root to re-assert ownership,
    but refuses symlink escapes and verifies writes as the session uid.
    """
    try:
        if path.is_symlink():
            path.unlink()
        path.mkdir(parents=True, exist_ok=True)
        resolved = path.resolve()
        if not resolved.is_relative_to(workspace_root.resolve()):
            return False
        _chown_alloc(path, session_id)
        try:
            os.chmod(path, 0o700)
        except OSError:
            pass
        with as_session_uid(session_id):
            probe = path / f".probe_{uuid.uuid4().hex[:8]}"
            probe.write_text("", encoding="utf-8")
            probe.unlink()
        return True
    except Exception:
        return False


def _prepare_media_dir(
    session_id: str, media_dir: Path, workspace_root: Path
) -> bool:
    """Clear and recreate an image-extraction dir owned by the session uid."""
    try:
        if not _prepare_internal_dir(session_id, media_dir.parent, workspace_root):
            return False
        if media_dir.is_symlink():
            media_dir.unlink()
        elif media_dir.exists():
            # Root can remove leftovers owned by an older uid; the path is a
            # sanitized child of temp/read_media, never user-controlled.
            shutil.rmtree(media_dir, ignore_errors=True)
        media_dir.mkdir(parents=True, exist_ok=True)
        resolved = media_dir.resolve()
        if not resolved.is_relative_to(workspace_root.resolve()):
            return False
        _chown_alloc(media_dir, session_id)
        try:
            os.chmod(media_dir, 0o700)
        except OSError:
            pass
        with as_session_uid(session_id):
            probe = media_dir / f".probe_{uuid.uuid4().hex[:8]}"
            probe.write_text("", encoding="utf-8")
            probe.unlink()
        return True
    except Exception:
        return False


_READ_CACHE_FILE_RE = re.compile(r"^[0-9a-f]{32}\.(md|json)$")
_READ_MEDIA_DIR_RE = re.compile(r"^[A-Za-z0-9._-]+_[0-9a-f]{8}$")


def _prune_read_cache(cache_dir: Path) -> None:
    """Remove old/internal cache entries and media dirs.

    Runs with the server's privileges (root in production) so leftovers owned
    by an older sandbox uid can also be removed. Only names matching our own
    internal patterns are touched, and symlinks are unlinked rather than
    followed.
    """
    cutoff = time.time() - 7 * 24 * 3600
    try:
        for path in cache_dir.iterdir():
            if not _READ_CACHE_FILE_RE.match(path.name):
                continue
            try:
                if path.is_symlink() or path.stat().st_mtime < cutoff:
                    path.unlink(missing_ok=True)
            except OSError:
                pass
        media_root = cache_dir.parent / "read_media"
        if media_root.exists():
            for entry in media_root.iterdir():
                if not _READ_MEDIA_DIR_RE.match(entry.name):
                    continue
                try:
                    if entry.is_symlink():
                        entry.unlink()
                    elif entry.is_dir() and entry.stat().st_mtime < cutoff:
                        shutil.rmtree(entry, ignore_errors=True)
                except OSError:
                    pass
    except Exception:
        pass


@app.route("/document/read", methods=["POST"])
def document_read() -> Response:
    """Convert any supported document to Markdown with paginated output.

    Auto-detects the workflow from the file's magic bytes/extension, or honors
    an explicit ``format``. The full converted text is cached per source file
    and served in ``max_chars`` slices via ``offset``/``next_offset`` so
    arbitrarily long documents are never silently cut off.
    """
    data = request.get_json(force=True) or {}
    file_path = str(data.get("path", "") or "").strip()
    session_id = data.get("session_id", "default")
    requested_format = str(data.get("format", "auto") or "auto")
    include_images = data.get("include_images", True) is not False
    pages_spec = str(data.get("pages", "") or "").strip()
    pdf_table_strategy = str(
        data.get("pdf_table_strategy", "lines") or "lines"
    ).strip().lower()
    if pdf_table_strategy not in {"lines", "text", "none"}:
        return make_error(
            "`pdf_table_strategy` must be one of: lines, text, none", 400
        )

    raw_sheets = data.get("sheets")
    if isinstance(raw_sheets, str):
        sheets_filter = [part.strip() for part in raw_sheets.split(",") if part.strip()]
    elif isinstance(raw_sheets, list):
        sheets_filter = [str(part).strip() for part in raw_sheets if str(part).strip()]
    else:
        sheets_filter = []

    try:
        offset = max(0, int(data.get("offset", 0) or 0))
    except (TypeError, ValueError):
        return make_error("`offset` must be a non-negative integer", 400)
    try:
        max_chars = int(
            data.get("max_chars", GENERIC_READ_DEFAULT_CHARS)
            or GENERIC_READ_DEFAULT_CHARS
        )
    except (TypeError, ValueError):
        return make_error("`max_chars` must be an integer", 400)
    max_chars = max(1, min(max_chars, GENERIC_READ_MAX_CHARS))

    if not file_path:
        return make_error("Missing 'path' field", 400)

    ensure_session_dirs(session_id)
    _fix_alloc_ownership(session_id, file_path)
    work_dir: Optional[Path] = None
    try:
        with as_session_uid(session_id):
            target = resolve_workspace_path(session_id, file_path)
            if not target.exists():
                return make_error(f"File not found: {file_path}", 404)
            if target.is_dir():
                return make_error(f"Not a file: {file_path}", 400)
            stat = target.stat()
            fmt, detected_from = _resolve_document_format(
                session_id, target, requested_format
            )

        workspace_root = resolve_workspace_path(session_id, "")
        safe_stem = (
            re.sub(r"[^A-Za-z0-9._-]+", "_", target.stem)[:50] or "document"
        ) + "_" + hashlib.sha1(str(target).encode("utf-8")).hexdigest()[:8]
        media_dir: Optional[Path] = None
        media_rel = ""
        if include_images and fmt in GENERIC_READ_IMAGE_FORMATS:
            media_dir = workspace_root / "temp" / "read_media" / safe_stem
            media_rel = f"temp/read_media/{safe_stem}"

        cache_dir = workspace_root / "temp" / ".read_cache"
        cache_key = hashlib.sha256(
            (
                f"{GENERIC_READ_CACHE_VERSION}|{target}|{stat.st_mtime_ns}|"
                f"{stat.st_size}|{fmt}|{pages_spec}|{pdf_table_strategy}|"
                f"{','.join(sheets_filter)}|{int(include_images)}"
            ).encode("utf-8")
        ).hexdigest()[:32]
        cache_md_path = cache_dir / f"{cache_key}.md"
        cache_meta_path = cache_dir / f"{cache_key}.json"

        # Heal/create the working dirs as root (stale ownership/modes from an
        # older sandbox image must not break reads), then verify writes as the
        # session uid. If any of this fails we still convert, just without a
        # disk cache.
        temp_root = workspace_root / "temp"
        _prepare_internal_dir(session_id, temp_root, workspace_root)
        cache_usable = _prepare_internal_dir(session_id, cache_dir, workspace_root)

        metadata: dict[str, Any] = {}
        warnings: list[str] = []
        converter = "cache"
        full_text: Optional[str] = None
        md_path: Optional[Path] = None
        cache_hit = False

        media_ok = True
        if media_dir is not None:
            try:
                media_ok = (
                    media_dir.exists()
                    and not media_dir.is_symlink()
                    and media_dir.resolve().is_relative_to(workspace_root.resolve())
                )
            except Exception:
                media_ok = False

        if not cache_usable or not media_ok:
            cache_hit = False
        elif cache_md_path.exists() and cache_meta_path.exists():
            try:
                metadata = json.loads(
                    _read_text_as_session(session_id, cache_meta_path)
                )
                expected_length = metadata.get("content_length")
                expected_hash = metadata.get("content_sha256")
                cached_text = _read_text_as_session(session_id, cache_md_path)
                if (
                    not isinstance(expected_length, int)
                    or len(cached_text) != expected_length
                ):
                    raise ValueError("cached content length mismatch")
                if (
                    not isinstance(expected_hash, str)
                    or hashlib.sha256(cached_text.encode("utf-8")).hexdigest()
                    != expected_hash
                ):
                    raise ValueError("cached content hash mismatch")
                full_text = cached_text
                warnings = list(metadata.get("warnings", []))
                converter = str(metadata.get("converter", "cache"))
                cache_hit = True
            except Exception:
                # Unreadable, truncated, or corrupt cache entry: drop it and
                # re-convert from the source instead of failing the read.
                cache_hit = False
                metadata = {}
                warnings = []
                full_text = None
                try:
                    with as_session_uid(session_id):
                        cache_md_path.unlink(missing_ok=True)
                        cache_meta_path.unlink(missing_ok=True)
                except Exception:
                    pass

        if not cache_hit:
            work_dir = workspace_root / "temp" / f".read_{uuid.uuid4().hex[:12]}"
            with as_session_uid(session_id):
                work_dir.mkdir(parents=True, exist_ok=True)

            if media_dir is not None and not _prepare_media_dir(
                session_id, media_dir, workspace_root
            ):
                warnings.append(
                    "Could not prepare temp/read_media; embedded images are "
                    "omitted for this read."
                )
                media_dir = None
                media_rel = ""

            if cache_usable:
                md_path = cache_md_path
                meta_path: Optional[Path] = cache_meta_path
                try:
                    with as_session_uid(session_id):
                        md_path.unlink(missing_ok=True)
                        meta_path.unlink(missing_ok=True)
                except Exception:
                    md_path = work_dir / "content.md"
                    meta_path = None
            else:
                md_path = work_dir / "content.md"
                meta_path = None

            original_format = fmt
            modern_format = fmt
            source = target
            legacy_target = GENERIC_READ_LEGACY_TARGETS.get(fmt)
            if legacy_target:
                source = _libreoffice_convert(
                    session_id, target, legacy_target, work_dir
                )
                modern_format = legacy_target
                warnings.append(
                    f"Converted {fmt} to {legacy_target} via LibreOffice before extraction."
                )

            if modern_format in {"docx", "odt", "rtf", "epub", "html"}:
                _pandoc_to_file(session_id, source, md_path, media_dir, workspace_root)
                converter = "pandoc" if not legacy_target else "libreoffice+pandoc"
                metadata = {"format": original_format}
            elif modern_format == "xlsx":
                markdown, extra, extra_warnings = _xlsx_to_markdown(
                    session_id, source, sheets_filter
                )
                _write_text_as_session(session_id, md_path, markdown)
                metadata = {"format": original_format, **extra}
                warnings.extend(extra_warnings)
                converter = "openpyxl" if not legacy_target else "libreoffice+openpyxl"
            elif modern_format == "pdf":
                markdown, extra, extra_warnings = _pdf_to_markdown(
                    session_id, source, pages_spec, pdf_table_strategy
                )
                _write_text_as_session(session_id, md_path, markdown)
                metadata = {
                    "format": original_format,
                    "pdf_table_strategy": pdf_table_strategy,
                    **extra,
                }
                warnings.extend(extra_warnings)
                converter = "pdfplumber"
            elif modern_format == "pptx":
                markdown, extra, extra_warnings = _pptx_to_markdown(
                    session_id, source, include_images, media_dir, media_rel
                )
                _write_text_as_session(session_id, md_path, markdown)
                metadata = {"format": original_format, **extra}
                warnings.extend(extra_warnings)
                converter = "python-pptx" if not legacy_target else "libreoffice+python-pptx"
            elif modern_format in {"csv", "tsv"}:
                markdown, extra, extra_warnings = _csv_to_markdown(
                    session_id, source, "\t" if modern_format == "tsv" else ","
                )
                _write_text_as_session(session_id, md_path, markdown)
                metadata = {"format": original_format, **extra}
                warnings.extend(extra_warnings)
                converter = "csv"
            elif modern_format == "ipynb":
                markdown, extra, extra_warnings = _ipynb_to_markdown(
                    session_id, source
                )
                _write_text_as_session(session_id, md_path, markdown)
                metadata = {"format": original_format, **extra}
                warnings.extend(extra_warnings)
                converter = "notebook"
            elif modern_format == "eml":
                markdown, extra, extra_warnings = _eml_to_markdown(
                    session_id, source, work_dir, workspace_root
                )
                _write_text_as_session(session_id, md_path, markdown)
                metadata = {"format": original_format, **extra}
                warnings.extend(extra_warnings)
                converter = "email"
            elif modern_format in {"json", "xml", "yaml", "toml"}:
                raw_text = _read_text_as_session(session_id, source)
                if modern_format == "json":
                    try:
                        raw_text = json.dumps(
                            json.loads(raw_text), indent=2, ensure_ascii=False
                        )
                    except Exception:
                        pass
                markdown = f"```{modern_format}\n{raw_text.rstrip()}\n```"
                _write_text_as_session(session_id, md_path, markdown)
                metadata = {"format": original_format}
                converter = "text"
            else:  # markdown / text
                markdown = _read_text_as_session(session_id, source)
                _write_text_as_session(session_id, md_path, markdown)
                metadata = {"format": original_format}
                converter = "text"

            full_text = _read_text_as_session(session_id, md_path)
            metadata.update(
                {
                    "format": original_format,
                    "converter": converter,
                    "detected_from": detected_from,
                    "file_size": stat.st_size,
                    "warnings": warnings,
                    "content_length": len(full_text),
                    "content_sha256": hashlib.sha256(
                        full_text.encode("utf-8")
                    ).hexdigest(),
                }
            )
            if meta_path is not None:
                try:
                    _write_text_as_session(
                        session_id,
                        meta_path,
                        json.dumps(metadata, ensure_ascii=False),
                    )
                except Exception:
                    # A failed sidecar write only loses the cache entry; the
                    # converted text in this request is still valid.
                    pass

        if full_text is None:
            if md_path is None:
                raise RuntimeError("Document conversion produced no output")
            full_text = _read_text_as_session(session_id, md_path)

        total_chars = len(full_text)
        start = min(offset, total_chars) if total_chars else 0
        end = min(total_chars, start + max_chars)
        content = full_text[start:end]
        has_more = end < total_chars

        result = {
            "path": file_path,
            "format": metadata.get("format", fmt),
            "converter": metadata.get("converter", converter),
            "content": content,
            "content_length": total_chars,
            "offset": start,
            "next_offset": end,
            "has_more": has_more,
            "max_chars": max_chars,
            "detected_from": metadata.get("detected_from", detected_from),
            "metadata": {
                key: value
                for key, value in metadata.items()
                if key not in {"warnings", "content_length", "content_sha256"}
            },
            "warnings": metadata.get("warnings", warnings),
        }

        _prune_read_cache(cache_dir)
        return make_success(result)

    except ValueError as exc:
        return make_error(str(exc), 400)
    except RuntimeError as exc:
        return make_error(str(exc), 500)
    except Exception as exc:  # pragma: no cover
        logger.exception("document_read error")
        return make_error(f"Failed to read document: {exc}", 500)
    finally:
        if work_dir is not None:
            try:
                with as_session_uid(session_id):
                    shutil.rmtree(work_dir, ignore_errors=True)
            except Exception:
                pass


# ═══════════════════════════════════════════════════════════════════════════════
# DOCX Template Fill (high-level: preserve template layout, replace body content)
# ═══════════════════════════════════════════════════════════════════════════════

@app.route("/docx/template-fill", methods=["POST"])
def docx_template_fill() -> Response:
    """
    Fill a .docx template with new content while preserving the template's
    cover page, tables, headers/footers, and styles.
    
    The agent provides:
    - template_path: path to the template .docx
    - output_path: where to save the result
    - sections: list of {heading, content, images[]} to replace body content
    - keep_cover_page: whether to preserve the first page/table(s)
    - cover_replacements: optional {search: replace} for text in the cover page
    
    This eliminates the need for window-by-window WIR editing when the task is
    "follow this template as an example and create a new document."
    """
    data = request.get_json(force=True) or {}
    session_id = data.get("session_id", "default")
    template_path = data.get("template_path", "")
    output_path = data.get("output_path", "")
    sections = data.get("sections", [])
    keep_cover_page = data.get("keep_cover_page", True)
    cover_replacements = data.get("cover_replacements", {})
    
    if not template_path:
        return make_error("Missing 'template_path' field", 400)
    if not output_path:
        return make_error("Missing 'output_path' field", 400)
    if not sections:
        return make_error("Missing 'sections' field — provide at least one section", 400)
    
    session_workspace = ensure_session_dirs(session_id)

    # Heal the full parent chain for every input/output/image before doing any
    # work: nested host-owned dirs (output/a/b/report.docx) would otherwise
    # block the dropped alloc uid later and a root mkdir would leave 0700.
    _fix_alloc_ownership(session_id, template_path)
    _fix_alloc_ownership(session_id, output_path)
    for section in sections if isinstance(sections, list) else []:
        if not isinstance(section, dict):
            continue
        for img in section.get("images", []) or []:
            if isinstance(img, dict):
                img_path = img.get("path", "")
                if img_path:
                    _fix_alloc_ownership(session_id, img_path)

    try:
        template_file = resolve_workspace_path(session_id, template_path)
    except ValueError:
        return make_error("Invalid template_path", 400)

    if not template_file.exists():
        return make_error(f"Template file not found: {template_path}", 404)

    try:
        out_file = resolve_workspace_path(session_id, output_path)
    except ValueError:
        return make_error("Invalid output_path", 400)

    with as_session_uid(session_id):
        out_file.parent.mkdir(parents=True, exist_ok=True)
    _fix_alloc_ownership(session_id, output_path)
    
    try:
        from docx import Document
        from docx.shared import Inches, Pt, Cm, RGBColor
        from docx.enum.text import WD_ALIGN_PARAGRAPH
        from docx.oxml.ns import qn
        from docx.oxml import parse_xml as docx_oxml_parse_xml
        docx_Pt = Pt
        import copy
        import re
        
        # Read the template to extract style definitions
        template_doc = Document(str(template_file))
        
        # Create a new document based on the template (this preserves styles)
        # We copy the template then selectively remove body content
        import shutil
        shutil.copy2(str(template_file), str(out_file))
        doc = Document(str(out_file))
        
        # Apply cover page text replacements
        if cover_replacements:
            for search_text, replace_text in cover_replacements.items():
                seen_paragraphs = set()
                for paragraph in doc.paragraphs:
                    if search_text in paragraph.text:
                        pid = id(paragraph._element)
                        if pid not in seen_paragraphs:
                            seen_paragraphs.add(pid)
                            for run in paragraph.runs:
                                if search_text in run.text:
                                    run.text = run.text.replace(search_text, replace_text)
                for table in doc.tables:
                    for row in table.rows:
                        for cell in row.cells:
                            for paragraph in cell.paragraphs:
                                if search_text in paragraph.text:
                                    pid = id(paragraph._element)
                                    if pid not in seen_paragraphs:
                                        seen_paragraphs.add(pid)
                                        for run in paragraph.runs:
                                            if search_text in run.text:
                                                run.text = run.text.replace(search_text, replace_text)
        
        # Determine where the body content starts.
        # Strategy: Find the first element that is NOT part of the cover page.
        # The cover page consists of: the first table (protocol header) and any
        # paragraphs WITHIN/BEFORE that table. Everything after the last cover-page
        # table element is body content and should be removed.
        cover_end_index = 0
        if keep_cover_page:
            body = doc.element.body
            table_elements = body.findall(qn('w:tbl'))
            
            cover_end_elem = None
            
            if table_elements:
                last_cover_table = table_elements[0]
                
                for child in body:
                    if child is last_cover_table:
                        cover_end_elem = child
                        break
                
                if cover_end_elem is not None:
                    found_table = False
                    to_remove = []
                    for child in body:
                        if child is cover_end_elem:
                            found_table = True
                            continue
                        if found_table:
                            to_remove.append(child)
                    
                    for elem in to_remove:
                        body.remove(elem)
        
        # Optional: insert an automatic Table of Contents (built from the
        # headings added below) right after the cover page. Word/LibreOffice
        # populate the page numbers + entry text on open ("update field").
        include_toc = data.get("include_toc", False)
        toc_paragraph = None
        if include_toc:
            toc_paragraph = doc.add_paragraph()
            run = toc_paragraph.add_run()
            # TOC field code: { TOC \o "1-3" \h \z \u } — levels 1-3, hyperlinks.
            fldChar_begin = docx_oxml_parse_xml(
                '<w:fldChar w:fldCharType="begin" xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"/>'
            )
            instrText = docx_oxml_parse_xml(
                '<w:instrText xml:space="preserve" xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"> TOC \\o "1-3" \\h \\z \\u </w:instrText>'
            )
            fldChar_sep = docx_oxml_parse_xml(
                '<w:fldChar w:fldCharType="separate" xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"/>'
            )
            fldChar_end = docx_oxml_parse_xml(
                '<w:fldChar w:fldCharType="end" xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"/>'
            )
            run._element.append(fldChar_begin)
            run._element.append(instrText)
            run._element.append(fldChar_sep)
            run._element.append(fldChar_end)
            # Placeholder text so the TOC isn't invisible before first refresh.
            placeholder = doc.add_paragraph(
                "Right-click and choose “Update Field” to build the table of contents."
            )
            try:
                placeholder.runs[0].font.italic = True
                placeholder.runs[0].font.size = docx_Pt(9)
            except Exception:
                pass

        # Now add new content sections
        for section in sections:
            heading = section.get("heading", "")
            content = section.get("content", "")
            images = section.get("images", [])
            
            # Add heading
            if heading:
                heading_level = section.get("heading_level", 1)
                style_name = f"Heading {heading_level}"
                try:
                    h_para = doc.add_heading(heading, level=heading_level)
                except Exception:
                    h_para = doc.add_paragraph(heading)
                    h_para.style = doc.styles[style_name] if style_name in [s.name for s in doc.styles] else None
            
            # Add content (markdown-like blocks: paragraphs, tables, links,
            # inline code, quotes, lists, page breaks, fenced code)
            if content:
                _add_markdown_blocks(doc, content)

            # Add images
            for img in images:
                img_path = img.get("path", "")
                img_caption = img.get("caption", "")
                img_width_inches = img.get("width", 5.0)
                
                if not img_path:
                    continue
                
                try:
                    img_file = resolve_workspace_path(session_id, img_path)
                    if img_file.exists():
                        p = doc.add_paragraph()
                        p.alignment = WD_ALIGN_PARAGRAPH.CENTER
                        run = p.add_run()
                        run.add_picture(str(img_file), width=Inches(img_width_inches))
                        
                        if img_caption:
                            cap_p = doc.add_paragraph()
                            cap_p.alignment = WD_ALIGN_PARAGRAPH.CENTER
                            cap_run = cap_p.add_run(img_caption)
                            cap_run.font.size = Pt(9)
                            cap_run.font.italic = True
                except Exception as e:
                    # Add placeholder if image fails
                    doc.add_paragraph(f"[Image: {img_path} — failed to insert: {e}]")
        
        doc.save(str(out_file))
        _fix_alloc_ownership(session_id, output_path)

        result_size = out_file.stat().st_size
        
        # Build a summary of what was done
        section_names = [s.get("heading", f"Section {i+1}") for i, s in enumerate(sections)]
        total_images = sum(len(s.get("images", [])) for s in sections)
        
        return make_success({
            "output_path": str(out_file),
            "size": result_size,
            "sections_added": len(sections),
            "section_names": section_names,
            "images_inserted": total_images,
            "cover_preserved": keep_cover_page,
            "cover_replacements_applied": len(cover_replacements),
            "summary": f"Created {output_path} from template {template_path}: {len(sections)} sections, {total_images} images, cover {'preserved' if keep_cover_page else 'not preserved'}",
        })
    
    except Exception as e:
        _fix_alloc_ownership(session_id, output_path)
        import traceback
        return make_error(f"Template fill failed: {traceback.format_exc()}", 500)


_INLINE_TOKEN_RE = re.compile(
    r"(\*\*.+?\*\*|\*[^*\n]+?\*|`[^`\n]+`|\[[^\]\n]+\]\([^)\s]+\)|https?://[^\s<>()]+)"
)


def _add_hyperlink(paragraph, url: str, text: str) -> None:
    """Append a real Word hyperlink run (external relationship) to a paragraph."""
    from docx.oxml import OxmlElement
    from docx.oxml.ns import qn
    from docx.opc.constants import RELATIONSHIP_TYPE as RT

    part = paragraph.part
    r_id = part.relate_to(url, RT.HYPERLINK, is_external=True)
    hyperlink = OxmlElement("w:hyperlink")
    hyperlink.set(qn("r:id"), r_id)
    run = OxmlElement("w:r")
    r_pr = OxmlElement("w:rPr")
    color = OxmlElement("w:color")
    color.set(qn("w:val"), "0563C1")
    r_pr.append(color)
    underline = OxmlElement("w:u")
    underline.set(qn("w:val"), "single")
    r_pr.append(underline)
    run.append(r_pr)
    text_node = OxmlElement("w:t")
    text_node.set(qn("xml:space"), "preserve")
    text_node.text = text
    run.append(text_node)
    hyperlink.append(run)
    paragraph._p.append(hyperlink)


def _add_formatted_runs(paragraph, text: str) -> None:
    """Add runs with **bold**, *italic*, `inline code`, [links](url), bare URLs
    and explicit line breaks (a literal newline becomes a Word line break)."""
    if text is None:
        return
    for line_index, line in enumerate(str(text).replace("\r\n", "\n").split("\n")):
        if line_index:
            paragraph.add_run().add_break()
        position = 0
        for match in _INLINE_TOKEN_RE.finditer(line):
            if match.start() > position:
                paragraph.add_run(line[position:match.start()])
            token = match.group(0)
            if token.startswith("**") and token.endswith("**") and len(token) > 4:
                run = paragraph.add_run(token[2:-2])
                run.bold = True
            elif token.startswith("*") and token.endswith("*") and len(token) > 2:
                run = paragraph.add_run(token[1:-1])
                run.italic = True
            elif token.startswith("`") and token.endswith("`") and len(token) > 2:
                run = paragraph.add_run(token[1:-1])
                run.font.name = "Consolas"
            elif token.startswith("["):
                link = re.match(r"^\[([^\]]+)\]\(([^)\s]+)\)$", token)
                if link:
                    _add_hyperlink(paragraph, link.group(2), link.group(1))
                else:
                    paragraph.add_run(token)
            elif token.startswith("http"):
                _add_hyperlink(paragraph, token, token)
            else:
                paragraph.add_run(token)
            position = match.end()
        if position < len(line):
            paragraph.add_run(line[position:])


def _split_table_row(line: str) -> list:
    text = line.strip()
    if text.startswith("|"):
        text = text[1:]
    if text.endswith("|"):
        text = text[:-1]
    return [cell.strip() for cell in text.split("|")]


def _is_table_separator(cells: list) -> bool:
    if not any(cells):
        return False
    return all(re.fullmatch(r":?-{2,}:?", cell) for cell in cells if cell)


def _add_markdown_table(doc, lines: list) -> None:
    rows = [_split_table_row(line) for line in lines]
    header = None
    if len(rows) >= 2 and _is_table_separator(rows[1]):
        header = rows[0]
        rows = rows[2:]
    width = max((len(row) for row in rows + ([header] if header else [])), default=0)
    if width == 0:
        return
    table = doc.add_table(rows=0, cols=width)
    try:
        table.style = "Table Grid"
    except Exception:
        pass

    def add_row(cells: list, bold: bool = False) -> None:
        row_cells = table.add_row().cells
        for index in range(width):
            value = cells[index] if index < len(cells) else ""
            paragraph = row_cells[index].paragraphs[0]
            _add_formatted_runs(paragraph, value)
            if bold:
                for run in paragraph.runs:
                    run.bold = True

    if header:
        add_row(header, bold=True)
    for row in rows:
        add_row(row)


def _add_markdown_blocks(doc, content: str) -> None:
    """Render a small but real Markdown subset into Word blocks.

    Paragraphs are formed from consecutive lines (blank line = paragraph break),
    which fixes the old behaviour of turning every source line into its own
    paragraph. Pipe tables, fenced code, blockquotes, nested bullets, numbered
    lists, sub-headings and ``---`` page breaks are supported.
    """
    from docx.shared import Cm, Pt

    if not content:
        return
    lines = str(content).replace("\r\n", "\n").replace("\r", "\n").split("\n")
    buffer: list = []

    def flush_paragraph() -> None:
        nonlocal buffer
        if not buffer:
            return
        text = " ".join(part.strip() for part in buffer).strip()
        buffer = []
        if text:
            paragraph = doc.add_paragraph()
            _add_formatted_runs(paragraph, text)

    index = 0
    while index < len(lines):
        raw = lines[index]
        stripped = raw.strip()

        if stripped.startswith("```"):
            flush_paragraph()
            index += 1
            code_lines = []
            while index < len(lines) and not lines[index].strip().startswith("```"):
                code_lines.append(lines[index])
                index += 1
            if index < len(lines):
                index += 1
            paragraph = doc.add_paragraph()
            run = paragraph.add_run("\n".join(code_lines))
            run.font.name = "Consolas"
            run.font.size = Pt(9)
            continue

        if not stripped:
            flush_paragraph()
            index += 1
            continue

        if stripped in ("---", "***", "___"):
            flush_paragraph()
            doc.add_page_break()
            index += 1
            continue

        heading = re.match(r"^(#{1,6})\s+(.*)$", stripped)
        if heading:
            flush_paragraph()
            level = min(len(heading.group(1)) + 1, 6)
            title = heading.group(2).strip()
            try:
                doc.add_heading(title, level=level)
            except Exception:
                paragraph = doc.add_paragraph()
                paragraph.add_run(title).bold = True
            index += 1
            continue

        if stripped.startswith("|") and stripped.count("|") >= 2:
            flush_paragraph()
            table_lines = []
            while index < len(lines) and lines[index].strip().startswith("|"):
                table_lines.append(lines[index].strip())
                index += 1
            _add_markdown_table(doc, table_lines)
            continue

        if stripped.startswith(">"):
            flush_paragraph()
            quote_lines = []
            while index < len(lines) and lines[index].strip().startswith(">"):
                quote_lines.append(lines[index].strip().lstrip(">").strip())
                index += 1
            text = " ".join(part for part in quote_lines if part)
            if text:
                paragraph = doc.add_paragraph()
                paragraph.paragraph_format.left_indent = Cm(0.75)
                _add_formatted_runs(paragraph, text)
                for run in paragraph.runs:
                    run.italic = True
            continue

        bullet = re.match(r"^(\s*)[-*+]\s+(.*)$", raw)
        if bullet:
            flush_paragraph()
            indent = len(bullet.group(1).replace("\t", "    "))
            level = min(indent // 2, 2)
            style = "List Bullet" if level == 0 else f"List Bullet {level + 1}"
            try:
                paragraph = doc.add_paragraph(style=style)
            except KeyError:
                paragraph = doc.add_paragraph()
                paragraph.add_run("\u2022 ")
            _add_formatted_runs(paragraph, bullet.group(2).strip())
            index += 1
            continue

        numbered = re.match(r"^(\s*)(\d+)[.)]\s+(.*)$", raw)
        if numbered:
            flush_paragraph()
            try:
                paragraph = doc.add_paragraph(style="List Number")
            except KeyError:
                paragraph = doc.add_paragraph()
                paragraph.add_run(f"{numbered.group(2)}. ")
            _add_formatted_runs(paragraph, numbered.group(3).strip())
            index += 1
            continue

        buffer.append(stripped)
        index += 1

    flush_paragraph()


# ═══════════════════════════════════════════════════════════════════════════════
# DOCX Build (C# + OpenXML SDK creation route)
# ═══════════════════════════════════════════════════════════════════════════════

def _is_nuget_migrations_failure(jr: dict) -> bool:
    text = "\n".join(
        str(jr.get(key) or "") for key in ("stderr", "stdout", "error")
    )
    return "nuget-migrations" in text.lower()


@app.route("/docx/build", methods=["POST"])
def docx_build() -> Response:
    """Build a DOCX file using the docx skill's C# + OpenXML SDK pipeline."""
    data = request.get_json(force=True) or {}
    session_id = data.get("session_id", "default")
    output_path = data.get("output_path", "")
    program_cs = data.get("program_cs", "")

    if not output_path:
        return make_error("Missing 'output_path' field", 400)

    session_workspace = ensure_session_dirs(session_id)

    _fix_alloc_ownership(session_id, output_path)
    try:
        out_file = resolve_workspace_path(session_id, output_path)
    except ValueError:
        return make_error("Invalid output_path", 400)

    docx_script = SKILLS_ROOT / "docx" / "scripts" / "docx"
    if not docx_script.exists():
        return make_error("docx skill script not found at /app/skills/docx/scripts/docx", 500)

    # Per-invocation work dir under the session TMPDIR: concurrent docx builds
    # in the same session must not overwrite each other's Program.cs/csproj.
    tmp_root = session_tmp_dir(session_id)
    work_dir = tmp_root / f"docx-work-{uuid.uuid4().hex[:12]}"
    try:
        work_dir_rel = work_dir.relative_to(session_workspace).as_posix()
    except ValueError:
        work_dir_rel = f".tmp/{work_dir.name}"

    # Determine absolute output path for the script
    abs_output = str(out_file)

    cmd = ["bash", str(docx_script), "build", abs_output]

    def prepare_work_dir() -> None:
        # Create/write everything under the session's alloc uid so the root
        # server never leaves a root-owned work dir behind. A root-side repair
        # also heals any foreign-owned leftovers from an older attempt/version.
        with as_session_uid(session_id):
            out_file.parent.mkdir(parents=True, exist_ok=True)
            work_dir.mkdir(parents=True, exist_ok=True)

            if program_cs:
                skill_dir = SKILLS_ROOT / "docx"
                csproj_src = skill_dir / "assets" / "templates" / "Docx.csproj"
                program_src = skill_dir / "assets" / "templates" / "Program.cs"
                csproj_dst = work_dir / "Docx.csproj"
                program_dst = work_dir / "Program.cs"
                if csproj_src.exists() and not csproj_dst.exists():
                    csproj_dst.write_text(csproj_src.read_text(encoding="utf-8"), encoding="utf-8")
                if program_src.exists() and not program_dst.exists():
                    program_dst.write_text(program_src.read_text(encoding="utf-8"), encoding="utf-8")
                program_dst.write_text(program_cs, encoding="utf-8")
        _fix_alloc_ownership(session_id, work_dir_rel)
        if work_dir.exists():
            repair_tree_ownership(
                session_id, work_dir, dir_mode=0o700, ensure_file_owner_rw=True
            )

    def build_env() -> dict:
        env = _alloc_run_env(session_id)
        env["DOCX_WORK_DIR"] = str(work_dir)
        if os.geteuid() == 0:
            try:
                assert_session_runtime_ownership(session_id)
            except PermissionError as exc:
                logger.warning("[docx] %s", exc)
        return env

    start = time.time()
    try:
        prepare_work_dir()
        env = build_env()
        jr: dict = {}
        for attempt in range(2):
            jr = _run_as_alloc(
                session_id,
                cmd,
                env,
                str(work_dir),
                300,
                kill_group_on_exit=True,
            )
            if jr.get("timed_out") or jr.get("exit_code") == 0:
                break
            if attempt == 0 and _is_nuget_migrations_failure(jr):
                logger.warning(
                    "[docx] NuGet-Migrations failure for session=%s; "
                    "resetting session dotnet/NuGet state and retrying once",
                    session_id,
                )
                try:
                    reset_session_dotnet_state(session_id)
                except Exception as exc:
                    logger.warning(
                        "[docx] session dotnet state reset failed: %s", exc
                    )
                # Drop stale build intermediates so the retry doesn't reuse a
                # half-written obj/bin from the failed dotnet invocation.
                try:
                    with as_session_uid(session_id):
                        for name in ("obj", "bin"):
                            stale = work_dir / name
                            if stale.is_symlink() or stale.is_file():
                                stale.unlink()
                            elif stale.is_dir():
                                shutil.rmtree(stale, ignore_errors=True)
                except Exception:
                    pass
                _fix_alloc_ownership(session_id, work_dir_rel)
                env = build_env()
                continue
            break
        duration_ms = int((time.time() - start) * 1000)

        if jr.get("timed_out"):
            return _capture_failure("DOCX build timed out", jr)
        if jr.get("exit_code") != 0:
            return _capture_failure("DOCX build failed", jr)

        with as_session_uid(session_id):
            if not out_file.exists():
                return make_error("DOCX was not generated", 500)
            size = out_file.stat().st_size

        return make_success({
            "output_path": str(out_file),
            "size": size,
            "duration_ms": duration_ms,
            "stdout": jr["stdout"][-MAX_OUTPUT_SIZE:] if len(jr["stdout"]) > MAX_OUTPUT_SIZE else jr["stdout"],
        })
    except subprocess.TimeoutExpired:
        return make_error("DOCX build timed out", 504)
    except Exception as e:
        return make_error(f"DOCX build error: {e}", 500)
    finally:
        shutil.rmtree(work_dir, ignore_errors=True)


# ═══════════════════════════════════════════════════════════════════════════════
# PPTX (PPTD skill) — runs the bundled kimi_pptd binary
# ═══════════════════════════════════════════════════════════════════════════════

# The kimi_pptd runtime ships as a Nuitka-compiled ELF plus sibling .so libs
# under skills/pptx/scripts/runtime/. The skills mount is read-only, and the
# host may not preserve the executable bit (Windows copies, some CI checkouts),
# so we copy the binary + libs into a writable, exec-permitted cache and chmod
# them 0755.
#
# WHERE the cache lives matters: placing it on /tmp (a tmpfs, often mounted
# noexec on Unraid-style hosts even though the bit says executable) makes
# execve fail with EACCES — the chmod walk cannot help because the kernel
# rejects execution at the filesystem layer, not the inode layer. So we probe
# each candidate by actually execve'ing a tiny binary on it (execve respects
# noexec even for root) and use the first writable + exec-capable one. Bind
# mounts (host FS) are exec by default, so /models and /workspace win over
# /tmp when /tmp is noexec.
_KIMI_CACHE_CANDIDATES = [
    Path("/models/kimi_pptd_runtime"),
    Path("/workspace/.kimi_pptd_runtime"),
    Path("/tmp/kimi_pptd_runtime"),
]
# The flock lock stays in /tmp (1777, always creatable by every worker). It is
# only used for mutual exclusion; it is never exec'd, so /tmp's noexec is fine.
_KIMI_RUNTIME_LOCK = Path("/tmp/kimi_pptd_runtime.lock")
_KIMI_CACHE_ROOT_OVERRIDE: Optional[Path] = None


def _executable_mount(path: Path) -> bool:
    """True if a binary on `path`'s filesystem can actually be execve'd.

    `os.access(..., X_OK)` only checks the inode's exec bit; it cannot detect a
    noexec mount. execve does — even for root — so we copy /bin/true (a real
    ELF) into the dir, chmod +x, and run it. A non-zero/errored result means
    the mount is noexec (or otherwise unusable), and we move to the next
    candidate."""
    probe = path / ".exec_probe"
    try:
        shutil.copyfile("/bin/true", str(probe))
        probe.chmod(0o755)
        r = subprocess.run(
            [str(probe)],
            timeout=8,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        return r.returncode == 0
    except Exception:
        return False
    finally:
        try:
            probe.unlink()
        except OSError:
            pass


def _kimi_cache_root() -> Path:
    """Return the cache base dir: the first candidate that is writable AND on an
    exec-capable mount (probed). Falls back to the first writable candidate
    (so the real exec error is surfaced later with full context) and finally to
    the last candidate. The choice is memoized so the probe runs once per
    process."""
    global _KIMI_CACHE_ROOT_OVERRIDE
    if _KIMI_CACHE_ROOT_OVERRIDE is not None:
        return _KIMI_CACHE_ROOT_OVERRIDE

    chosen: Optional[Path] = None
    for cand in _KIMI_CACHE_CANDIDATES:
        try:
            cand.mkdir(parents=True, exist_ok=True)
        except OSError:
            continue
        if not os.access(cand, os.W_OK):
            continue
        if _executable_mount(cand):
            chosen = cand
            break
    if chosen is None:
        for cand in _KIMI_CACHE_CANDIDATES:
            try:
                cand.mkdir(parents=True, exist_ok=True)
            except OSError:
                continue
            if os.access(cand, os.W_OK):
                chosen = cand
                break
    if chosen is None:
        chosen = _KIMI_CACHE_CANDIDATES[-1]
        try:
            chosen.mkdir(parents=True, exist_ok=True)
        except OSError:
            pass
    _KIMI_CACHE_ROOT_OVERRIDE = chosen
    logger.info("kimi_pptd runtime cache base: %s", chosen)
    return chosen

# Packages whose data files must exist on disk next to the binary even though
# their code is bytecode-compiled into kimi_pptd. certifi ships cacert.pem
# (the default TLS trust bundle that `requests` loads at import time); without
# it, `import requests` raises FileNotFoundError in adapters.py and the whole
# pptd->pptx convert path crashes.
def _ensure_runtime_data_pkgs(target_dir: Path) -> None:
    try:
        import importlib
        for pkg in ("certifi",):
            mod = importlib.import_module(pkg)
            mod_dir = Path(getattr(mod, "__file__", "")).parent
            if not mod_dir.name == pkg or not mod_dir.is_dir():
                continue
            dst = target_dir / pkg
            if dst.is_dir():
                # Refresh only if cacert.pem is missing or stale.
                ca_src = mod_dir / "cacert.pem"
                ca_dst = dst / "cacert.pem"
                if ca_dst.exists():
                    continue
            if dst.exists():
                shutil.rmtree(dst)
            shutil.copytree(mod_dir, dst)
            # The global umask is 077; copytree's own child dirs may end up at
            # 0700, which would block the dropped alloc uid from traversing the
            # copied package tree. Re-open the whole certifi subtree.
            for root, _dirs, files in os.walk(dst):
                os.chmod(root, 0o755)
                for name in files:
                    os.chmod(os.path.join(root, name), 0o644)
        # cacert.pem sanity check — if still missing, copy it from certifi.
        ca = target_dir / "certifi" / "cacert.pem"
        if not ca.exists():
            try:
                import certifi
                ca.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(certifi.where(), ca)
                os.chmod(ca, 0o644)
            except Exception:
                pass
    except Exception as e:  # pragma: no cover
        logger.warning("kimi_pptd runtime data-package sync failed: %s", e)


def _fix_kimi_cache_perms(cache_root: Path, cache_binary: Path) -> None:
    """Idempotently force the kimi_pptd cache tree to be traversable/executable
    by the non-root alloc child.

    Directories -> 0o755 (o+x traversal is required for the alloc uid to reach
    the binary), the binary and shared libs (.so / .so.*) -> 0o755 (o+r/o+x so
    the kernel can exec the binary and mmap its libs), everything else ->
    0o644. Runs as root. This is called on EVERY resolve (not only on a fresh
    rebuild) so a stale cache — where the binary kept its exec bit (passing the
    old binary-only readiness check) but a parent dir or a .so lost its
    other-bits — is healed instead of causing ``[Errno 13] Permission denied``
    when the dropped alloc child tries to execve/load it."""
    try:
        for root, dirs, files in os.walk(cache_root):
            try:
                os.chmod(root, 0o755)
            except OSError:
                pass
            for name in dirs:
                try:
                    os.chmod(os.path.join(root, name), 0o755)
                except OSError:
                    pass
            for name in files:
                fp = os.path.join(root, name)
                try:
                    if name == "kimi_pptd" or name.endswith(".so") or ".so." in name:
                        os.chmod(fp, 0o755)
                    else:
                        os.chmod(fp, 0o644)
                except OSError:
                    pass
        try:
            os.chmod(cache_root, 0o755)
        except OSError:
            pass
        try:
            os.chmod(cache_binary, 0o755)
        except OSError:
            pass
    except OSError as e:
        logger.warning("kimi_pptd cache perm fix failed: %s", e)


def _kimi_cache_ready(cache_binary: Path) -> bool:
    """True only when the cached binary exists, is executable by the non-root
    alloc child (S_IXOTH), AND its parent cache dir is traversable (o+x). The
    parent check is essential: a binary can keep its exec bit while the
    containing dir loses other-x, which still makes the exec fail with EACCES
    — exactly the stale-cache failure we must detect and heal."""
    try:
        if not cache_binary.exists():
            return False
        if not (cache_binary.stat().st_mode & 0o001):  # S_IXOTH on binary
            return False
        cache_root = cache_binary.parent
        if not (cache_root.stat().st_mode & 0o001):  # parent must be traversable
            return False
        return True
    except OSError:
        return False


def _prepare_kimi_cache(runtime_dir: Path) -> tuple[Path, Path]:
    """Copy the read-only kimi_pptd runtime into a writable, exec-permitted
    cache and return ``(cache_binary, cache_root)``.

    The cache base is chosen by :func:`_kimi_cache_root`, which probes each
    candidate by actually execve'ing a binary on it — so a noexec /tmp tmpfs
    is skipped automatically in favour of a bind mount (host FS, exec). Safe
    across gunicorn sync workers: preparation is serialized with a file lock so
    two workers never race on ``shutil.copytree`` of the same destination.

    Permissions are (re)asserted on EVERY call, not only on a fresh rebuild, so
    a partially-prepared or bit-rotted cache (binary executable but a .so / a
    parent dir not traversable by the alloc uid) is healed rather than making
    the dropped child fail with ``[Errno 13] Permission denied``."""
    cache_root = _kimi_cache_root()
    cache_root.mkdir(parents=True, exist_ok=True)
    cache_binary = cache_root / "kimi_pptd"

    # Ensure the dropped alloc uid can traverse from / down to cache_root: every
    # ancestor of the cache dir must have o+x. Add it idempotently WITHOUT
    # widening read perms (e.g. /workspace stays 0711 — alloc can traverse but
    # not list sibling sessions). /models (used by OCR as root) may otherwise be
    # 0750 and block alloc traversal to the cache -> EACCES at exec time.
    try:
        cur = cache_root.parent
        while cur and cur != cur.parent:
            try:
                st = cur.stat().st_mode
                if not (st & 0o001):  # S_IXOTH missing
                    os.chmod(cur, st | 0o011)  # add other-x (execute); keep rest
            except OSError:
                pass
            cur = cur.parent
    except Exception:
        pass

    # The lock file lives as a sibling in /tmp (mode 1777), so every worker can
    # create/open it; holding LOCK_EX serializes all preparation. The file is
    # intentionally persistent and reused across requests/workers — unlinking
    # it would introduce a TOCTOU race (two workers could each create+open a
    # different inode and both think they hold the lock). It holds no data
    # (advisory flock only), costs zero bytes, and is created once per a
    # container's lifetime. Created 0644 (root-owned) so it's inspectable for
    # debugging rather than the umask-077 default of 0600.
    lf = open(_KIMI_RUNTIME_LOCK, "a+")
    try:
        st = os.fstat(lf.fileno())
        if st.st_mode & 0o777 != 0o644:
            os.chmod(_KIMI_RUNTIME_LOCK, 0o644)
    except OSError:
        pass
    try:
        fcntl.flock(lf, fcntl.LOCK_EX)

        # Rebuild from scratch only when the cached binary is missing. We do NOT
        # gate on a readiness check here: even a "ready"-looking binary can sit
        # in a tree whose .so / parent perms have rotted, so we always re-apply
        # the permission walk below.
        if not cache_binary.exists():
            # rmtree is safe here because we hold the lock. ignore_errors in
            # case a leftover file is unwritable; dirs_exist_ok on copytree
            # below then still merges cleanly instead of FileExistsError-ing
            # on a partially-removed tree (the previous 500-on-second-run bug).
            if cache_root.exists():
                shutil.rmtree(cache_root, ignore_errors=True)
            shutil.copytree(runtime_dir, cache_root, dirs_exist_ok=True)
            # kimi_pptd writes oxml template fragments next to itself at runtime;
            # ensure the dir exists and is traversable.
            (cache_root / "pptx" / "oxml").mkdir(parents=True, exist_ok=True)

        # ALWAYS (re)assert permissions on the whole tree. This heals stale
        # caches where the binary kept its exec bit (so a binary-only readiness
        # check would pass) but a parent dir or a .so lost the other-bits the
        # alloc child needs to traverse/exec/mmap.
        _fix_kimi_cache_perms(cache_root, cache_binary)
        _ensure_runtime_data_pkgs(cache_root)
        # certifi copy runs under the umask-077 process and may have introduced
        # 0700 dirs; re-assert once more so nothing it touched blocks the child.
        _fix_kimi_cache_perms(cache_root, cache_binary)

        if not _kimi_cache_ready(cache_binary):
            raise RuntimeError(
                "kimi_pptd cache binary is not executable after setup "
                f"(mode {oct(cache_binary.stat().st_mode)})"
            )
        return cache_binary, cache_root
    finally:
        try:
            fcntl.flock(lf, fcntl.LOCK_UN)
        finally:
            lf.close()


def _resolve_kimi_pptd(needs_certifi: bool = False) -> tuple[Path, Path]:
    """Return (binary_path, runtime_dir) for the kimi_pptd executable.

    Prefers the mounted binary when it is already executable by others (fast
    path, no copy) AND the skills mount allows execution. Otherwise prepares
    (and validates) the writable cache copy on an exec-capable mount. The
    runtime_dir returned is the directory whose libs/templates the binary
    expects to find next to itself (used for LD_LIBRARY_PATH).

    ``needs_certifi``: when True, the action being prepared (convert/screenshot)
    imports ``requests`` at runtime, which — in requests >=2.32 — calls
    ``certifi.where()`` at IMPORT time and ``SSLContext.load_verify_locations``
    on the result. The compiled-in ``certifi`` resolves ``cacert.pem`` to a
    path NEXT TO the binary (``<runtime_dir>/certifi/cacert.pem``). The
    read-only skills mount never carries that data file, so taking the fast
    path there makes ``import requests`` raise ``FileNotFoundError`` in
    ``adapters.py`` and the whole convert/render path crashes (check is
    unaffected — it never imports requests). Gating the fast path on the
    CA bundle's presence routes such actions through ``_prepare_kimi_cache``,
    whose ``_ensure_runtime_data_pkgs`` copies a real ``certifi/cacert.pem``
    next to the cached binary."""
    runtime_dir = SKILLS_ROOT / "pptx" / "scripts" / "runtime"
    binary = runtime_dir / "kimi_pptd"
    if not binary.exists():
        raise FileNotFoundError(
            "kimi_pptd binary not found at /app/skills/pptx/scripts/runtime/kimi_pptd"
        )

    # Fast path: mounted binary is executable BY OTHERS (the alloc child runs as
    # a non-root uid, so it needs the other-x bit). The skills mount is read-only
    # (we cannot write an exec probe into it) but is a bind from the host FS,
    # which is exec by default — so an exec-bit-present binary here can be run in
    # place with no copy. If the host checkout lost the exec bit (Windows/CI),
    # this check fails and we fall through to the prepared cache. Additionally,
    # when the action imports requests we require certifi/cacert.pem to already
    # sit next to the mounted binary; otherwise the bundled requests crashes at
    # import (see needs_certifi above) and we must use the cache where the data
    # file is materialized.
    try:
        if binary.stat().st_mode & 0o001:  # S_IXOTH
            if not needs_certifi or (runtime_dir / "certifi" / "cacert.pem").exists():
                return binary, runtime_dir
    except OSError:
        pass

    cache_binary, cache_root = _prepare_kimi_cache(runtime_dir)
    return cache_binary, cache_root


_PPTD_SRC_RE = re.compile(r"^[ \t]*(?:-[ \t]*)?src:[ \t]*(?P<value>.+?)[ \t]*$", re.MULTILINE)
_PPTD_FONT_RE = re.compile(
    r"(?:fontFamily|font-family)[ \t]*:[ \t]*(?P<value>.+?)[ \t]*$",
    re.MULTILINE,
)


def _norm_font_name(name: str) -> str:
    return re.sub(r"[^a-z0-9]+", "", (name or "").lower())


def _pptd_available_fonts() -> set:
    """Installed system families + the pptx runtime's bundled font files."""
    available: set = set()
    try:
        proc = subprocess.run(
            ["fc-list", ":", "family"], capture_output=True, text=True, timeout=5
        )
        for line in (proc.stdout or "").splitlines():
            for family in line.split(","):
                key = _norm_font_name(family)
                if key:
                    available.add(key)
    except Exception:
        pass
    try:
        for path in (SKILLS_ROOT / "pptx" / "scripts" / "runtime" / "fonts").glob("*"):
            if path.suffix.lower() in (".ttf", ".otf", ".ttc"):
                stem = re.sub(
                    r"(?i)(bold|italic|oblique|regular|light|medium|semibold|black|heavy|thin)$",
                    "",
                    path.stem,
                )
                key = _norm_font_name(stem)
                if key:
                    available.add(key)
    except Exception:
        pass
    return available


def _pptx_preflight(in_file: Path, session_id: str) -> dict:
    """Cheap, non-mutating sanity check of a PPTD project before kimi_pptd runs.

    Relative image ``src`` values are resolved by the runtime against the
    project directory (the .pptd's folder). This reports the two failures that
    otherwise surface only as confusing checker/render errors: a src that was
    written relative to the workspace root, and a font family that is neither
    installed nor bundled with the runtime.
    """
    project_dir = in_file.parent
    session_root = in_file.parents[0]
    if in_file.suffix.lower() != ".pptd":
        # Reverse conversion (.pptx -> .pptd) and screenshots of .pptx inputs
        # have no PPTD project to inspect; skip the binary read.
        return {"skipped": "input is not a .pptd project"}
    if in_file.is_symlink() or not in_file.is_file():
        return {"skipped": "input is not a regular file"}
    # Walk up to the session workspace root reliably: resolve_workspace_path has
    # already guaranteed the input lives under WORKSPACE_ROOT/<session>/.
    try:
        rel_parts = in_file.resolve().relative_to(WORKSPACE_ROOT.resolve()).parts
        if rel_parts:
            session_root = WORKSPACE_ROOT.joinpath(rel_parts[0])
    except Exception:
        pass

    project_files = [in_file]
    try:
        for candidate in sorted(project_dir.rglob("*.page"))[:200]:
            try:
                if candidate.is_symlink() or not candidate.is_file():
                    continue
            except OSError:
                continue
            project_files.append(candidate)
    except Exception:
        pass

    # Read once, under the session uid (the Flask worker is root): a session
    # controls these paths, so never follow symlinks or block on FIFOs, and cap
    # the size. Reusing the texts also avoids reading every file twice.
    texts: dict = {}
    with as_session_uid(session_id):
        for path in project_files:
            try:
                if path.is_symlink() or not path.is_file() or path.stat().st_size > 2_000_000:
                    continue
                texts[path] = path.read_text(encoding="utf-8", errors="replace")
            except OSError:
                continue

    path_warnings: list = []
    font_warnings: list = []
    missing_assets: list = []
    requested_fonts: set = set()

    for path, text in texts.items():
        location = str(path.relative_to(project_dir)) if path != in_file else in_file.name
        for match in _PPTD_SRC_RE.finditer(text):
            value = match.group("value").strip().strip("'\"")
            if not value or value.startswith(("http://", "https://", "data:")):
                continue
            candidate = Path(value)
            if candidate.is_absolute():
                if not candidate.exists():
                    missing_assets.append(f"{location}: {value}")
                continue
            if (project_dir / candidate).exists():
                continue
            workspace_candidate = session_root / candidate
            if workspace_candidate.exists():
                fixed = os.path.relpath(str(workspace_candidate), str(project_dir)).replace(os.sep, "/")
                path_warnings.append(
                    f"{location}: src '{value}' resolves relative to the project folder, "
                    f"not the workspace root. Use '{fixed}' or the absolute path."
                )
            else:
                missing_assets.append(f"{location}: {value}")

    available = _pptd_available_fonts()
    generic_families = {
        "sans-serif", "serif", "monospace", "cursive", "fantasy",
        "system-ui", "ui-sans-serif", "ui-serif", "ui-monospace",
    }
    for text in texts.values():
        for match in _PPTD_FONT_RE.finditer(text):
            # Cut inline-CSS declarations and YAML trailing comments, then
            # strip the quotes around a double/single-quoted family name.
            value = re.split(r"[;}]", match.group("value"), maxsplit=1)[0]
            value = re.split(r"\s+#", value, maxsplit=1)[0]
            for family in value.split(","):
                family = family.strip().strip("'\"")
                if family and not family.startswith("$") and family.lower() not in generic_families:
                    requested_fonts.add(family)

    if available:
        for family in sorted(requested_fonts):
            key = _norm_font_name(family)
            if key and key not in available:
                font_warnings.append(
                    f"font '{family}' has no bundled or installed match; "
                    "the renderer will fall back and may overflow the text box."
                )

    renderer_fonts_dir = _session_home(session_id) / ".local" / "share" / "fonts" / "pptd"
    try:
        renderer_fonts = sum(
            1
            for entry in renderer_fonts_dir.iterdir()
            if entry.suffix.lower() in (".ttf", ".otf", ".ttc") and entry.is_file()
        )
    except OSError:
        renderer_fonts = 0

    return {
        "project_dir": str(project_dir),
        "checked_files": len(texts),
        "requested_fonts": sorted(requested_fonts),
        "renderer_fonts": renderer_fonts,
        "path_warnings": path_warnings[:20],
        "missing_assets": missing_assets[:20],
        "font_warnings": font_warnings[:20],
    }


def _build_pptx_result(
    session_id: str,
    action: str,
    in_file: Path,
    out_file: Optional[Path],
    jr: dict,
    duration_ms: int,
) -> dict[str, Any]:
    """Assemble the structured kimi_pptd result record from the raw run journal.

    A non-zero exit code (or a timeout) is NOT turned into an HTTP error here:
    the caller (the orchestrator) reads ``exit_code``/``timed_out`` from the
    structured result, and — crucially — the ``stdout``/``stderr`` stay attached
    so the UI shows the checker/render logs instead of an opaque failure.
    """
    stdout = jr.get("stdout", "") or ""
    stderr = jr.get("stderr", "") or ""
    result: dict[str, Any] = {
        "action": action,
        "exit_code": jr["exit_code"],
        "stdout": stdout[-MAX_OUTPUT_SIZE:] if len(stdout) > MAX_OUTPUT_SIZE else stdout,
        "stderr": stderr[-MAX_OUTPUT_SIZE:] if len(stderr) > MAX_OUTPUT_SIZE else stderr,
        "duration_ms": duration_ms,
    }
    if jr.get("timed_out"):
        result["timed_out"] = True
        result["error"] = jr.get("error") or f"kimi_pptd {action} timed out"

    session_workspace = (WORKSPACE_ROOT / session_id).resolve()
    if out_file is not None:
        with as_session_uid(session_id):
            if not out_file.exists():
                out_exists = False
                out_is_file = False
                out_size = 0
                rel_files: list[str] = []
            else:
                out_exists = True
                out_is_file = out_file.is_file()
                out_size = out_file.stat().st_size if out_is_file else 0
                rel_files = []
                if action == "screenshot":
                    for child in sorted(out_file.iterdir()):
                        if child.is_file() and child.suffix.lower() in (".png", ".jpg", ".jpeg", ".webp"):
                            try:
                                rel_files.append(str(child.relative_to(session_workspace)))
                            except ValueError:
                                rel_files.append(child.name)
        if out_exists:
            if out_is_file:
                result["output_path"] = str(out_file)
                result["size"] = out_size
            elif action == "screenshot":
                result["output_dir"] = str(out_file)
                result["images"] = rel_files
            else:
                result["output_dir"] = str(out_file)
    try:
        result["preflight"] = _pptx_preflight(in_file, session_id)
    except Exception as exc:  # never let a cosmetic check break a render
        result["preflight"] = {"error": f"preflight skipped: {exc}"}
    return result


_PPTD_VENV_PYTHON = Path("/opt/pptd-venv/bin/python")


def _pptx_argv(
    binary: Path, action: str, in_file: Path, argv_tail: list[str], py_module: bool = False
) -> list[str]:
    """Build the argv for a kimi_pptd run.

    For ``check`` (``py_module``) the command is
    ``<venv-python> -m kimi_pptd <action> <input> ...``; otherwise it is the
    compiled binary ``<binary> <action> <input> ...``.
    """
    if py_module:
        return [str(binary), "-m", "kimi_pptd", action, str(in_file)] + argv_tail
    return [str(binary), action, str(in_file)] + argv_tail


def _ensure_renderer_fonts(session_id: str, home: Optional[Path] = None) -> None:
    """Make the PPTD runtime fonts visible to LibreOffice/fontconfig.

    The checker measures with the bundled TTFs, but ``convert``/``screenshot``
    shell out to LibreOffice, which resolves fonts through fontconfig. Without
    this, decks using Liter/Oranienbaum render in a substitute face and both
    the visual QA and the final PPTX disagree with the checker. The session
    HOME is alloc-owned and fontconfig scans ``$XDG_DATA_HOME/fonts``, so
    per-file symlinks are cheap, per-session, and leave system fonts intact.

    ``home`` overrides the target home; the PPTX run points HOME at a throwaway
    LibreOffice profile (see :func:`_new_libreoffice_profile`), so the same
    links must be recreated under that profile for the renderer to see them.
    """
    source = PPTX_RUNTIME_FONTS
    try:
        if not source.is_dir():
            return
        home_root = home if home is not None else _session_home(session_id)
        target = home_root / ".local" / "share" / "fonts" / "pptd"
        with as_session_uid(session_id):
            target.mkdir(parents=True, exist_ok=True)
            for font in source.iterdir():
                if font.suffix.lower() not in (".ttf", ".otf", ".ttc"):
                    continue
                link = target / font.name
                if link.is_symlink() or link.exists():
                    continue
                try:
                    os.symlink(str(font), str(link))
                except OSError as exc:
                    logger.warning("[pptx] could not link font %s: %s", font.name, exc)
    except Exception as exc:  # never let a cosmetic setup break the render
        logger.warning("[pptx] renderer font setup failed: %s", exc)


def _prepare_pptx_run(
    session_id: str,
    action: str,
    input_path: str,
    output_path: str,
    pages: str,
) -> tuple[Path, Optional[Path], Path, Path, list[str], str, bool, Optional[Path]]:
    """Validate + resolve paths and build the argv/env for a kimi_pptd run.

    Returns ``(in_file, out_file, binary, runtime_dir, argv_tail, env,
    py_module, lo_profile)``. ``lo_profile`` is the throwaway LibreOffice
    profile dir the caller must delete after the run (``None`` for ``check``,
    which never touches LibreOffice). Raises ``ValueError`` for client-side
    input errors (bad paths), and bubbles up ``FileNotFoundError`` if the
    kimi_pptd binary is unavailable. Split out so both the JSON and streaming
    routes share identical preparation."""
    if action not in ("check", "convert", "screenshot"):
        raise ValueError("Invalid 'action'; must be one of check, convert, screenshot")
    if not input_path:
        raise ValueError("Missing 'input_path'")

    ensure_session_dirs(session_id)
    _ensure_renderer_fonts(session_id)
    in_file = resolve_workspace_path(session_id, input_path)
    # Re-assert alloc ownership of the input (+ its parents) and the output
    # path BEFORE the alloc-uid block. Host-created / uploaded entries on the
    # shared bind-mount would otherwise be untraversable by the dropped uid
    # (PermissionError -> HTML 500). Runs as root, idempotent, no-op if absent.
    _fix_alloc_ownership(session_id, input_path)
    if output_path:
        _fix_alloc_ownership(session_id, output_path)

    out_file: Optional[Path] = None
    with as_session_uid(session_id):
        if not in_file.exists():
            raise FileNotFoundError(f"Input file not found: {input_path}")
        if output_path:
            out_file = resolve_workspace_path(session_id, output_path)
            out_file.parent.mkdir(parents=True, exist_ok=True)
            if action == "screenshot" or output_path.endswith("/"):
                out_file.mkdir(parents=True, exist_ok=True)

    binary, runtime_dir = _resolve_kimi_pptd(
        needs_certifi=action in ("convert", "screenshot")
    )

    # `check` runs the reconstructed, human-readable Python implementation shipped
    # under scripts/runtime/py/ in a dedicated venv; `convert`/`screenshot` keep
    # using the compiled binary. Falls back to the binary when the venv or the
    # Python package is not present, so this is safe to ship ahead of the image.
    py_module = False
    if action == "check":
        if (runtime_dir / "py" / "kimi_pptd.py").exists() and _PPTD_VENV_PYTHON.exists():
            binary = _PPTD_VENV_PYTHON
            py_module = True

    argv_tail: list[str] = []
    if action in ("convert", "screenshot") and out_file is not None:
        argv_tail += ["-o", str(out_file)]
    if action == "screenshot" and pages:
        argv_tail += ["-p", str(pages)]

    env = _alloc_run_env(session_id, base=os.environ.copy())
    if py_module:
        env["PYTHONPATH"] = str(runtime_dir / "py") + os.pathsep + env.get("PYTHONPATH", "")
        env["PYTHONDONTWRITEBYTECODE"] = "1"
    env["PYTHONUTF8"] = "1"
    env.setdefault("LC_ALL", "C.UTF-8")
    env.setdefault("LANG", "C.UTF-8")
    env["LD_LIBRARY_PATH"] = (
        str(runtime_dir) + os.pathsep + env.get("LD_LIBRARY_PATH", "")
    )

    # `convert`/`screenshot` spawn LibreOffice, which resolves its user
    # installation from HOME. Give each invocation a private profile so
    # concurrent renders cannot race on the same locked default profile (the
    # "User installation could not be completed" fatal error). The fonts must
    # be linked into that profile too, since fontconfig scans $XDG_DATA_HOME.
    lo_profile: Optional[Path] = None
    if action in ("convert", "screenshot"):
        try:
            lo_profile = _new_libreoffice_profile(session_id)
            _ensure_renderer_fonts(session_id, home=lo_profile)
        except Exception as exc:  # e.g. tmpfs full — keep the old behavior
            logger.warning(
                "[pptx] private LibreOffice profile unavailable (%s); "
                "falling back to the session home", exc,
            )
            if lo_profile is not None:
                shutil.rmtree(lo_profile, ignore_errors=True)
            lo_profile = None
        else:
            env["HOME"] = str(lo_profile)
            env["XDG_CONFIG_HOME"] = str(lo_profile / ".config")
            env["XDG_CACHE_HOME"] = str(lo_profile / ".cache")
            env["XDG_DATA_HOME"] = str(lo_profile / ".local" / "share")

    return in_file, out_file, binary, runtime_dir, argv_tail, env, py_module, lo_profile


@app.route("/pptx/run", methods=["POST"])
def pptx_run() -> Response:
    """Run a kimi_pptd subcommand (check | convert | screenshot) on a
    workspace file. This is the PPTD skill's execution backend."""
    data = request.get_json(force=True) or {}
    session_id = data.get("session_id", "default")
    action = (data.get("action") or "").strip()
    input_path = data.get("input_path", "")
    output_path = data.get("output_path", "")
    pages = data.get("pages", "")

    try:
        in_file, _out_file, binary, _runtime_dir, argv_tail, env, py_module, lo_profile = _prepare_pptx_run(
            session_id, action, input_path, output_path, pages
        )
    except ValueError as e:
        return make_error(str(e), 400)
    except FileNotFoundError as e:
        status = 404 if str(e).startswith("Input file not found") else 500
        return make_error(str(e), status)

    argv = _pptx_argv(binary, action, in_file, argv_tail, py_module)
    env_overrides = None
    if lo_profile is not None:
        env_overrides = {
            k: env[k]
            for k in (
                "HOME",
                "XDG_CONFIG_HOME",
                "XDG_CACHE_HOME",
                "XDG_DATA_HOME",
            )
            if k in env
        }
    start = time.time()
    try:
        jr = _run_as_alloc(
            session_id,
            argv,
            env,
            str(in_file.parent),
            300,
            isolation_env_overrides=env_overrides,
        )
        duration_ms = int((time.time() - start) * 1000)
        result = _build_pptx_result(session_id, action, in_file, _out_file, jr, duration_ms)
        # Non-zero exit / timeout are returned as a structured success (HTTP 200)
        # so the orchestrator keeps stdout/stderr and surfaces them in the UI
        # instead of losing them in an error envelope.
        return make_success(result)
    except subprocess.TimeoutExpired:
        result = {
            "action": action, "exit_code": -1, "stdout": "", "stderr": "",
            "duration_ms": int((time.time() - start) * 1000),
            "timed_out": True, "error": f"kimi_pptd {action} timed out",
        }
        return make_success(result)
    except Exception as e:  # pragma: no cover
        logger.exception("pptx_run error")
        return make_error(f"kimi_pptd {action} error: {e}", 500)
    finally:
        if lo_profile is not None:
            shutil.rmtree(lo_profile, ignore_errors=True)


@app.route("/pptx/run/stream", methods=["POST"])
def pptx_run_stream():
    """Stream kimi_pptd output live as newline-delimited JSON, matching the
    ``/exec/python/stream`` protocol so the orchestrator can attach the same
    chunk-forwarding callback:

      {"t":"stdout","s":"..."} / {"t":"stderr","s":"..."}  — live chunks
      {"t":"result", ...}                                   — final result record

    A non-zero exit / timeout is delivered as a ``result`` record (never an HTTP
    error) so the streamed logs are not truncated before the client sees them.
    """
    data = request.get_json(force=True) or {}
    session_id = data.get("session_id", "default")
    action = (data.get("action") or "").strip()
    input_path = data.get("input_path", "")
    output_path = data.get("output_path", "")
    pages = data.get("pages", "")

    try:
        in_file, _out_file, binary, _runtime_dir, argv_tail, env, py_module, lo_profile = _prepare_pptx_run(
            session_id, action, input_path, output_path, pages
        )
    except ValueError as e:
        return make_error(str(e), 400)
    except FileNotFoundError as e:
        status = 404 if str(e).startswith("Input file not found") else 500
        return make_error(str(e), status)

    argv = _pptx_argv(binary, action, in_file, argv_tail, py_module)
    env_overrides = None
    if lo_profile is not None:
        env_overrides = {
            k: env[k]
            for k in (
                "HOME",
                "XDG_CONFIG_HOME",
                "XDG_CACHE_HOME",
                "XDG_DATA_HOME",
            )
            if k in env
        }

    def generate():
        import queue as _q
        import threading as _t

        out_q: "_q.Queue" = _q.Queue()

        def worker():
            start = time.time()
            try:
                def cb(stream, text):
                    out_q.put({"t": stream, "s": text})
                jr = _run_as_alloc(
                    session_id,
                    argv,
                    env,
                    str(in_file.parent),
                    300,
                    on_chunk=cb,
                    isolation_env_overrides=env_overrides,
                )
                duration_ms = int((time.time() - start) * 1000)
                result = _build_pptx_result(session_id, action, in_file, _out_file, jr, duration_ms)
                out_q.put({"t": "result", "data": result})
            except subprocess.TimeoutExpired:
                out_q.put({"t": "result", "data": {
                    "action": action, "exit_code": -1, "stdout": "", "stderr": "",
                    "duration_ms": int((time.time() - start) * 1000),
                    "timed_out": True, "error": f"kimi_pptd {action} timed out",
                }})
            except Exception as e:  # pragma: no cover
                logger.exception("pptx_run_stream error")
                out_q.put({"t": "result", "data": {
                    "action": action, "exit_code": -1, "stdout": "", "stderr": "",
                    "duration_ms": int((time.time() - start) * 1000),
                    "error": f"kimi_pptd {action} error: {e}",
                }})
            finally:
                if lo_profile is not None:
                    shutil.rmtree(lo_profile, ignore_errors=True)

        th = _t.Thread(target=worker, daemon=True)
        th.start()
        gen_start = time.time()
        # Overall guard slightly above the worker's 300s exec timeout so the
        # generator can never loop forever, but is allowed to wait well past a
        # single silent window. The previous code used ``out_q.get(timeout=330)``
        # which raised an uncaught ``queue.Empty`` whenever kimi_pptd stayed
        # silent for 330s (a long render/check with no stdout line and the
        # result not yet produced). That exception escaped the WSGI generator,
        # Flask returned an HTML 500 page, and the app surfaced it as
        # "sandbox 500 (non-JSON response)" — breaking pptx_check/pptx_render.
        # Now we swallow the per-window Empty and keep waiting for the worker's
        # result record (which is always emitted, even on timeout/error).
        overall_deadline = gen_start + 330
        try:
            while True:
                now = time.time()
                remaining = overall_deadline - now
                if remaining <= 0:
                    # Safety net: the worker should already have emitted a
                    # result by now (its exec timeout is 300s). If it somehow
                    # didn't, emit a timeout result instead of crashing.
                    yield json.dumps({"t": "result", "data": {
                        "action": action, "exit_code": -1, "stdout": "", "stderr": "",
                        "duration_ms": int((time.time() - gen_start) * 1000),
                        "timed_out": True,
                        "error": f"kimi_pptd {action} stream timed out",
                    }}) + "\n"
                    break
                try:
                    item = out_q.get(timeout=min(remaining, 30))
                except _q.Empty:
                    # No item within this window: keep waiting for the worker
                    # (which has its own 300s exec timeout) rather than dying
                    # with an unhandled queue.Empty -> HTML 500.
                    if not th.is_alive():
                        # Worker exited without producing a usable item — stop.
                        yield json.dumps({"t": "result", "data": {
                            "action": action, "exit_code": -1, "stdout": "", "stderr": "",
                            "duration_ms": int((time.time() - gen_start) * 1000),
                            "error": f"kimi_pptd {action} worker exited unexpectedly",
                        }}) + "\n"
                        break
                    continue
                yield json.dumps(item) + "\n"
                if item.get("t") == "result":
                    break
        finally:
            th.join(timeout=0)

    return Response(generate(), mimetype="application/x-ndjson")


# ═══════════════════════════════════════════════════════════════════════════════
# Conversions
# ═══════════════════════════════════════════════════════════════════════════════

@app.route("/convert/html-to-pdf", methods=["POST"])
def convert_html_to_pdf() -> Response:
    data = request.get_json(force=True) or {}
    input_path = data.get("input_path", "")
    output_path = data.get("output_path", "")
    options = data.get("options", {})
    session_id = data.get("session_id", "default")

    if not input_path or not output_path:
        return make_error("Missing input_path or output_path", 400)

    ensure_session_dirs(session_id)
    _fix_alloc_ownership(session_id, input_path)
    _fix_alloc_ownership(session_id, output_path)
    try:
        in_file = resolve_workspace_path(session_id, input_path)
        out_file = resolve_workspace_path(session_id, output_path)
    except ValueError:
        return make_error("Invalid path", 400)

    with as_session_uid(session_id):
        if not in_file.exists():
            return make_error("Input HTML file not found", 404)
        out_file.parent.mkdir(parents=True, exist_ok=True)

    # Use the Python Playwright-based converter. The image ships only the
    # Python `playwright` package (pip) + its browsers at
    # $PLAYWRIGHT_BROWSERS_PATH; the Node `playwright` npm module is not
    # installed, so the old node html_to_pdf.js failed with MODULE_NOT_FOUND.
    script_path = Path("/app/scripts/html_to_pdf.py")
    if not script_path.exists():
        return make_error("html_to_pdf.py script not found", 500)

    cmd = [
        sys.executable, str(script_path),
        str(in_file), str(out_file),
        json.dumps(options),
    ]

    start = time.time()
    try:
        env = _alloc_run_env(session_id)
        jr = _run_as_alloc(session_id, cmd, env, str(in_file.parent), 120)
        duration_ms = int((time.time() - start) * 1000)

        if jr.get("timed_out"):
            return _capture_failure("PDF conversion timed out", jr)
        if jr["exit_code"] != 0:
            return _capture_failure("PDF conversion failed", jr)

        with as_session_uid(session_id):
            if not out_file.exists():
                return make_error("PDF was not generated", 500)
            size = out_file.stat().st_size

        parsed = _json_from_line_stream(jr.get("stdout") or "")
        payload: dict[str, Any] = {
            "output_path": str(out_file),
            "size": size,
            "duration_ms": duration_ms,
        }
        if parsed:
            # html_to_pdf.py prints one envelope object:
            #   {"success": true, "output_path": ..., "size": ..., "audit": {...}}
            # The audit must be the INNER object. Assigning the envelope here
            # (the old bug) made the client read `audit.pages` as undefined and
            # report "OK (undefined pages)".
            audit = parsed.get("audit") if isinstance(parsed.get("audit"), dict) else parsed
            if not isinstance(audit, dict):
                audit = {"ok": False, "issues": [], "error": "converter returned no usable audit"}
            # Guarantee a numeric page count even when an older converter or a
            # skipped audit omitted it: the file exists, so measure it.
            pages = audit.get("pages")
            if not isinstance(pages, int) or pages <= 0:
                try:
                    from pypdf import PdfReader  # type: ignore
                    with as_session_uid(session_id):
                        audit["pages"] = len(PdfReader(str(out_file)).pages)
                except Exception as page_exc:
                    audit["pages"] = 0
                    audit["ok"] = False
                    audit["error"] = f"audit page count unavailable: {page_exc}"
            payload["audit"] = audit
            # The converter also reports whether Paged.js actually ran and
            # whether metadata was applied; forward them instead of dropping
            # the fields the tool schema and PDF skill document.
            for key in ("pagedjs", "metadata_applied", "metadata_note"):
                if key in parsed:
                    payload[key] = parsed[key]
        return make_success(payload)
    except subprocess.TimeoutExpired:
        return make_error("PDF conversion timed out", 504)
    except Exception as e:
        return make_error(f"PDF conversion error: {e}", 500)


@app.route("/inspect/pdf", methods=["POST"])
def inspect_pdf() -> Response:
    """Deterministic layout audit of a PDF (optionally rasterizing flagged pages).

    Returns ``{ok, pages, page_size, issues[], stats[], geometry[], previews[]}``.
    No vision model is involved: blank/near-empty pages, text/graphic overflow,
    footer collisions, overlapping text, column imbalance, orphaned headings,
    bottom gaps and tiny text are detected from the PDF itself, so the agent
    only needs image_analyze for genuinely visual/aesthetic doubts.
    """
    data = request.get_json(force=True) or {}
    input_path = data.get("input_path", "")
    session_id = data.get("session_id", "default")
    pages = str(data.get("pages", "") or "")
    render = bool(data.get("render", False))
    dpi = int(data.get("dpi", 100) or 100)

    if not input_path:
        return make_error("Missing 'input_path' field", 400)

    ensure_session_dirs(session_id)
    _fix_alloc_ownership(session_id, input_path)
    try:
        in_file = resolve_workspace_path(session_id, input_path)
        workspace = resolve_workspace_path(session_id)
    except ValueError:
        return make_error("Invalid path", 400)
    if not in_file.exists():
        return make_error("PDF file not found", 404)

    script_path = Path("/app/scripts/pdf_audit.py")
    if not script_path.exists():
        return make_error("pdf_audit.py script not found", 500)

    options = {"pages": pages, "render": render, "dpi": dpi}
    cmd = [sys.executable, str(script_path), str(in_file), json.dumps(options)]
    start = time.time()
    try:
        env = _alloc_run_env(session_id)
        jr = _run_as_alloc(session_id, cmd, env, str(workspace), 180)
        duration_ms = int((time.time() - start) * 1000)
        if jr.get("timed_out"):
            return _capture_failure("PDF audit timed out", jr)
        if jr["exit_code"] != 0:
            return _capture_failure("PDF audit failed", jr)
        audit = _json_from_line_stream(jr.get("stdout") or "")
        if audit is None:
            return make_error("PDF audit produced no result", 500)
        return make_success({
            "output_path": str(in_file),
            "duration_ms": duration_ms,
            "audit": audit,
        })
    except Exception as e:
        return make_error(f"PDF audit error: {e}", 500)


@app.route("/convert/docx-to-pdf", methods=["POST"])
def convert_docx_to_pdf() -> Response:
    data = request.get_json(force=True) or {}
    input_path = data.get("input_path", "")
    output_path = data.get("output_path", "")
    session_id = data.get("session_id", "default")

    if not input_path or not output_path:
        return make_error("Missing input_path or output_path", 400)

    ensure_session_dirs(session_id)
    _fix_alloc_ownership(session_id, input_path)
    _fix_alloc_ownership(session_id, output_path)
    try:
        in_file = resolve_workspace_path(session_id, input_path)
        out_file = resolve_workspace_path(session_id, output_path)
    except ValueError:
        return make_error("Invalid path", 400)

    with as_session_uid(session_id):
        if not in_file.exists():
            return make_error("Input DOCX file not found", 404)
        out_file.parent.mkdir(parents=True, exist_ok=True)

    # Use LibreOffice headless conversion. HOME points at a per-session
    # alloc-owned .home so LibreOffice/dconf can write their profile caches
    # (shared /tmp was the cause of the dconf "Permission denied" fatal error).
    # -env:UserInstallation points LO at a throwaway profile on the container
    # tmpfs instead of the default per-HOME one: a single shared installation is
    # locked per run, so concurrent conversions race and die with "User
    # installation could not be completed" (the same failure a half-created or
    # root-owned default profile causes on the workspace bind-mount).
    out_dir = out_file.parent
    env = _alloc_run_env(session_id)

    start = time.time()
    try:
        with _libreoffice_profile(session_id) as profile:
            cmd = [
                "libreoffice",
                "--headless",
                "--nologo",
                "-env:UserInstallation=file://" + str(profile),
                "--convert-to", "pdf",
                "--outdir", str(out_dir),
                str(in_file),
            ]
            jr = _run_as_alloc(session_id, cmd, env, str(in_file.parent), 120)
        duration_ms = int((time.time() - start) * 1000)

        with as_session_uid(session_id):
            expected_output = out_dir / (in_file.stem + ".pdf")
            if expected_output.exists() and expected_output != out_file:
                expected_output.rename(out_file)

        if jr.get("timed_out"):
            return _capture_failure("DOCX to PDF conversion timed out", jr)
        with as_session_uid(session_id):
            if not out_file.exists():
                return _capture_failure("LibreOffice conversion failed", jr)
            size = out_file.stat().st_size

        return make_success({
            "output_path": str(out_file),
            "size": size,
            "duration_ms": duration_ms,
        })
    except subprocess.TimeoutExpired:
        return make_error("DOCX to PDF conversion timed out", 504)
    except Exception as e:
        return make_error(f"Conversion error: {e}", 500)


# ═══════════════════════════════════════════════════════════════════════════════
# OCR (PP-OCRv6_medium via paddleocr / transformers)
# ═══════════════════════════════════════════════════════════════════════════════

@app.route("/ocr/status", methods=["GET"])
def ocr_status() -> Response:
    """Report OCR engine readiness (active = models downloaded + server live).

    The app queries this to decide whether to expose the OCR tool to the agent,
    so it must be cheap and never crash even if the engine was never set up.
    """
    try:
        return jsonify(ocr_engine.get_status())
    except Exception as e:  # pragma: no cover
        logger.exception("ocr_status error")
        return jsonify({
            "active": False, "ready": False, "state": "unknown",
            "message": f"status check failed: {e}", "errors": [str(e)],
        })


@app.route("/ocr", methods=["POST"])
def ocr_run() -> Response:
    """Run an OCR task on a workspace image or PDF.

    Body: { session_id, input_path, task } where task is one of
    ocr | spotting. Runs as root (it must resolve session files and talk to the
    shared root-owned OCR server); the extracted text is returned to the agent.
    """
    data = request.get_json(force=True) or {}
    session_id = data.get("session_id", "default")
    input_path = (data.get("input_path") or "").strip()
    task = (data.get("task") or "ocr").strip()

    if task not in ocr_engine.VALID_TASKS:
        return make_error(
            f"Invalid 'task'; must be one of {', '.join(ocr_engine.VALID_TASKS)}", 400
        )
    if not input_path:
        return make_error("Missing 'input_path'", 400)

    ensure_session_dirs(session_id)
    try:
        in_file = resolve_workspace_path(session_id, input_path)
    except ValueError:
        return make_error("Invalid input_path", 400)
    if not in_file.exists():
        return make_error(f"Input file not found: {input_path}", 404)

    start = time.time()
    try:
        res = ocr_engine.handle_ocr(str(in_file), task)
        res["duration_ms"] = int((time.time() - start) * 1000)
        return make_success(res)
    except ocr_engine.OcrUnavailable as e:
        # 503 so the app can surface "OCR not ready" distinctly from a bad request.
        return make_error(str(e), 503)
    except Exception as e:  # pragma: no cover
        logger.exception("ocr_run error")
        return make_error(f"OCR error: {e}", 500)


# ═══════════════════════════════════════════════════════════════════════════════
# Audio (speech-to-text via faster-whisper) + Video prep (ffmpeg + whisper)
# ═══════════════════════════════════════════════════════════════════════════════

@app.route("/whisper/status", methods=["GET"])
def whisper_status() -> Response:
    """Report the faster-whisper engine readiness (active = model loaded + server live).

    Like /ocr/status, this is polled by the app to decide whether to advertise
    the audio_analyze / video_analyze tools, so it must be cheap + crash-proof.
    """
    try:
        return jsonify(audio_engine.get_status())
    except Exception as e:  # pragma: no cover
        logger.exception("whisper_status error")
        return jsonify({
            "active": False, "ready": False, "state": "unknown",
            "message": f"status check failed: {e}", "errors": [str(e)],
        })


@app.route("/audio/transcribe", methods=["POST"])
def audio_transcribe() -> Response:
    """Transcribe a workspace audio/video file with faster-whisper.

    Body: { session_id, input_path, model?, language?, beam_size?,
            vad_filter?, word_timestamps? }
    Runs as root (it must resolve session files + talk to the shared root-owned
    whisper server); returns the transcript + per-segment timestamps.
    """
    data = request.get_json(force=True) or {}
    session_id = data.get("session_id", "default")
    input_path = (data.get("input_path") or "").strip()
    model_size = (data.get("model") or "").strip() or None
    language = str(data.get("language") or "auto").strip() or "auto"
    beam_size = data.get("beam_size")  # int|None (sentinel -1 = use default)
    vad_filter = data.get("vad_filter")  # bool|None
    word_ts = bool(data.get("word_timestamps", False))

    if not input_path:
        return make_error("Missing 'input_path'", 400)

    ensure_session_dirs(session_id)
    try:
        in_file = resolve_workspace_path(session_id, input_path)
    except ValueError:
        return make_error("Invalid input_path", 400)
    if not in_file.exists():
        return make_error(f"Input file not found: {input_path}", 404)

    start = time.time()
    try:
        res = audio_engine.handle_transcribe(
            str(in_file),
            model_size=model_size,
            language=language,
            beam_size=None if beam_size in (None, -1, "") else int(beam_size),
            vad_filter=None if vad_filter in (None, -1) else bool(vad_filter),
            word_timestamps=word_ts,
        )
        res["duration_ms"] = int((time.time() - start) * 1000)
        return make_success(res)
    except audio_engine.AudioUnavailable as e:
        return make_error(str(e), 503)
    except Exception as e:  # pragma: no cover
        logger.exception("audio_transcribe error")
        return make_error(f"Audio transcription error: {e}", 500)


@app.route("/video/prepare", methods=["POST"])
def video_prepare() -> Response:
    """Probe + demux a video for the agent's video_analyze tool.

    For one video this, in a single sandbox call:
      1. probes duration + frame rate (ffprobe)
      2. extracts a 16kHz mono WAV audio track + transcribes it via the whisper
         engine (returns segments with [start,end] timestamps + full text)
      3. samples frames at the requested fps (or evenly to max_frames) into a
         session temp dir, returning their RELATIVE workspace paths + timestamps

    Frame extraction + audio decode run as root in this route (ffmpeg). The
    whisper transcription is proxied to the background whisper server over
    localhost HTTP (so CTranslate2 stays out of the gunicorn worker).

    The app then batches the returned frame paths into vision-model calls
    itself (it holds the provider API keys), pairing each batch with the audio
    transcript slice covering that time window for cross-modal context.

    Body:
      session_id, input_path, fps?, max_frames?, transcribe_audio? (bool),
      language?, model?, beam_size?, vad_filter?, include_full_audio?
    Returns:
      duration, fps_effective, frame_count, frame_paths[], frame_timestamps[],
      has_audio, transcript {segments[], text, language} | null
    """
    data = request.get_json(force=True) or {}
    session_id = data.get("session_id", "default")
    input_path = (data.get("input_path") or "").strip()
    fps_req = float(data.get("fps") or 1.0)
    max_frames = int(data.get("max_frames") or 0)  # 0 = use server default
    transcribe_audio = bool(data.get("transcribe_audio", True))
    include_full_audio = bool(data.get("include_full_audio", True))
    language = str(data.get("language") or "auto").strip() or "auto"
    model_size = (data.get("model") or "").strip() or None
    beam_size = data.get("beam_size")
    vad_filter = data.get("vad_filter")

    if not input_path:
        return make_error("Missing 'input_path'", 400)
    if fps_req <= 0:
        fps_req = 1.0

    # Server-side guard rails complement the app's own caps.
    SRV_MAX_FRAMES = int(os.environ.get("VIDEO_MAX_FRAMES", "120"))
    SRV_MAX_DURATION = int(os.environ.get("VIDEO_MAX_DURATION_SECONDS", "3600"))
    if max_frames <= 0 or max_frames > SRV_MAX_FRAMES:
        max_frames = SRV_MAX_FRAMES

    ensure_session_dirs(session_id)
    try:
        in_file = resolve_workspace_path(session_id, input_path)
    except ValueError:
        return make_error("Invalid input_path", 400)
    if not in_file.exists():
        return make_error(f"Input file not found: {input_path}", 404)

    if not shutil.which("ffmpeg") or not shutil.which("ffprobe"):
        return make_error("ffmpeg/ffprobe not available in the sandbox", 500)

    start = time.time()
    sw_in = str(in_file)
    duration = audio_engine._ffprobe_duration(sw_in)
    if duration <= 0:
        return make_error("Could not determine video duration via ffprobe", 400)
    if duration > SRV_MAX_DURATION:
        return make_error(
            f"Video is {duration:.0f}s long, exceeds the {SRV_MAX_DURATION}s cap. "
            f"Trim it first (e.g. with the shell tool + ffmpeg -t).", 400
        )

    # Decide the effective sampling fps. If fps*duration exceeds the frame
    # budget, switch to evenly-spaced sampling to the cap and report the
    # effective fps so the app can label frame timestamps honestly.
    requested_count = fps_req * duration
    if requested_count > max_frames:
        fps_eff = max_frames / duration
        even_sample = True
    else:
        fps_eff = fps_req
        even_sample = False

    frame_count = max(1, round(fps_eff * duration))
    # Never emit more than the cap even after rounding.
    if frame_count > max_frames:
        frame_count = max_frames

    # ── Frames ────────────────────────────────────────────────────────────
    # Frames land in a session temp dir so the app can read them back through
    # the normal /file/read path. Emitted as JPEG (small, vision-friendly).
    job_id = uuid.uuid4().hex[:12]
    frame_dir_rel = f"temp/video-frames-{job_id}"
    try:
        frame_dir = resolve_workspace_path(session_id, frame_dir_rel)
    except ValueError:
        return make_error("Could not resolve frame output dir", 500)
    frame_dir.mkdir(parents=True, exist_ok=True)
    frame_prefix = frame_dir / "frame"

    if even_sample:
        # Sample N evenly-spaced frames: use the select+vsync fps filter trick is
        # awkward for exact counts; instead ask ffmpeg for N frames with
        # -vf "fps=N/duration" which lands ~N frames.
        sel_fps = f"fps={frame_count}/{duration}"
        vf = [sel_fps]
    else:
        vf = [f"fps={fps_eff}"]

    frame_glob_pat = str(frame_prefix) + "_%05d.jpg"
    ffmpeg_frames_cmd = [
        shutil.which("ffmpeg"), "-nostdin", "-y",
        "-ss", "0", "-i", sw_in,
        "-frames:v", str(frame_count),
        "-vf", ",".join(vf),
        "-q:v", "3",
        frame_glob_pat,
    ]
    try:
        subprocess.run(ffmpeg_frames_cmd, check=True, capture_output=True, timeout=240)
    except subprocess.CalledProcessError as e:
        return make_error(
            f"ffmpeg frame extraction failed: "
            f"{(e.stderr or b'').decode('utf-8','ignore')[:300]}", 500
        )
    except subprocess.TimeoutExpired:
        return make_error("ffmpeg frame extraction timed out", 500)

    frames = sorted(frame_dir.glob("frame_*.jpg"))
    frame_count = len(frames)
    if frame_count == 0:
        return make_error("ffmpeg produced no frames (is the video readable / a video?)", 500)

    # Timestamp the sampled frames evenly across [0, duration].
    if frame_count == 1:
        timestamps = [0.0]
    else:
        step = duration / frame_count
        timestamps = [round(i * step, 2) for i in range(frame_count)]

    # Hand the frame dir to the session uid so the app's /file/read base64 path
    # (which drops to the alloc uid) can read the JPEGs back.
    _chown_alloc(frame_dir, session_id)
    try:
        auid, agid = alloc_ids(session_id)
        for child in frame_dir.iterdir():
            os.chown(child, auid, agid)
    except Exception:
        pass
    # Full chain (in case a parent dir is host-owned + 0700).
    _fix_alloc_ownership(session_id, frame_dir_rel)

    rel_paths = [f"{frame_dir_rel}/{p.name}" for p in frames]

    # ── Audio transcript ──────────────────────────────────────────────────
    transcript = None
    has_audio = audio_engine.has_audio_stream(sw_in) if transcribe_audio else False
    if transcribe_audio and has_audio:
        # The whisper server decodes + transcribes the original container in one
        # pass (it runs extract_audio internally), so we don't pre-extract here
        # — that would just double the ffmpeg work.
        try:
            transcript = audio_engine.handle_transcribe(
                sw_in,
                model_size=model_size,
                language=language,
                beam_size=None if beam_size in (None, -1, "") else int(beam_size),
                vad_filter=None if vad_filter in (None, -1) else bool(vad_filter),
                word_timestamps=False,
            )
        except audio_engine.AudioUnavailable as e:
            logger.warning(f"[video/prepare] whisper unavailable: {e}")
            transcript = {"error": str(e), "segments": [], "text": ""}
        except Exception as e:  # pragma: no cover
            logger.exception("[video/prepare] whisper error")
            transcript = {"error": f"transcription failed: {e}", "segments": [], "text": ""}

    if not include_full_audio and transcript and isinstance(transcript, dict):
        # Caller asked to keep the result light: drop the full text, keep the
        # segment timeline (the app uses it to slice per-batch context).
        transcript = {k: v for k, v in transcript.items() if k != "text"}

    return make_success({
        "input_path": input_path,
        "duration": round(duration, 2),
        "fps_requested": fps_req,
        "fps_effective": round(fps_eff, 4),
        "even_sample": even_sample,
        "frame_count": frame_count,
        "frame_paths": rel_paths,
        "frame_timestamps": timestamps,
        "transcribe_audio": transcribe_audio,
        "has_audio": has_audio,
        "transcript": transcript,
        "duration_ms": int((time.time() - start) * 1000),
    })


# ═══════════════════════════════════════════════════════════════════════════════
# Main
# ═══════════════════════════════════════════════════════════════════════════════

if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Chatinterface Agent Sandbox API")
    parser.add_argument("--port", type=int, default=8080)
    parser.add_argument("--host", type=str, default="0.0.0.0")
    args = parser.parse_args()

    logger.info(f"Starting sandbox server on {args.host}:{args.port}")
    # threaded=False is REQUIRED for per-session seteuid security: only one
    # request may manipulate the effective uid of this process at a time. Use
    # gunicorn --worker-class sync for production.
    app.run(host=args.host, port=args.port, threaded=False)
