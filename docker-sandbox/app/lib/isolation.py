"""
Per-session filesystem isolation.

Each agent session maps (deterministically, via SHA-256) to a distinct 32-bit
``alloc`` UID/GID in a private range. A session's workspace directory is owned
by its ``alloc`` uid with mode 0700, so only that uid (and the trusted root
server) can reach it. Code execution for a session runs as its ``alloc`` uid
(full privilege drop in the child), and the server accesses a session's files
by briefly switching its effective uid to that ``alloc`` uid.

Because the server itself is the only component switching uids, this is safe
under gunicorn's ``sync`` worker class (one request per worker at a time).
"""

import hashlib
import os
import stat
from contextlib import contextmanager
from pathlib import Path
from typing import Iterator, Optional

WORKSPACE_ROOT = Path(os.environ.get("SANDBOX_WORKSPACE", "/workspace"))
ALLOC_UID_MIN = 100000  # never collides with 0 (root)
_ISOLATION_MARKER_VERSION = "2"


def alloc_ids(session_id: str) -> tuple[int, int]:
    h = hashlib.sha256(("chatinterface-jail:" + session_id).encode()).digest()
    n = int.from_bytes(h[:4], "big") % 2_000_000_000
    uid = ALLOC_UID_MIN + n
    if uid == 0:
        uid += 1
    return uid, uid


def _session_dir(session_id: str) -> Path:
    return WORKSPACE_ROOT / session_id


def _lchown(path: Path, auid: int, agid: int) -> bool:
    try:
        os.lchown(path, auid, agid)
        return True
    except OSError:
        return False


def _set_mode(path: Path, mode: int) -> None:
    try:
        os.chmod(path, mode)
    except OSError:
        pass


def _own_dir(path: Path, st: os.stat_result, auid: int, agid: int,
             dir_mode: Optional[int]) -> None:
    owner_ok = st.st_uid == auid and st.st_gid == agid
    if not owner_ok:
        owner_ok = _lchown(path, auid, agid)
    if owner_ok and dir_mode is not None and stat.S_IMODE(st.st_mode) != dir_mode:
        _set_mode(path, dir_mode)


def _own_file(path: Path, st: os.stat_result, auid: int, agid: int,
              ensure_owner_rw: bool) -> None:
    owner_ok = st.st_uid == auid and st.st_gid == agid
    if not owner_ok:
        owner_ok = _lchown(path, auid, agid)
    if owner_ok and ensure_owner_rw:
        mode = stat.S_IMODE(st.st_mode)
        wanted = mode | 0o600
        if wanted != mode:
            _set_mode(path, wanted)


def repair_tree_ownership(
    session_id: str,
    root: Path,
    *,
    dir_mode: Optional[int] = 0o700,
    ensure_file_owner_rw: bool = True,
) -> None:
    """Recursively hand ownership of *root*'s tree to the session uid.

    Skip symlinks completely (never follow them, never chown their target).
    Directories get ``dir_mode`` when provided; regular files keep their exec
    bits and gain owner r/w when ``ensure_file_owner_rw`` is set. Best-effort:
    permission errors are ignored so non-root test runs and partially repaired
    trees do not break the request.
    """
    auid, agid = alloc_ids(session_id)
    root = Path(root)
    try:
        root_st = os.lstat(root)
    except OSError:
        return
    if stat.S_ISLNK(root_st.st_mode):
        return
    if not stat.S_ISDIR(root_st.st_mode):
        if stat.S_ISREG(root_st.st_mode):
            _own_file(root, root_st, auid, agid, ensure_file_owner_rw)
        return
    _own_dir(root, root_st, auid, agid, dir_mode)
    for cur, dirs, files in os.walk(root, topdown=True, followlinks=False):
        cur_p = Path(cur)
        kept_dirs: list[str] = []
        for name in dirs:
            p = cur_p / name
            try:
                st = os.lstat(p)
            except OSError:
                continue
            if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
                continue
            kept_dirs.append(name)
            _own_dir(p, st, auid, agid, dir_mode)
        dirs[:] = kept_dirs
        for name in files:
            p = cur_p / name
            try:
                st = os.lstat(p)
            except OSError:
                continue
            if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
                continue
            _own_file(p, st, auid, agid, ensure_file_owner_rw)


def _ensure_session_dir(session_id: str) -> Path:
    """Create the session root if needed and re-assert its alloc ownership."""
    session_dir = _session_dir(session_id)
    try:
        st = os.lstat(session_dir)
    except FileNotFoundError:
        try:
            session_dir.mkdir(parents=True, exist_ok=True)
            st = os.lstat(session_dir)
        except OSError:
            return session_dir
    except OSError:
        return session_dir
    if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
        try:
            session_dir.unlink()
            session_dir.mkdir(parents=True, exist_ok=True)
            st = os.lstat(session_dir)
        except OSError:
            return session_dir
    auid, agid = alloc_ids(session_id)
    _own_dir(session_dir, st, auid, agid, 0o700)
    return session_dir


def ensure_alloc_subdir(session_id: str, relative: str | Path) -> Path:
    """Create one relative directory chain inside the session, alloc-owned.

    Each component is created and re-owned 0700 as root; a symlink or file in
    the place of a directory is replaced rather than followed. Returns the
    final path (best-effort if a component cannot be created).
    """
    session_dir = _ensure_session_dir(session_id)
    auid, agid = alloc_ids(session_id)
    rel = Path(relative)
    if rel.is_absolute() or ".." in rel.parts:
        raise ValueError("relative path must stay inside the session directory")
    cur = session_dir
    for part in rel.parts:
        if part in ("", "."):
            continue
        cur = cur / part
        try:
            st = os.lstat(cur)
        except FileNotFoundError:
            try:
                cur.mkdir()
                st = os.lstat(cur)
            except OSError:
                return cur
        except OSError:
            return cur
        if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
            try:
                cur.unlink()
                cur.mkdir()
                st = os.lstat(cur)
            except OSError:
                return cur
        _own_dir(cur, st, auid, agid, 0o700)
    return cur


def session_home(session_id: str) -> Path:
    """A per-session private HOME for external-binary subprocesses.

    Owned by the session's alloc uid (mode 0700) so dropped child processes
    (LibreOffice/dotnet/node/python) can write their caches/profiles without
    touching the shared /tmp. The shared /tmp is a single tmpfs: if the root
    server or a probe ever created /tmp/.cache (root-owned, umask 077 -> mode
    0700), every alloc uid was blocked from it, which caused LibreOffice/dconf
    fatal errors ("unable to create directory '/tmp/.cache/dconf'"). A
    per-session HOME sidesteps that and keeps each session's caches isolated.

    Nested entries are repaired recursively: the app container's entrypoint may
    have chowned the bind-mounted workspace to its own uid, and legacy root
    probes created root-owned subtrees. Both must be handed back to the alloc
    uid or dotnet/NuGet sees a foreign-owned fixed-name mutex under
    ``$HOME/.dotnet``.
    """
    home = ensure_alloc_subdir(session_id, ".home")
    repair_tree_ownership(
        session_id, home, dir_mode=0o700, ensure_file_owner_rw=True
    )
    return home


def session_tmp_dir(session_id: str) -> Path:
    """A per-session TMPDIR for external-binary subprocesses.

    The shared /tmp is a single tmpfs shared by root and every session uid.
    Some toolchains create FIXED-NAME entries there and then require them to be
    owned by the calling uid. .NET is the concrete case: named mutexes are
    files under ``$TMPDIR/.dotnet/shm`` (NuGet's first-run migration runner takes
    a ``NuGet-Migrations`` mutex), so a ``dotnet --version`` health probe run as
    root creates ``/tmp/.dotnet/shm/NuGet-Migrations`` mode 0600 root-owned and
    EVERY later session build dies with

        System.IO.IOException: The system cannot open the device or file
        specified. : 'NuGet-Migrations'

    A per-session TMPDIR keeps those fixed-name entries inside the session's own
    uid-owned tree, so probes and sibling sessions can no longer poison them.
    Nested ownership is repaired recursively for the same reason as
    :func:`session_home`.
    """
    tmp = ensure_alloc_subdir(session_id, ".tmp")
    repair_tree_ownership(
        session_id, tmp, dir_mode=0o700, ensure_file_owner_rw=True
    )
    return tmp


def prepare_session(session_id: str) -> Path:
    """Create a session's dir tree owned by its alloc uid, mode 0700.

    Root-owned root permanence is assumed. This must run as root (chown).
    """
    session_dir = _ensure_session_dir(session_id)
    for sub in ("upload", "output", "temp"):
        ensure_alloc_subdir(session_id, sub)
    _set_mode(session_dir, 0o700)
    return session_dir


def _fix_tree_ownership(session_id: str) -> None:
    """Recursively hand the whole session tree back to its alloc uid."""
    repair_tree_ownership(
        session_id,
        _session_dir(session_id),
        dir_mode=0o700,
        ensure_file_owner_rw=True,
    )


def prepare_session_with_migration(session_id: str) -> Path:
    session_dir = _session_dir(session_id)
    auid, agid = alloc_ids(session_id)
    expected_marker = (
        f"{_ISOLATION_MARKER_VERSION}:{auid}:{agid}"
    )
    marker = session_dir / ".iso_migrated"

    needs_repair = True
    try:
        st = os.lstat(session_dir)
        if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
            needs_repair = True
        else:
            marker_value = ""
            try:
                marker_st = os.lstat(marker)
                if (
                    not stat.S_ISLNK(marker_st.st_mode)
                    and stat.S_ISREG(marker_st.st_mode)
                    and marker_st.st_uid == auid
                    and marker_st.st_gid == agid
                ):
                    marker_value = marker.read_text(encoding="utf-8").strip()
            except OSError:
                marker_value = ""
            needs_repair = (
                st.st_uid != auid
                or st.st_gid != agid
                or marker_value != expected_marker
            )
    except OSError:
        needs_repair = True

    if needs_repair:
        _fix_tree_ownership(session_id)
    session_dir = prepare_session(session_id)
    try:
        try:
            marker_st = os.lstat(marker)
            if (
                stat.S_ISLNK(marker_st.st_mode)
                or not stat.S_ISREG(marker_st.st_mode)
            ):
                marker.unlink()
        except FileNotFoundError:
            pass
        marker.write_text(expected_marker, encoding="utf-8")
        os.lchown(marker, auid, agid)
        marker.chmod(0o600)
    except OSError:
        pass
    return session_dir


def prepare_session_runtime(session_id: str) -> tuple[Path, Path]:
    """Create and own the HOME/TMPDIR and XDG/NuGet dirs a tool will write.

    Must run before launching any dropped subprocess so root-created parent
    dirs (e.g. ``.home/nuget``) are never left root-owned 0700.
    """
    home = session_home(session_id)
    tmp = session_tmp_dir(session_id)
    for rel in (
        ".home/.cache",
        ".home/.config",
        ".home/.local/share",
        ".home/nuget/packages",
        ".home/nuget/http-cache",
        ".home/nuget/scratch",
        ".home/.dotnet",
    ):
        ensure_alloc_subdir(session_id, rel)
    return home, tmp


@contextmanager
def as_session_uid(session_id: str) -> Iterator[None]:
    """Run a block of filesystem operations as the session's alloc uid.

    Files created inside the block are owned by ``alloc`` automatically, so
    user code (which runs as the same ``alloc`` uid) can read/modify them.
    Enclosing callers must not be multi-threaded per process (see module doc).
    """
    auid, agid = alloc_ids(session_id)
    saved_uid = os.geteuid()
    saved_gid = os.getegid()
    os.setegid(agid)
    os.seteuid(auid)
    try:
        yield
    finally:
        os.seteuid(saved_uid)
        os.setegid(saved_gid)


def drop_to_session(session_id: str):
    """preexec_fn target: full, irreversible drop to the session's alloc uid."""
    auid, agid = alloc_ids(session_id)

    def _drop():
        os.setgid(agid)
        try:
            os.setgroups([])
        except PermissionError:
            pass
        os.setuid(auid)
        os.umask(0o077)

    return _drop
