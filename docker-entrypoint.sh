#!/bin/sh
set -e

if [ "$(id -u)" = "0" ]; then
  # Never recurse into /app/data/agent-workspaces: that tree is bind-mounted
  # into the sandbox as /workspace and is owned by root:root (0711) with
  # per-session alloc UIDs (0700). A recursive chown here would hand every
  # session directory to chatapp and break the isolation invariants. Chown
  # only the app-owned top-level data entries (DB, uploads, filespace, matrix,
  # settings/providers JSON, native handoffs, ...).
  if [ -d /app/data ]; then
    chown chatapp:chatapp /app/data 2>/dev/null || true
    for entry in /app/data/* /app/data/.[!.]* /app/data/..?*; do
      if [ ! -e "$entry" ] && [ ! -L "$entry" ]; then
        continue
      fi
      if [ "${entry##*/}" = "agent-workspaces" ]; then
        continue
      fi
      chown -Rh chatapp:chatapp "$entry" 2>/dev/null || true
    done
    # Restore the shared workspace root invariant (the sandbox also does this
    # at start, but an app-only restart may leave it app-owned after an older
    # entrypoint's recursive chown). Sessions beneath it stay alloc-owned.
    if [ -d /app/data/agent-workspaces ] && [ ! -L /app/data/agent-workspaces ]; then
      chown root:root /app/data/agent-workspaces 2>/dev/null || true
      chmod 0711 /app/data/agent-workspaces 2>/dev/null || true
    fi
  fi
  exec gosu chatapp "$@"
fi

exec "$@"
