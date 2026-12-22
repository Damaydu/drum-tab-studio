#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")" && pwd)"

DIST_INDEX="$ROOT/frontend/dist/index.html"
STAMP_FILE="$ROOT/frontend/dist/.build_stamp"
CUR_FE_REV=""
if command -v git >/dev/null 2>&1 && git -C "$ROOT" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  CUR_FE_REV="$(git -C "$ROOT" log -1 --format=%H -- frontend 2>/dev/null || true)"
fi
OLD_FE_REV="$(cat "$STAMP_FILE" 2>/dev/null || true)"

NEED_BUILD=0
if [ ! -f "$DIST_INDEX" ]; then
  NEED_BUILD=1
elif [ ! -d "$ROOT/frontend/node_modules" ]; then
  NEED_BUILD=1
elif [ -n "$CUR_FE_REV" ] && [ "$CUR_FE_REV" != "$OLD_FE_REV" ]; then
  NEED_BUILD=1
elif [ -n "$(find "$ROOT/frontend/src" "$ROOT/frontend/index.html" "$ROOT/frontend/package.json" -type f -newer "$DIST_INDEX" 2>/dev/null | head -n 1)" ]; then
  NEED_BUILD=1
fi

if [ "$NEED_BUILD" -eq 1 ]; then
  echo "Frontend build missing or outdated. Building frontend..."
  if [ ! -d "$ROOT/frontend/node_modules" ]; then
    npm --prefix "$ROOT/frontend" install
  fi
  npm --prefix "$ROOT/frontend" run build
  if [ -n "$CUR_FE_REV" ]; then
    printf '%s\n' "$CUR_FE_REV" > "$STAMP_FILE"
  fi
fi

PORT="${PORT:-8001}"
export DRUMSYNC_DATA_DIR="${DRUMSYNC_DATA_DIR:-data_8001}"
echo "Starting DrumSync Studio (Auto Hi-Hat :8001) on http://127.0.0.1:${PORT} (data: ${DRUMSYNC_DATA_DIR}) ..."
cd "$ROOT/backend"
exec "$ROOT/backend/.venv/bin/uvicorn" app.main:app --host 0.0.0.0 --port "$PORT"
