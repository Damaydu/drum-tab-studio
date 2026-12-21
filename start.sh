#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")" && pwd)"

if [ ! -f "$ROOT/frontend/dist/index.html" ]; then
  echo "Frontend build not found (frontend/dist/index.html). Building frontend..."
  npm --prefix "$ROOT/frontend" install
  npm --prefix "$ROOT/frontend" run build
fi

echo "Starting DrumSync Studio (Local) on http://127.0.0.1:8000 ..."
cd "$ROOT/backend"
exec "$ROOT/backend/.venv/bin/uvicorn" app.main:app --host 0.0.0.0 --port 8000
