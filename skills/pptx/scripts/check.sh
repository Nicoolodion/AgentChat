#!/bin/bash
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
RUNTIME_DIR="$SCRIPT_DIR/runtime"

# Ensure the Nuitka-compiled binary handles UTF-8 paths/filenames correctly
# even when the system locale is POSIX/C (Nuitka does not auto-enable PEP 540).
export PYTHONUTF8=1
: "${LC_ALL:=C.UTF-8}"; export LC_ALL
: "${LANG:=C.UTF-8}";   export LANG

# Prefer the reconstructed, human-readable Python implementation of `check`
# (scripts/runtime/py) and fall back to the compiled binary when unavailable.
PYTHON="${PPTX_PYTHON:-/opt/pptd-venv/bin/python}"
if [ -f "$RUNTIME_DIR/py/kimi_pptd.py" ] && { [ -x "$PYTHON" ] || command -v python3 >/dev/null 2>&1; }; then
    [ -x "$PYTHON" ] || PYTHON=python3
    export PYTHONDONTWRITEBYTECODE=1
    export PYTHONPATH="$RUNTIME_DIR/py${PYTHONPATH:+:$PYTHONPATH}"
    exec "$PYTHON" -m kimi_pptd check "$@"
fi

exec "$RUNTIME_DIR/kimi_pptd" check "$@"
