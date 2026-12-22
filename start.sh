#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")" && pwd)"

if [ ! -f "$ROOT/frontend/dist/index.html" ]; then
  echo "Frontend build not found (frontend/dist/index.html). Building frontend..."
  npm --prefix "$ROOT/frontend" install
  npm --prefix "$ROOT/frontend" run build
fi

PORT="${PORT:-8001}"
export DRUMSYNC_DATA_DIR="${DRUMSYNC_DATA_DIR:-data_8001}"
echo "Starting DrumSync Studio (Auto Hi-Hat :8001) on http://127.0.0.1:${PORT} (data: ${DRUMSYNC_DATA_DIR}) ..."
cd "$ROOT/backend"
exec "$ROOT/backend/.venv/bin/uvicorn" app.main:app --host 0.0.0.0 --port "$PORT"
