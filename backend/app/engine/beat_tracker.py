from __future__ import annotations

import importlib.util
import logging
import threading
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import librosa
import numpy as np
import soundfile as sf

logger = logging.getLogger(__name__)

_BEAT_THIS_LOCK = threading.Lock()
_BEAT_THIS_MODEL: Any = None


@dataclass
class BeatGrid:
    bpm: float
    beats_per_bar: int
    beat_times_s: list[float]
    bpm_curve: list[dict]
    measures: list[dict]
    duration_ms: int
    engine_name: str = "librosa-onset"


def is_beat_this_available() -> bool:
    return (
        importlib.util.find_spec("beat_this") is not None
        and importlib.util.find_spec("torch") is not None
    )


def _get_beat_this_model() -> Any:
    global _BEAT_THIS_MODEL
    if _BEAT_THIS_MODEL is not None:
        return _BEAT_THIS_MODEL
    with _BEAT_THIS_LOCK:
        if _BEAT_THIS_MODEL is not None:
            return _BEAT_THIS_MODEL
        import torch
        from beat_this.inference import Audio2Beats

        device = "cuda" if torch.cuda.is_available() else "cpu"
        if hasattr(torch.backends, "mps") and torch.backends.mps.is_available():
            # Beat This! runs reliably on CPU/CUDA; CPU avoids rare MPS FFT ops issues
            device = "cpu"
        _BEAT_THIS_MODEL = Audio2Beats(checkpoint_path="final0", device=device, dbn=False)
        return _BEAT_THIS_MODEL


def _run_beat_this(original_wav: Path) -> tuple[np.ndarray, np.ndarray, float]:
    audio, sr = sf.read(str(original_wav), dtype="float32")
    duration_s = len(audio) / float(sr) if sr > 0 else 0.0
    model = _get_beat_this_model()
    beats, downbeats = model(audio, sr)
    return np.asarray(beats, dtype=np.float64), np.asarray(downbeats, dtype=np.float64), duration_s


def track_beats(
    drums_wav: Path,
    original_wav: Path,
    beats_per_bar: int = 4,
    sr: int = 22050,
    use_neural: bool = True,
) -> BeatGrid:
    """Track beats, downbeats, tempo curve, and measure boundaries.

    Prefers CPJKU's Beat This! (`final0`, ISMIR 2024) for high-accuracy beat/downbeat
    tracking without madmom, falling back cleanly to librosa onset tracking if unavailable.
    """
    neural_beats: np.ndarray | None = None
    neural_downbeats: np.ndarray | None = None
    duration_s = 0.0
    engine_name = "librosa-onset"

    if use_neural and is_beat_this_available():
        try:
            b, db, dur = _run_beat_this(original_wav)
            if len(b) >= 4 and dur >= 0.5:
                neural_beats = b
                neural_downbeats = db
                duration_s = dur
                engine_name = "beat-this-final0"
        except Exception as exc:
            logger.warning("Beat This! failed, falling back to librosa: %s", exc)

    if neural_beats is not None:
        beat_times = neural_beats
        diffs = np.diff(beat_times)
        valid_diffs = diffs[(diffs > 0.18) & (diffs < 1.5)]
        med_ibi = float(np.median(valid_diffs)) if len(valid_diffs) else 0.5
        bpm = round(60.0 / med_ibi, 2)
        while bpm < 55:
            bpm *= 2.0
        while bpm > 215:
            bpm /= 2.0
        bpm = round(bpm, 2)
        beat_list = [float(t) for t in beat_times if 0.0 <= t < duration_s + 0.05]
    else:
        y_drums, _ = librosa.load(str(drums_wav), sr=sr, mono=True)
        y_orig, _ = librosa.load(str(original_wav), sr=sr, mono=True)
        duration_s = max(len(y_drums), len(y_orig)) / float(sr)
        hop = 512
        onset_d = librosa.onset.onset_strength(y=y_drums, sr=sr, hop_length=hop)
        onset_o = librosa.onset.onset_strength(y=y_orig, sr=sr, hop_length=hop)
        n = min(len(onset_d), len(onset_o))
        onset_env = 0.7 * onset_d[:n] + 0.3 * onset_o[:n]

        if np.max(onset_env) < 1e-6 or duration_s < 0.5:
            bpm = 120.0
            beat_times = np.arange(0.0, max(duration_s, 2.0), 0.5)
        else:
            tempo, beat_frames = librosa.beat.beat_track(
                onset_envelope=onset_env,
                sr=sr,
                hop_length=hop,
                trim=False,
            )
            tempo_val = float(np.atleast_1d(tempo)[0])
            if tempo_val < 55:
                tempo_val *= 2.0
            elif tempo_val > 210:
                tempo_val /= 2.0
            bpm = round(tempo_val, 2)
            beat_times = librosa.frames_to_time(beat_frames, sr=sr, hop_length=hop)
            if len(beat_times) < 4:
                beat_dur = 60.0 / max(bpm, 60.0)
                beat_times = np.arange(0.0, duration_s, beat_dur)
        beat_list = [float(t) for t in beat_times if 0.0 <= t < duration_s + 0.05]
        med_ibi = float(np.median(np.diff(beat_list))) if len(beat_list) >= 2 else (60.0 / max(bpm, 60.0))

    duration_ms = int(round(duration_s * 1000))

    # Backfill leading silent measures so bar 1 aligns cleanly near 0s
    if not beat_list:
        beat_list = [0.0]
    while beat_list[0] > med_ibi * 1.15:
        beat_list.insert(0, max(0.0, beat_list[0] - med_ibi))
    while beat_list[-1] + med_ibi < duration_s:
        beat_list.append(beat_list[-1] + med_ibi)

    # Determine downbeat phase (0 .. beats_per_bar-1)
    if neural_downbeats is not None and len(neural_downbeats) >= 2:
        downbeat_offset = _align_phase_from_downbeats(beat_list, neural_downbeats, beats_per_bar, med_ibi)
    else:
        y_drums_low, _ = librosa.load(str(drums_wav), sr=sr, mono=True)
        downbeat_offset = _estimate_downbeat_phase(y_drums_low, sr, beat_list, beats_per_bar)

    # Build bpm_curve [{time_ms, bpm}]
    bpm_curve: list[dict] = []
    for i, t in enumerate(beat_list):
        if i + 1 < len(beat_list):
            dt = max(beat_list[i + 1] - t, 0.15)
            local_bpm = round(60.0 / dt, 2)
        else:
            local_bpm = bpm
        bpm_curve.append({"time_ms": round(t * 1000.0, 1), "bpm": local_bpm})

    # Segment into measures (with optional pickup measure if downbeat_offset > 0)
    measures: list[dict] = []
    idx = 0
    m_num = 1
    if 0 < downbeat_offset < len(beat_list):
        start_ms = round(beat_list[0] * 1000.0, 1)
        end_ms = round(beat_list[downbeat_offset] * 1000.0, 1)
        measures.append(
            {
                "measure_index": m_num,
                "start_ms": start_ms,
                "end_ms": end_ms,
                "beats_per_bar": downbeat_offset,
                "pickup": True,
                "beat_times_ms": [round(t * 1000.0, 1) for t in beat_list[:downbeat_offset]],
                "notes": [],
            }
        )
        idx = downbeat_offset
        m_num += 1

    while idx < len(beat_list):
        chunk = beat_list[idx : idx + beats_per_bar]
        if not chunk:
            break
        start_ms = round(chunk[0] * 1000.0, 1)
        if idx + beats_per_bar < len(beat_list):
            end_ms = round(beat_list[idx + beats_per_bar] * 1000.0, 1)
        else:
            end_ms = round(max(duration_s, chunk[-1] + med_ibi) * 1000.0, 1)
        measures.append(
            {
                "measure_index": m_num,
                "start_ms": start_ms,
                "end_ms": end_ms,
                "beats_per_bar": beats_per_bar,
                "pickup": False,
                "beat_times_ms": [round(t * 1000.0, 1) for t in chunk],
                "notes": [],
            }
        )
        idx += beats_per_bar
        m_num += 1

    return BeatGrid(
        bpm=bpm,
        beats_per_bar=beats_per_bar,
        beat_times_s=beat_list,
        bpm_curve=bpm_curve,
        measures=measures,
        duration_ms=duration_ms,
        engine_name=engine_name,
    )


def _align_phase_from_downbeats(
    beat_times: list[float],
    downbeats: np.ndarray,
    beats_per_bar: int,
    med_ibi: float,
) -> int:
    """Vote across all neural downbeats to find the dominant bar-1 beat phase."""
    if not beat_times or len(downbeats) == 0 or beats_per_bar <= 1:
        return 0
    beats_arr = np.asarray(beat_times, dtype=np.float64)
    tol = min(0.08, med_ibi * 0.25)
    votes = np.zeros(beats_per_bar, dtype=np.float64)
    for db_t in downbeats:
        idx = int(np.argmin(np.abs(beats_arr - db_t)))
        if abs(beats_arr[idx] - db_t) <= tol:
            votes[idx % beats_per_bar] += 1.0
    if float(np.max(votes)) <= 0:
        return 0
    return int(np.argmax(votes))


def _estimate_downbeat_phase(
    y: np.ndarray,
    sr: int,
    beat_times: list[float],
    beats_per_bar: int,
) -> int:
    """Estimate which beat index (0..beats_per_bar-1) aligns best with bar downbeats."""
    if len(beat_times) < beats_per_bar * 2:
        return 0
    S = np.abs(librosa.stft(y, n_fft=2048, hop_length=512))
    freqs = librosa.fft_frequencies(sr=sr, n_fft=2048)
    low_mask = (freqs >= 35) & (freqs <= 160)
    low_energy = np.mean(S[low_mask, :], axis=0)
    win_frames = max(1, int(0.04 * sr / 512))

    phase_scores = np.zeros(beats_per_bar, dtype=np.float64)
    for i, t in enumerate(beat_times[: beats_per_bar * 16]):
        fr = int(round(t * sr / 512))
        lo = max(0, fr - win_frames)
        hi = min(len(low_energy), fr + win_frames + 1)
        if hi > lo:
            phase_scores[i % beats_per_bar] += float(np.max(low_energy[lo:hi]))

    best = int(np.argmax(phase_scores))
    if best != 0 and phase_scores[best] > phase_scores[0] * 1.15:
        return best
    return 0
