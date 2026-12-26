#!/bin/sh
# Live-test harness for AgentChat computer use.
# Builds the host-side CLI (Rust core + real local engine, no Tauri rebuild) and
# runs it on the real host desktop (via flatpak-spawn when called from inside a
# Flatpak sandbox such as VSCodium).
set -eu

ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"
BIN="$ROOT/desktop-app/src-tauri/target/release/agentchat-live"

cargo build --manifest-path "$ROOT/desktop-app/src-tauri/live-cli/Cargo.toml" \
  --bin agentchat-live --release --offline --quiet

if [ -f /.flatpak-info ]; then
  exec flatpak-spawn --host --directory="$ROOT" "$BIN" "$@"
else
  exec "$BIN" "$@"
fi
