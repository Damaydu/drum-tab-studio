#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")" && pwd)"

echo "=== 1. Checking prerequisites (python3, node, npm, ffmpeg) ==="
for cmd in python3 node npm ffmpeg; do
  if ! command -v "$cmd" >/dev/null 2>&1; then
    echo "Error: '$cmd' is required. Please install it first."
    exit 1
  fi
done

echo "=== 2. Setting up Python virtual environment & audio/ML dependencies ==="
python3 -m venv "$ROOT/backend/.venv"
"$ROOT/backend/.venv/bin/pip" install --upgrade pip
"$ROOT/backend/.venv/bin/pip" install -r "$ROOT/backend/requirements.txt"

echo "=== 3. Installing PyTorch (CPU) + Demucs for neural stem separation ==="
"$ROOT/backend/.venv/bin/pip" install torch torchaudio --index-url https://download.pytorch.org/whl/cpu
"$ROOT/backend/.venv/bin/pip" install demucs

echo "=== 4. Installing & building React frontend ==="
npm --prefix "$ROOT/frontend" install
npm --prefix "$ROOT/frontend" run build

echo ""
echo "Setup complete! Run './start.sh' to launch DrumSync Studio on http://127.0.0.1:8000"
