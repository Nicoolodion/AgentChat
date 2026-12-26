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
import logging
import os
import shutil
import stat
from contextlib import contextmanager
from pathlib import Path
from typing import Iterator, Optional

logger = logging.getLogger("isolation")

WORKSPACE_ROOT = Path(os.environ.get("SANDBOX_WORKSPACE", "/workspace"))
ALLOC_UID_MIN = 100000  # never collides with 0 (root)
_ISOLATION_MARKER_VERSION = "2"

# Environment variables owned by isolation. Their values are derived from the
# per-session alloc-owned tree and must never be inherited from stale persistent
# shell state or overlaid tool env. Keep this tuple in sync with
# shell_session.compute_env_delta / sandbox_server._alloc_run_env.
ISOLATION_ENV_KEYS = (
    "HOME",
    "TMPDIR",
    "TMP",
    "TEMP",
    "DOTNET_CLI_HOME",
    "NUGET_PACKAGES",
    "NUGET_HTTP_CACHE_PATH",
    "NUGET_SCRATCH",
    "XDG_CACHE_HOME",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
)

# NuGet's first-run MigrationRunner (NuGet.Common.Migrations.MigrationRunner)
# only takes the "NuGet-Migrations" named mutex when this completion marker is
# absent under $XDG_DATA_HOME/NuGet/Migrations. Seeding it per session makes
# dotnet/NuGet skip the migration (and its mutex) entirely.
NUGET_MIGRATIONS_REL = Path(".local") / "share" / "NuGet" / "Migrations"
NUGET_MIGRATION_MARKER = "1"
DOTNET_SENTINEL_SUFFIXES = (
    ".dotnetFirstUseSentinel",
    ".aspNetCertificateSentinel",
)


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


def session_home(session_id: str, *, repair: bool = True) -> Path:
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
    if repair:
        repair_tree_ownership(
            session_id, home, dir_mode=0o700, ensure_file_owner_rw=True
        )
    return home


def session_tmp_dir(session_id: str, *, repair: bool = True) -> Path:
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
    if repair:
        repair_tree_ownership(
            session_id, tmp, dir_mode=0o700, ensure_file_owner_rw=True
        )
    return tmp


def _safe_remove_entry(path: Path) -> None:
    """Remove a path without ever following a symlink.

    Used for session/root scratch cleanup: the entry can be a foreign-owned
    directory, a regular file or a symlink left by an older container/probe.
    ``shutil.rmtree`` is deliberately only called on a real directory (lstat),
    never on a symlink.
    """
    try:
        st = os.lstat(path)
    except OSError:
        return
    try:
        if stat.S_ISDIR(st.st_mode) and not stat.S_ISLNK(st.st_mode):
            shutil.rmtree(path, ignore_errors=True)
        else:
            os.unlink(path)
    except OSError:
        pass


def clean_shared_tmp_dotnet(path: Path = Path("/tmp/.dotnet")) -> bool:
    """Robustly clean the legacy shared ``/tmp/.dotnet`` entry.

    Older entrypoints/root probes created ``/tmp/.dotnet`` (possibly root-owned
    with mode 0700, possibly a symlink). Sessions must never use it, so remove
    it regardless of owner/type without following a symlink. Returns True if an
    entry was present.
    """
    path = Path(path)
    present = False
    try:
        os.lstat(path)
        present = True
    except OSError:
        present = False
    if present:
        _safe_remove_entry(path)
    return present


def _write_owned_file(
    path: Path,
    content: bytes,
    auid: int,
    agid: int,
    *,
    mode: int = 0o600,
) -> bool:
    """Create/replace *path* safely as an alloc-owned regular file.

    Rejects following a symlink (replaces it instead), and re-owns an existing
    file even when a legacy/root probe left it foreign-owned.
    """
    path = Path(path)
    try:
        st = os.lstat(path)
        if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
            try:
                os.unlink(path)
            except OSError:
                return False
    except FileNotFoundError:
        pass
    except OSError:
        return False
    flags = os.O_WRONLY | os.O_CREAT | os.O_TRUNC
    if hasattr(os, "O_NOFOLLOW"):
        flags |= os.O_NOFOLLOW
    try:
        fd = os.open(path, flags, mode)
    except OSError:
        # A symlink may have appeared between lstat and open; remove and retry.
        try:
            os.unlink(path)
            fd = os.open(path, flags, mode)
        except OSError:
            return False
    try:
        if content:
            os.write(fd, content)
        try:
            os.fchown(fd, auid, agid)
        except OSError:
            pass
        try:
            os.fchmod(fd, mode)
        except OSError:
            pass
    finally:
        os.close(fd)
    return True


def _ensure_owned_dir_chain(
    base: Path,
    rel: Path,
    auid: int,
    agid: int,
    *,
    mode: int = 0o700,
) -> Path:
    """Create an alloc-owned directory chain under an already-owned *base*.

    Symlinks/files in place of a directory are replaced rather than followed.
    Best-effort on OSError (non-root tests / read-only mounts).
    """
    cur = Path(base)
    for part in Path(rel).parts:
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
        _own_dir(cur, st, auid, agid, mode)
    return cur


def _installed_dotnet_sdk_versions() -> list[str]:
    """Best-effort list of installed .NET SDK version directory names.

    Used only to pre-seed the dotnet CLI first-use/certificate sentinels; no
    subprocess is spawned (so seeding can never trigger NuGet/dotnet itself).
    """
    versions: set[str] = set()
    roots: list[Path] = []
    env_root = os.environ.get("DOTNET_ROOT")
    if env_root:
        roots.append(Path(env_root))
    roots.extend(
        (
            Path("/usr/share/dotnet"),
            Path("/usr/local/share/dotnet"),
            Path("/usr/lib/dotnet"),
        )
    )
    for root in roots:
        sdk = root / "sdk"
        try:
            entries = list(sdk.iterdir())
        except OSError:
            continue
        for entry in entries:
            name = entry.name
            if not name or not name[0].isdigit():
                continue
            try:
                if entry.is_dir():
                    versions.add(name)
            except OSError:
                continue
    return sorted(versions)


def seed_dotnet_first_run_state(home: Path, auid: int, agid: int) -> None:
    """Pre-seed NuGet migration + dotnet first-run sentinels for *home*.

    NuGet's MigrationRunner checks for ``$XDG_DATA_HOME/NuGet/Migrations/1``
    before touching its ``NuGet-Migrations`` named mutex. Creating that marker
    (owned by the session uid) skips the mutex path completely. Dotnet CLI
    first-use/certificate sentinels under ``$DOTNET_CLI_HOME/.dotnet`` are
    seeded too when SDK versions are discoverable. All files stay owned by the
    session's alloc uid so the dropped process can read/rewrite them.
    """
    home = Path(home)
    migrations = _ensure_owned_dir_chain(
        home, NUGET_MIGRATIONS_REL, auid, agid
    )
    _write_owned_file(
        migrations / NUGET_MIGRATION_MARKER, b"", auid, agid, mode=0o600
    )
    dotnet_dir = _ensure_owned_dir_chain(home, Path(".dotnet"), auid, agid)
    for version in _installed_dotnet_sdk_versions():
        for suffix in DOTNET_SENTINEL_SUFFIXES:
            _write_owned_file(
                dotnet_dir / f"{version}{suffix}", b"", auid, agid, mode=0o600
            )


def verify_alloc_ownership(
    session_id: str, paths: Optional[list[Path]] = None
) -> list[Path]:
    """Return critical session paths that are missing or not alloc-owned."""
    auid, agid = alloc_ids(session_id)
    if paths is None:
        home = _session_dir(session_id) / ".home"
        tmp = _session_dir(session_id) / ".tmp"
        paths = [
            home,
            tmp,
            home / ".cache",
            home / ".config",
            home / ".local" / "share",
            home / NUGET_MIGRATIONS_REL,
            home / NUGET_MIGRATIONS_REL / NUGET_MIGRATION_MARKER,
            home / ".dotnet",
            home / "nuget" / "packages",
            home / "nuget" / "http-cache",
            home / "nuget" / "scratch",
            tmp / ".dotnet",
        ]
    bad: list[Path] = []
    for raw in paths:
        p = Path(raw)
        try:
            st = os.lstat(p)
        except OSError:
            bad.append(p)
            continue
        if stat.S_ISLNK(st.st_mode):
            bad.append(p)
            continue
        if st.st_uid != auid or st.st_gid != agid:
            bad.append(p)
    return bad


def assert_session_runtime_ownership(
    session_id: str, paths: Optional[list[Path]] = None
) -> None:
    """Raise when a critical session runtime path is not owned by the alloc uid."""
    bad = verify_alloc_ownership(session_id, paths)
    if bad:
        raise PermissionError(
            "session runtime paths not owned by alloc uid "
            f"(session={session_id}): "
            + ", ".join(str(p) for p in bad[:8])
        )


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


def prepare_session_runtime(
    session_id: str, *, repair: bool = True
) -> tuple[Path, Path]:
    """Create and own the HOME/TMPDIR and XDG/NuGet dirs a tool will write.

    Must run before launching any dropped subprocess so root-created parent
    dirs (e.g. ``.home/nuget``) are never left root-owned 0700. Also seeds the
    per-session NuGet migration marker and dotnet sentinels, and verifies the
    critical directories are alloc-owned (logging a warning when the bind-mount
    or permissions prevented ownership repair).
    """
    home = session_home(session_id, repair=repair)
    tmp = session_tmp_dir(session_id, repair=repair)
    for rel in (
        ".home/.cache",
        ".home/.config",
        ".home/.local/share",
        ".home/.local/share/NuGet/Migrations",
        ".home/nuget/packages",
        ".home/nuget/http-cache",
        ".home/nuget/scratch",
        ".home/.dotnet",
        ".tmp/.dotnet",
    ):
        ensure_alloc_subdir(session_id, rel)
    auid, agid = alloc_ids(session_id)
    seed_dotnet_first_run_state(home, auid, agid)
    bad = verify_alloc_ownership(session_id)
    if bad:
        logger.warning(
            "[isolation] ownership repair incomplete for session=%s: %s",
            session_id,
            ", ".join(str(p) for p in bad[:8]),
        )
    return home, tmp


def session_runtime_env(session_id: str) -> dict[str, str]:
    """Return the isolation-owned env values for a session.

    Creating/repairing the per-session tree happens here so the paths always
    exist and are alloc-owned before a subprocess is launched.
    """
    home, tmp = prepare_session_runtime(session_id)
    return {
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


def apply_session_env(
    env: dict,
    session_id: str,
    *,
    repair: bool = True,
    overrides: Optional[dict[str, str]] = None,
) -> dict:
    """Pin isolation-owned env vars onto *env* (mutates and returns it).

    Must be called after any persistent-shell env overlay and immediately
    before every subprocess launch so stale state cannot redirect HOME/TMPDIR
    or dotnet/NuGet/XDG caches to /tmp or another uid's tree. ``overrides`` may
    only override isolation-owned keys (used by pptx's throwaway LibreOffice
    profile) and is applied last.
    """
    if repair:
        pinned = session_runtime_env(session_id)
    else:
        home = ensure_alloc_subdir(session_id, ".home")
        tmp = ensure_alloc_subdir(session_id, ".tmp")
        for rel in (
            ".home/.cache",
            ".home/.config",
            ".home/.local/share",
            ".home/.local/share/NuGet/Migrations",
            ".home/nuget/packages",
            ".home/nuget/http-cache",
            ".home/nuget/scratch",
            ".home/.dotnet",
            ".tmp/.dotnet",
        ):
            ensure_alloc_subdir(session_id, rel)
        auid, agid = alloc_ids(session_id)
        seed_dotnet_first_run_state(home, auid, agid)
        pinned = {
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
    env.update(pinned)
    # Keep dotnet/MSBuild first-run/side-process state confined to this session
    # and prevent lingering build nodes from holding locks past the launch.
    env["DOTNET_CLI_TELEMETRY_OPTOUT"] = "1"
    env["DOTNET_NOLOGO"] = "1"
    env["DOTNET_SKIP_FIRST_TIME_EXPERIENCE"] = "1"
    env["MSBUILDDISABLENODEREUSE"] = "1"
    env["DOTNET_CLI_USE_MSBUILD_SERVER"] = "0"
    if overrides:
        for key, value in overrides.items():
            if key in ISOLATION_ENV_KEYS and isinstance(value, str):
                env[key] = value
    return env


def reset_session_dotnet_state(session_id: str) -> None:
    """Clear/recreate a session's dotnet-NuGet scratch + migration marker.

    Recovery path for the legacy ``NuGet-Migrations`` failure: remove any
    stale/foreign mutex files under the session's ``.tmp/.dotnet``, reset the
    NuGet Migrations directory, repair ownership, and re-seed the completion
    marker. Symlinks are never followed.
    """
    home = ensure_alloc_subdir(session_id, ".home")
    tmp = ensure_alloc_subdir(session_id, ".tmp")
    auid, agid = alloc_ids(session_id)
    _safe_remove_entry(tmp / ".dotnet")
    _safe_remove_entry(home / NUGET_MIGRATIONS_REL)
    # Repair any foreign-owned leftovers before recreating the owned tree.
    repair_tree_ownership(
        session_id, home, dir_mode=0o700, ensure_file_owner_rw=True
    )
    repair_tree_ownership(
        session_id, tmp, dir_mode=0o700, ensure_file_owner_rw=True
    )
    ensure_alloc_subdir(session_id, ".tmp/.dotnet")
    ensure_alloc_subdir(session_id, ".tmp/.dotnet/shm")
    ensure_alloc_subdir(session_id, ".home/.local/share/NuGet/Migrations")
    seed_dotnet_first_run_state(home, auid, agid)
    bad = verify_alloc_ownership(session_id)
    if bad:
        logger.warning(
            "[isolation] ownership repair incomplete after reset for session=%s: %s",
            session_id,
            ", ".join(str(p) for p in bad[:8]),
        )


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
