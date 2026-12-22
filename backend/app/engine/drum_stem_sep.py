from __future__ import annotations

import importlib.util
import logging
import threading
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import librosa
import numpy as np
import soundfile as sf

from .base import ProgressCallback

logger = logging.getLogger(__name__)

SUB_STEM_NAMES = ("kick", "snare", "toms", "hh", "ride", "crash")

_DRUMSEP_LOCK = threading.Lock()
_DRUMSEP_SESSION: Any = None


def is_drumsep_available() -> bool:
    return (
        importlib.util.find_spec("mdxnet_infer") is not None
        and importlib.util.find_spec("torch") is not None
    )


def _get_drumsep_session() -> Any:
    global _DRUMSEP_SESSION
    if _DRUMSEP_SESSION is not None:
        return _DRUMSEP_SESSION
    with _DRUMSEP_LOCK:
        if _DRUMSEP_SESSION is not None:
            return _DRUMSEP_SESSION
        import torch
        from mdxnet_infer import MDXNetSession

        # mdxnet-infer explicitly rejects "mps"; always select "cuda" or "cpu".
        device = "cuda" if torch.cuda.is_available() else "cpu"
        session = MDXNetSession(model_name="drumsep-6stem", device=device, progress=False)
        session.load()
        _DRUMSEP_SESSION = session
        return _DRUMSEP_SESSION


def _compute_rms_100fps(y: np.ndarray, sr: int = 44100, win_s: float = 0.025) -> np.ndarray:
    """Compute 100 fps windowed RMS energy envelope."""
    n = len(y)
    if n == 0:
        return np.zeros(0, dtype=np.float32)
    hop = max(1, sr // 100)
    win = max(64, int(round(win_s * sr)))
    n_frames = max(1, int(np.ceil(n / float(hop))))
    pad = win // 2
    y_sq = np.pad(np.asarray(y, dtype=np.float32) ** 2, (pad, pad + win), mode="constant")
    csum = np.empty(len(y_sq) + 1, dtype=np.float64)
    csum[0] = 0.0
    np.cumsum(y_sq, out=csum[1:])
    starts = np.arange(n_frames, dtype=np.int64) * hop
    ends = starts + win
    mean_sq = np.maximum(0.0, (csum[ends] - csum[starts]) / float(win))
    return np.sqrt(mean_sq).astype(np.float32)


def _compute_onset_100fps(rms_100fps: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """Return (normalized half-wave rectified positive RMS flux, raw positive flux)."""
    if rms_100fps.size == 0:
        empty = np.zeros(0, dtype=np.float32)
        return empty, empty
    raw = np.zeros_like(rms_100fps, dtype=np.float32)
    raw[1:] = np.maximum(0.0, rms_100fps[1:] - rms_100fps[:-1])
    peak = float(np.max(raw))
    if peak > 1e-5:
        norm = raw / peak
    else:
        norm = np.zeros_like(raw, dtype=np.float32)
    return norm, raw


@dataclass
class DrumSubStems:
    """Isolated 6-stem drum kit tracks sharing the same peak scale as `y_norm`."""

    sr: int
    stems: dict[str, np.ndarray]
    rms_100fps: dict[str, np.ndarray]
    onset_100fps: dict[str, np.ndarray]
    raw_onset_100fps: dict[str, np.ndarray] = field(default_factory=dict)

    def local_rms(self, stem_name: str, t_s: float, win_s: float = 0.035) -> float:
        arr = self.rms_100fps.get(stem_name)
        if arr is None or arr.size == 0:
            return 0.0
        fr = int(round(t_s * 100.0))
        half = max(1, int(round(win_s * 100.0)))
        lo = max(0, fr - half)
        hi = min(arr.size, fr + half + 1)
        return float(np.max(arr[lo:hi])) if hi > lo else 0.0

    def window_rms(self, stem_name: str, t0_s: float, t1_s: float) -> float:
        y = self.stems.get(stem_name)
        if y is None or y.size == 0:
            return 0.0
        i0 = max(0, int(round(t0_s * self.sr)))
        i1 = min(y.size, int(round(t1_s * self.sr)))
        if i1 - i0 < 32:
            return 0.0
        seg = y[i0:i1]
        return float(np.sqrt(np.mean(seg**2)))

    def attack_rms(self, stem_name: str, t_s: float, atk_s: float = 0.035) -> float:
        return self.window_rms(stem_name, t_s - 0.004, t_s + atk_s)

    def transient_delta(self, stem_name: str, t_s: float, atk_s: float = 0.032) -> float:
        """Positive energy rise at `t_s` above the preceding 40ms tail (ignores decaying wash)."""
        pre = self.window_rms(stem_name, t_s - 0.048, t_s - 0.008)
        atk = self.window_rms(stem_name, t_s - 0.003, t_s + atk_s)
        return max(0.0, atk - pre)

    def tail_rms(self, stem_name: str, t_s: float, t0: float = 0.095, t1: float = 0.200) -> float:
        return self.window_rms(stem_name, t_s + t0, t_s + t1)

    def local_onset(self, stem_name: str, t_s: float, tol_s: float = 0.035) -> float:
        arr = self.onset_100fps.get(stem_name)
        if arr is None or arr.size == 0:
            return 0.0
        fr = int(round(t_s * 100.0))
        half = max(1, int(round(tol_s * 100.0)))
        lo = max(0, fr - half)
        hi = min(arr.size, fr + half + 1)
        return float(np.max(arr[lo:hi])) if hi > lo else 0.0

    def detect_stem_onsets(
        self,
        stem_name: str,
        delta: float = 0.14,
        wait_ms: float = 55.0,
        min_rms: float = 0.015,
    ) -> list[tuple[float, float]]:
        """Detect transient onsets directly on an isolated drum sub-stem."""
        y = self.stems.get(stem_name)
        if y is None or y.size < 256:
            return []
        peak_amp = float(np.max(np.abs(y)))
        if peak_amp < min_rms:
            return []
        hop = 256
        env = librosa.onset.onset_strength(y=y, sr=self.sr, hop_length=hop)
        env_peak = float(np.max(env))
        if env_peak < 1e-6:
            return []
        env_norm = env / env_peak
        wait_frames = max(1, int(round((wait_ms / 1000.0) * self.sr / hop)))
        frames = librosa.onset.onset_detect(
            onset_envelope=env_norm,
            sr=self.sr,
            hop_length=hop,
            pre_max=2,
            post_max=2,
            pre_avg=3,
            post_avg=3,
            delta=delta,
            wait=wait_frames,
        )
        out: list[tuple[float, float]] = []
        for fr in frames:
            t_s = float(librosa.frames_to_time(fr, sr=self.sr, hop_length=hop))
            atk = self.attack_rms(stem_name, t_s, atk_s=0.040)
            if atk >= min_rms:
                strength = float(env_norm[min(int(fr), len(env_norm) - 1)])
                out.append((t_s, strength))
        return out


def separate_drum_sub_stems(
    drums_wav: Path,
    on_progress: ProgressCallback | None = None,
) -> DrumSubStems | None:
    """Separate `drums.wav` into 6 isolated drum sub-stems via MDX23C DrumSep.

    Returns `None` safely if `mdxnet-infer` is unavailable or fails at runtime.
    """
    if not is_drumsep_available():
        return None

    try:
        if on_progress:
            on_progress(68, "載入 MDX23C 6 軌 DrumSep 分鼓模型…")
        session = _get_drumsep_session()

        audio, sr = sf.read(str(drums_wav), always_2d=True, dtype="float32")
        target_sr = 44100
        if sr != target_sr:
            audio = librosa.resample(audio.T, orig_sr=sr, target_sr=target_sr).T
            sr = target_sr

        if audio.shape[1] == 1:
            audio = np.repeat(audio, 2, axis=1)
        elif audio.shape[1] > 2:
            audio = audio[:, :2]

        # Compute drums peak using mono mixdown to match drum_transcriber's `y_norm` scale
        mono_mix = np.mean(audio, axis=1, dtype=np.float32)
        drums_peak = float(np.max(np.abs(mono_mix))) if mono_mix.size else 0.0
        if drums_peak < 1e-4:
            return None
        inv_scale = 1.0 / drums_peak

        if on_progress:
            on_progress(70, "使用 6 軌 DrumSep 拆分大鼓／小鼓／Tom／Hi-Hat／Ride／Crash…")

        raw_stems = session.infer(audio, sample_rate=sr, progress=False)

        stems_mono: dict[str, np.ndarray] = {}
        rms_100fps: dict[str, np.ndarray] = {}
        onset_100fps: dict[str, np.ndarray] = {}
        raw_onset_100fps: dict[str, np.ndarray] = {}

        for name in SUB_STEM_NAMES:
            arr = raw_stems.get(name)
            if arr is None:
                mono = np.zeros(len(mono_mix), dtype=np.float32)
            else:
                arr_np = np.asarray(arr, dtype=np.float32)
                if arr_np.ndim == 2:
                    if arr_np.shape[0] == 2 and arr_np.shape[1] != 2:
                        mono = np.mean(arr_np, axis=0)
                    else:
                        mono = np.mean(arr_np, axis=1)
                else:
                    mono = arr_np.reshape(-1)
                mono = np.ascontiguousarray(mono * inv_scale, dtype=np.float32)
            stems_mono[name] = mono
            rms = _compute_rms_100fps(mono, sr=sr)
            ons_norm, ons_raw = _compute_onset_100fps(rms)
            rms_100fps[name] = rms
            onset_100fps[name] = ons_norm
            raw_onset_100fps[name] = ons_raw

        if on_progress:
            on_progress(76, "6 軌鼓件分離完成，進行雙軌 ADTOF 融合偵測…")

        return DrumSubStems(
            sr=sr,
            stems=stems_mono,
            rms_100fps=rms_100fps,
            onset_100fps=onset_100fps,
            raw_onset_100fps=raw_onset_100fps,
        )
    except Exception as exc:
        logger.warning("DrumSep 6-stem separation failed; continuing without sub-stems: %s", exc)
        return None
