from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path

import librosa
import numpy as np


@dataclass
class BeatGrid:
    bpm: float
    beats_per_bar: int
    beat_times_s: list[float]
    bpm_curve: list[dict]
    measures: list[dict]
    duration_ms: int


def track_beats(
    drums_wav: Path,
    original_wav: Path,
    beats_per_bar: int = 4,
    sr: int = 22050,
) -> BeatGrid:
    """Track beats, tempo curve, and measure boundaries from drums + original audio."""
    y_drums, _ = librosa.load(str(drums_wav), sr=sr, mono=True)
    y_orig, _ = librosa.load(str(original_wav), sr=sr, mono=True)
    duration_s = max(len(y_drums), len(y_orig)) / float(sr)
    duration_ms = int(round(duration_s * 1000))

    # Blend drums onset (70%) + original onset (30%) for robust beat tracking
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

        # Fallback uniform grid if beat tracker found too few beats
        if len(beat_times) < 4:
            beat_dur = 60.0 / max(bpm, 60.0)
            beat_times = np.arange(0.0, duration_s, beat_dur)

    # Extend beat grid cleanly to cover end of track
    beat_list = [float(t) for t in beat_times if 0.0 <= t < duration_s + 0.05]
    if len(beat_list) >= 2:
        med_ibi = float(np.median(np.diff(beat_list)))
    else:
        med_ibi = 60.0 / max(bpm, 60.0)

    # Backfill if first beat is late (> 1.2 * ibi)
    while beat_list and beat_list[0] > med_ibi * 1.15:
        beat_list.insert(0, max(0.0, beat_list[0] - med_ibi))
    if not beat_list:
        beat_list = [0.0]
    while beat_list[-1] + med_ibi < duration_s:
        beat_list.append(beat_list[-1] + med_ibi)

    # Estimate downbeat phase (0 .. beats_per_bar-1) using low-frequency kick energy on each beat
    downbeat_offset = _estimate_downbeat_phase(y_drums, sr, beat_list, beats_per_bar)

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
    if downbeat_offset > 0 and downbeat_offset < len(beat_list):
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
    )


def _estimate_downbeat_phase(
    y: np.ndarray,
    sr: int,
    beat_times: list[float],
    beats_per_bar: int,
) -> int:
    """Estimate which beat index (0..beats_per_bar-1) aligns best with bar downbeats."""
    if len(beat_times) < beats_per_bar * 2:
        return 0
    # Low-pass energy around 40-150Hz emphasizes kick drum downbeats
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
    # Only shift away from 0 if the winning phase is clearly stronger (>15%)
    if best != 0 and phase_scores[best] > phase_scores[0] * 1.15:
        return best
    return 0
