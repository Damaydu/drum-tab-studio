#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")" && pwd)"

echo "=== 1. Checking prerequisites (python3, node, npm, ffmpeg) ==="
for cmd in node npm ffmpeg; do
  if ! command -v "$cmd" >/dev/null 2>&1; then
    echo "Error: '$cmd' is required. Please install it first."
    exit 1
  fi
done

PYTHON_BIN=""
for candidate in python3.12 python3.13 python3.14 python3.11 python3; do
  if command -v "$candidate" >/dev/null 2>&1; then
    PYTHON_BIN="$(command -v "$candidate")"
    break
  fi
done
if [ -z "$PYTHON_BIN" ]; then
  echo "Error: 'python3' is required. Please install Python 3.11+ first."
  exit 1
fi
TARGET_PY_VER="$("$PYTHON_BIN" -c 'import sys; print(f"{sys.version_info.major}.{sys.version_info.minor}")')"
echo "Selected Python: $PYTHON_BIN ($("$PYTHON_BIN" --version))"

echo "=== 2. Setting up Python virtual environment & core audio dependencies ==="
VENV_DIR="$ROOT/backend/.venv"
VENV_PY="$VENV_DIR/bin/python"
PIP="$VENV_DIR/bin/pip"

if [ -x "$VENV_PY" ]; then
  CUR_PY_VER="$("$VENV_PY" -c 'import sys; print(f"{sys.version_info.major}.{sys.version_info.minor}")' || true)"
  if [ "$CUR_PY_VER" != "$TARGET_PY_VER" ]; then
    echo "Recreating virtual environment (switching Python $CUR_PY_VER -> $TARGET_PY_VER)..."
    rm -rf "$VENV_DIR"
  fi
fi

if [ ! -x "$VENV_PY" ]; then
  "$PYTHON_BIN" -m venv "$VENV_DIR"
fi

"$PIP" install --upgrade pip
"$PIP" install -r "$ROOT/backend/requirements.txt"

echo "=== 3. Installing PyTorch + Demucs + Beat This! + ADTOF-pytorch ==="
OS_NAME="$(uname -s)"
TORCH_OK=0
DEMUCS_OK=0
if {
  if [ "$OS_NAME" = "Darwin" ]; then
    "$PIP" install torch torchaudio
  else
    "$PIP" install torch torchaudio --index-url https://download.pytorch.org/whl/cpu
  fi
}; then
  TORCH_OK=1
  if PYO3_USE_ABI3_FORWARD_COMPATIBILITY=1 "$PIP" install demucs; then
    DEMUCS_OK=1
  else
    echo "Warning: Standard 'pip install demucs' failed (often due to 'sphn' build on Python 3.15+)."
    echo "Trying wheel-only fallback with soundfile-backed sphn compatibility shim..."
    if "$PIP" install einops huggingface-hub julius lameenc pyyaml safetensors tqdm \
      && "$PIP" install --no-deps demucs; then
      "$VENV_PY" - <<'PY'
import importlib.util
from pathlib import Path
import site

if importlib.util.find_spec("sphn") is None:
    target_dir = Path(site.getsitepackages()[0])
    shim = target_dir / "sphn.py"
    shim.write_text(
        '''"""Minimal sphn compatibility shim backed by soundfile for Python versions lacking sphn wheels."""
from __future__ import annotations

import numpy as np
import soundfile as sf


def read(path: str):
    data, sr = sf.read(str(path), always_2d=True, dtype="float32")
    return np.ascontiguousarray(data.T), int(sr)
''',
        encoding="utf-8",
    )
    print(f"Wrote sphn compatibility shim at {shim}")
PY
      DEMUCS_OK=1
    fi
  fi

  # Neural beat tracker (Beat This!, pure PyTorch, no madmom required)
  "$PIP" install beat-this==1.1.0 || echo "Warning: beat-this install failed; librosa beat tracker fallback will be used."

  # Neural drum transcriber (ADTOF-pytorch, bundled Frame_RNN weights)
  if ! "$PIP" install "adtof-pytorch @ git+https://github.com/xavriley/ADTOF-pytorch.git"; then
    echo "Retrying adtof-pytorch with --no-deps fallback..."
    "$PIP" install --no-deps "adtof-pytorch @ git+https://github.com/xavriley/ADTOF-pytorch.git" \
      || echo "Warning: adtof-pytorch install failed; spectral DSP transcriber fallback will be used."
  fi

  # 6-stem Neural DrumKit separator (MDX23C DrumSep, pure PyTorch)
  if ! "$PIP" install "mdxnet-infer @ git+https://github.com/openmirlab/mdxnet-infer.git"; then
    echo "Retrying mdxnet-infer with --no-deps fallback..."
    "$PIP" install --no-deps "mdxnet-infer @ git+https://github.com/openmirlab/mdxnet-infer.git" \
      || echo "Warning: mdxnet-infer install failed; v3 will run with dual-pass ADTOF + groove grammar."
  fi
fi

if [ "$DEMUCS_OK" -eq 1 ] && "$VENV_PY" -c "import torch, demucs.separate" >/dev/null 2>&1; then
  echo "Demucs neural stem separation is ready."
else
  echo "Warning: Demucs could not be installed in this environment; continuing with frontend build."
fi

echo "=== 4. Installing & building React frontend ==="
npm --prefix "$ROOT/frontend" install
npm --prefix "$ROOT/frontend" run build

echo "=== 5. Setup self-check ==="
if [ ! -f "$ROOT/frontend/dist/index.html" ]; then
  echo "Error: frontend/dist/index.html is missing after build."
  exit 1
fi

"$VENV_PY" - <<'PY'
import shutil

def check_mod(name: str) -> bool:
    try:
        __import__(name)
        return True
    except Exception:
        return False

print("Engine availability summary:")
print(f"  - ffmpeg: {'OK' if shutil.which('ffmpeg') and shutil.which('ffprobe') else 'MISSING'}")
print(f"  - yt-dlp: {'OK' if check_mod('yt_dlp') or shutil.which('yt-dlp') else 'MISSING'}")
print(f"  - dsp (librosa/HPSS): {'OK' if check_mod('librosa') else 'MISSING'}")
print(f"  - demucs (stem separation): {'OK' if check_mod('torch') and check_mod('demucs.separate') else 'UNAVAILABLE (DSP fallback)'}")
print(f"  - drumsep-6stem (MDX23C): {'OK' if check_mod('mdxnet_infer') else 'UNAVAILABLE (dual-pass ADTOF fallback)'}")
print(f"  - beat-this (beat/downbeat): {'OK' if check_mod('beat_this') else 'UNAVAILABLE (librosa fallback)'}")
print(f"  - adtof-pytorch (drum ADT): {'OK' if check_mod('adtof_pytorch') else 'UNAVAILABLE (DSP fallback)'}")
PY

echo ""
echo "Setup complete! Run './start.sh' to launch DrumSync Studio on http://127.0.0.1:8000"
