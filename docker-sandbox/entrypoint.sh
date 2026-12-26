#!/bin/bash
set -euo pipefail

# Chatinterface Agent Sandbox Entrypoint
# Runs as root: the server performs per-session seteuid isolation. The
# application image is read-only (read_only rootfs) so even root cannot patch it.

SANDBOX_PORT="${SANDBOX_PORT:-8080}"
SANDBOX_HOST="${SANDBOX_HOST:-0.0.0.0}"
SANDBOX_LOG_LEVEL="${SANDBOX_LOG_LEVEL:-info}"
SANDBOX_WORKERS="${SANDBOX_WORKERS:-2}"

# Per-session subprocesses get their own alloc-owned HOME/TMPDIR (see
# isolation.session_home / session_tmp_dir). The root server's own HOME and
# TMPDIR must NOT be /tmp: under umask 077, root-side tools (e.g. the
# `libreoffice --version` / `dotnet --version` probes below) would create
# /tmp/.cache or /tmp/.dotnet owned by root (mode 0700) and every alloc uid
# would then be blocked from it — the cause of LibreOffice/dconf fatal errors
# and dotnet's "NuGet-Migrations" mutex failure. So the root process gets
# private root-owned HOME/TMPDIR, and /tmp stays clean (mode 1777) for
# per-session scratch.
export HOME=/tmp/.root-home
# Keep root-owned tool caches (notably dotnet's $TMPDIR/.dotnet named-mutex
# files) out of the shared /tmp, so a root startup probe cannot poison the
# sessions' fixed-name entries.
export TMPDIR=/tmp/.root-tmp
export TMP="$TMPDIR"
export TEMP="$TMPDIR"
# Force root-private dotnet/NuGet/XDG state too (not only HOME/TMPDIR): the
# entrypoint probes below run as root and must never create shared/foreign
# entries that dropped session uids later trip over.
export DOTNET_CLI_HOME="$HOME"
export XDG_CACHE_HOME="$HOME/.cache"
export XDG_CONFIG_HOME="$HOME/.config"
export XDG_DATA_HOME="$HOME/.local/share"
export NUGET_PACKAGES="$HOME/nuget/packages"
export NUGET_HTTP_CACHE_PATH="$HOME/nuget/http-cache"
export NUGET_SCRATCH="$HOME/nuget/scratch"
export DOTNET_CLI_TELEMETRY_OPTOUT=1
export DOTNET_NOLOGO=1
export DOTNET_SKIP_FIRST_TIME_EXPERIENCE=1
export MSBUILDDISABLENODEREUSE=1
export DOTNET_CLI_USE_MSBUILD_SERVER=0
install -d -m 0700 \
  "$HOME" "$TMPDIR" "$HOME/.cache" "$HOME/.config" "$HOME/.local/share" \
  "$NUGET_PACKAGES" "$NUGET_HTTP_CACHE_PATH" "$NUGET_SCRATCH" "$HOME/.dotnet" \
  "$HOME/.local/share/NuGet/Migrations"
# Pre-seed NuGet's migration completion marker (file "1" under
# $XDG_DATA_HOME/NuGet/Migrations) so root `dotnet --version` never takes the
# NuGet-Migrations named mutex.
install -m 0600 /dev/null "$HOME/.local/share/NuGet/Migrations/1"
# Robustly remove the legacy shared /tmp/.dotnet (file, directory or symlink,
# any owner): sessions use their private TMPDIR, never /tmp. Never follow a
# symlink here.
if [ -L /tmp/.dotnet ]; then
  rm -f -- /tmp/.dotnet 2>/dev/null || true
elif [ -e /tmp/.dotnet ]; then
  chmod -R u+rwX -- /tmp/.dotnet 2>/dev/null || true
  rm -rf -- /tmp/.dotnet 2>/dev/null || true
fi

echo "=========================================="
echo "Chatinterface Agent Sandbox"
echo "=========================================="
echo ""

# ── Filesystem hardening ────────────────────────────────────────────────────
# /workspace is shared by every session. Root owns it (0711): sessions' alloc
# uids can traverse to their own /workspace/<sid> (other gets --x) but cannot
# list or create sibling entries. Each <sid> is created/owned by the server
# (isolation.prepare_session) under a dedicated uid with mode 0700.
umask 077
mkdir -p /workspace
chown root:root /workspace
chmod 0711 /workspace

# The application code must be read-only even to root: the read-only rootfs is
# the real guard. Abort if it happens to be writable (e.g. forgot read_only).
if touch /app/lib/..__w_test__ 2>/dev/null; then
  rm -f /app/lib/..__w_test__
  echo "ERROR: /app/lib is writable — refusing to start (security). Enable read_only rootfs."
  exit 1
fi

# Verify dependencies
echo "Checking dependencies..."

python --version || { echo "ERROR: Python not found"; exit 1; }
node --version || { echo "ERROR: Node.js not found"; exit 1; }
python -c "import playwright; print(f'Playwright: OK')" || { echo "WARNING: Playwright not available"; }
libreoffice --version || { echo "WARNING: LibreOffice not available"; }
dotnet --version || { echo "WARNING: .NET not available"; }

# ── OCR engine (PP-OCRv6_medium via paddleocr / onnxruntime) ──────────────────
# The det+rec ONNX models are baked into /app/models/onnx_cache/ (downloaded
# during the Docker build). Only /models needs to be a writable volume (status
# file + server log + persistent model cache); the entrypoint runs
# `ocr.py --bootstrap` detached — it loads the pipeline, binds a local HTTP
# server on 127.0.0.1:$OCR_PORT that serves /ocr + /health, and writes
# /models/.ocr-status.json read by the /ocr + /ocr/status routes. If the
# pipeline load or the server bind fails the tool is marked deactivated and the
# app hides it — the sandbox keeps running normally.
mkdir -p /models 2>/dev/null || true
if [ -w /models ]; then
  echo ""
  echo "Starting OCR engine bootstrap in the background..."
  echo "  Models dir: /app/models  (server log: /models/ocr-server.log)"
  # Color output is forced so the banners render in `docker logs`.
  OCR_FORCE_COLOR=1 setsid python /app/lib/ocr.py --bootstrap \
      < /dev/null &
else
  echo "WARNING: /models is not writable — OCR tool will report deactivated."
  echo "         Mount a /models volume to enable the PP-OCRv6 OCR engine."
fi

# ── Whisper engine (faster-whisper, speech-to-text) ─────────────────────────
# Same pattern as the OCR engine: a detached background process loads the
# default faster-whisper `small` model (int8/CPU), binds a local HTTP server on
# 127.0.0.1:$WHISPER_PORT, and writes /models/.whisper-status.json. Backs the
# agent's audio_analyze + video_analyze tools. The default `small` model is
# pre-downloaded into /app/models/whisper_cache at build time and staged into
# the persistent /models/.hf_cache on first boot; other sizes (medium/large)
# download once on demand and then persist in /models. Shares the /models
# volume with the OCR engine.
if [ -w /models ]; then
  echo ""
  echo "Starting Whisper engine bootstrap in the background..."
  echo "  Default model: ${WHISPER_DEFAULT_MODEL:-small}  (server log: /models/whisper-server.log)"
  WHISPER_FORCE_COLOR=1 setsid python /app/lib/audio.py --bootstrap \
      < /dev/null &
else
  echo "WARNING: /models is not writable — audio/video tools will report deactivated."
  echo "         Mount a /models volume to enable the faster-whisper engine."
fi

echo ""
echo "Starting sandbox API server..."
echo "  Host: $SANDBOX_HOST"
echo "  Port: $SANDBOX_PORT"
echo "  Workers: $SANDBOX_WORKERS"
echo "  Log Level: $SANDBOX_LOG_LEVEL"
echo ""

cd /app/lib

if [ "$SANDBOX_WORKERS" -gt 1 ]; then
    # sync worker class: one request per worker at a time, which is required
    # for safe per-session seteuid bracketing (no concurrent uid switches in a
    # single process).
    exec gunicorn \
        -w "$SANDBOX_WORKERS" \
        -b "$SANDBOX_HOST:$SANDBOX_PORT" \
        --timeout 300 \
        --keep-alive 30 \
        --worker-class sync \
        --access-logfile - \
        --error-logfile - \
        --log-level "$SANDBOX_LOG_LEVEL" \
        "sandbox_server:app"
else
    exec python sandbox_server.py \
        --port "$SANDBOX_PORT" \
        --host "$SANDBOX_HOST"
fi
