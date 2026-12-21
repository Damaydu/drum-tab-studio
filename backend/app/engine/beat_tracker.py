from __future__ import annotations

import importlib.util
import logging
import threading
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Literal

import librosa
import numpy as np
import soundfile as sf

logger = logging.getLogger(__name__)

_BEAT_THIS_LOCK = threading.Lock()
_BEAT_THIS_MODEL: Any = None

TempoMode = Literal["auto", "ballad"]


@dataclass
class BeatGrid:
    bpm: float
    beats_per_bar: int
    beat_times_s: list[float]
    downbeat_times_s: list[float]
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
            device = "cpu"
        _BEAT_THIS_MODEL = Audio2Beats(checkpoint_path="final0", device=device, dbn=False)
        return _BEAT_THIS_MODEL


def _run_beat_this(original_wav: Path) -> tuple[np.ndarray, np.ndarray, float]:
    audio, sr = sf.read(str(original_wav), dtype="float32")
    duration_s = len(audio) / float(sr) if sr > 0 else 0.0
    model = _get_beat_this_model()
    beats, downbeats = model(audio, sr)
    return np.asarray(beats, dtype=np.float64), np.asarray(downbeats, dtype=np.float64), duration_s


def _halve_beat_sequence(
    beat_list: list[float],
    downbeats: list[float],
    med_ibi: float,
) -> tuple[list[float], list[float]]:
    """Fold a double-time beat sequence (e.g. 129 BPM -> 65 BPM) onto every 2nd beat aligned to downbeats."""
    if len(beat_list) < 4:
        return beat_list, downbeats

    beats_arr = np.asarray(beat_list, dtype=np.float64)
    parity_votes = [0, 0]
    tol = min(0.08, med_ibi * 0.35)
    for db_t in downbeats:
        idx = int(np.argmin(np.abs(beats_arr - db_t)))
        if abs(beats_arr[idx] - db_t) <= tol:
            parity_votes[idx % 2] += 1
    best_parity = 0 if parity_votes[0] >= parity_votes[1] else 1
    halved_beats = [beat_list[i] for i in range(best_parity, len(beat_list), 2)]

    # Keep downbeats that align with the halved beat grid (and collapse consecutive 2-beat DBs into 4-beat bars)
    if downbeats and halved_beats:
        hb_arr = np.asarray(halved_beats, dtype=np.float64)
        new_dbs: list[float] = []
        for db_t in downbeats:
            idx = int(np.argmin(np.abs(hb_arr - db_t)))
            if abs(hb_arr[idx] - db_t) <= med_ibi * 0.65:
                t_snap = float(hb_arr[idx])
                if not new_dbs or abs(t_snap - new_dbs[-1]) > med_ibi * 1.2:
                    new_dbs.append(t_snap)
        # If Beat This! placed downbeats every 2 halved-beats (4 double-time beats), fold to every 2nd downbeat
        if len(new_dbs) >= 4:
            db_beat_idxs = [int(np.argmin(np.abs(hb_arr - d))) for d in new_dbs]
            db_gaps = np.diff(db_beat_idxs)
            if len(db_gaps) and float(np.median(db_gaps)) <= 2.2:
                new_dbs = new_dbs[::2]
        return halved_beats, new_dbs
    return halved_beats, downbeats


def build_measures_from_beats(
    beat_list: list[float],
    downbeats: list[float],
    beats_per_bar: int,
    duration_s: float,
    med_ibi: float,
    allow_meter_changes: bool = True,
    drum_onset_times_s: list[float] | None = None,
) -> list[dict]:
    """Segment a beat grid into measures, supporting verified mid-song meter changes (e.g. 2/4 bar in 4/4)
    and avoiding spurious pickup bars during silent intros.
    """
    if not beat_list:
        return []

    n_beats = len(beat_list)
    beats_arr = np.asarray(beat_list, dtype=np.float64)
    tol = min(0.085, med_ibi * 0.28)

    # Map neural downbeats to exact beat indices
    db_indices: list[int] = []
    for db_t in downbeats:
        idx = int(np.argmin(np.abs(beats_arr - db_t)))
        if abs(beats_arr[idx] - db_t) <= tol:
            if not db_indices or idx > db_indices[-1]:
                db_indices.append(idx)

    # Find dominant global downbeat phase among neural downbeats
    if len(db_indices) >= 2:
        votes = np.zeros(beats_per_bar, dtype=np.float64)
        for bi in db_indices:
            votes[bi % beats_per_bar] += 1.0
        primary_phase = int(np.argmax(votes))
    else:
        primary_phase = 0

    # Determine first active audio/drum time so we never emit a fake 2/4 pickup in a silent intro
    first_drum_t = min(drum_onset_times_s) if drum_onset_times_s else None

    # Identify verified mid-song meter change points (phase shifts in Beat This! downbeats)
    # Example: downbeats at ...44, 48, 52 (phase 0) -> 54, 58, 62, 66 (phase 2) => bar at 52..54 is 2/4!
    bar_starts: list[int] = []
    if allow_meter_changes and beats_per_bar >= 3 and len(db_indices) >= 4:
        # Filter to clean bar-start anchors from db_indices
        cur_phase = db_indices[0] % beats_per_bar
        # Verify initial phase over first few downbeats
        early_votes = np.zeros(beats_per_bar, dtype=np.int32)
        for bi in db_indices[: min(8, len(db_indices))]:
            early_votes[bi % beats_per_bar] += 1
        cur_phase = int(np.argmax(early_votes))

        # Start from earliest beat index matching cur_phase
        start_idx = cur_phase
        # If there's a silent intro (first drum hit > 2 bars in), backfill in full beats_per_bar steps
        # instead of inserting a spurious 2/4 pickup at bar 1!
        if start_idx > 0 and first_drum_t is not None and beat_list[start_idx] < first_drum_t - med_ibi * 1.5:
            # Shift beat_list or simply drop the leading partial silent beats so bar 1 is clean 4/4
            pass
        elif start_idx > 0:
            bar_starts.append(0)

        bar_starts.append(start_idx)
        cur = start_idx

        db_set = set(db_indices)
        while cur + beats_per_bar <= n_beats:
            # Check if a verified mid-song phase shift occurs inside (cur, cur + beats_per_bar)
            shifted_to: int | None = None
            for cand in range(cur + 2, min(n_beats, cur + beats_per_bar)):
                if cand not in db_set:
                    continue
                new_phase = cand % beats_per_bar
                if new_phase == cur_phase:
                    continue
                # Verify that the new phase holds for >= 2 subsequent bars (and old phase stops)
                confirm_new = sum(
                    1
                    for k in range(1, 5)
                    if (cand + k * beats_per_bar) in db_set
                )
                confirm_old = sum(
                    1
                    for k in range(1, 4)
                    if (cur + k * beats_per_bar) in db_set
                )
                # Only allow real mid-song meter change near/after active music (not inside silent intro)
                is_silent_intro = (
                    first_drum_t is not None and beat_list[cand] < first_drum_t - med_ibi * 4.0
                )
                if not is_silent_intro and confirm_new >= 2 and confirm_new > confirm_old:
                    shifted_to = cand
                    cur_phase = new_phase
                    break

            if shifted_to is not None:
                cur = shifted_to
                bar_starts.append(cur)
            else:
                cur += beats_per_bar
                if cur < n_beats:
                    bar_starts.append(cur)
    else:
        # Uniform meter segmentation
        start_idx = primary_phase
        if start_idx > 0 and not (first_drum_t is not None and beat_list[start_idx] < first_drum_t - med_ibi * 1.5):
            bar_starts.append(0)
        cur = start_idx
        while cur < n_beats:
            bar_starts.append(cur)
            cur += beats_per_bar

    # Deduplicate and build measure dicts
    bar_starts = sorted(set(i for i in bar_starts if 0 <= i < n_beats))
    measures: list[dict] = []
    for m_pos, bi0 in enumerate(bar_starts):
        bi1 = bar_starts[m_pos + 1] if m_pos + 1 < len(bar_starts) else n_beats
        chunk = beat_list[bi0:bi1]
        if not chunk:
            continue
        actual_bpb = len(chunk)
        # Pad final trailing short bar up to beats_per_bar if at end of track
        if m_pos == len(bar_starts) - 1 and actual_bpb < beats_per_bar:
            end_ms = round(max(duration_s, chunk[0] + beats_per_bar * med_ibi) * 1000.0, 1)
            while len(chunk) < beats_per_bar:
                chunk.append(chunk[-1] + med_ibi)
            actual_bpb = beats_per_bar
        else:
            end_ms = (
                round(beat_list[bi1] * 1000.0, 1)
                if bi1 < n_beats
                else round(max(duration_s, chunk[-1] + med_ibi) * 1000.0, 1)
            )
        is_pickup = (m_pos == 0) and (actual_bpb < beats_per_bar)
        measures.append(
            {
                "measure_index": m_pos + 1,
                "start_ms": round(chunk[0] * 1000.0, 1),
                "end_ms": end_ms,
                "beats_per_bar": actual_bpb,
                "pickup": is_pickup,
                "beat_times_ms": [round(t * 1000.0, 1) for t in chunk],
                "notes": [],
            }
        )
    return measures


def track_beats(
    drums_wav: Path,
    original_wav: Path,
    beats_per_bar: int = 4,
    sr: int = 22050,
    use_neural: bool = True,
    tempo_mode: TempoMode = "auto",
) -> BeatGrid:
    """Track beats, downbeats, tempo curve, and measure boundaries.

    Supports `tempo_mode="ballad"` (55–95 BPM preference for slow songs so 65 BPM ballads
    don't double-time to 130 BPM) and verified mid-song meter changes (e.g., 2/4 bars inside 4/4).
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
        beat_list = [float(t) for t in beat_times if 0.0 <= t < duration_s + 0.05]
        downbeat_list = [float(t) for t in (neural_downbeats if neural_downbeats is not None else []) if 0.0 <= t < duration_s + 0.05]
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
            bpm = round(float(np.atleast_1d(tempo)[0]), 2)
            beat_times = librosa.frames_to_time(beat_frames, sr=sr, hop_length=hop)
            if len(beat_times) < 4:
                beat_dur = 60.0 / max(bpm, 60.0)
                beat_times = np.arange(0.0, duration_s, beat_dur)
        beat_list = [float(t) for t in beat_times if 0.0 <= t < duration_s + 0.05]
        med_ibi = float(np.median(np.diff(beat_list))) if len(beat_list) >= 2 else (60.0 / max(bpm, 60.0))
        downbeat_list = []

    duration_ms = int(round(duration_s * 1000))

    # Apply explicit ballad tempo-octave folding (55-95 BPM preference!)
    if tempo_mode == "ballad" and bpm > 100.0 and len(beat_list) >= 8:
        beat_list, downbeat_list = _halve_beat_sequence(beat_list, downbeat_list, med_ibi)
        med_ibi *= 2.0
        bpm = round(bpm / 2.0, 2)
    elif bpm > 210.0 and len(beat_list) >= 8:
        beat_list, downbeat_list = _halve_beat_sequence(beat_list, downbeat_list, med_ibi)
        med_ibi *= 2.0
        bpm = round(bpm / 2.0, 2)
    elif bpm < 48.0:
        # Interpolate midpoints if extremely slow half-beat tracking
        doubled: list[float] = []
        for i, t in enumerate(beat_list):
            doubled.append(t)
            if i + 1 < len(beat_list):
                doubled.append(0.5 * (t + beat_list[i + 1]))
        beat_list = doubled
        med_ibi *= 0.5
        bpm = round(bpm * 2.0, 2)

    # Backfill leading beats to cover start of audio cleanly
    if not beat_list:
        beat_list = [0.0]
    while beat_list[0] > med_ibi * 1.15:
        beat_list.insert(0, max(0.0, beat_list[0] - med_ibi))
    while beat_list[-1] + med_ibi < duration_s:
        beat_list.append(beat_list[-1] + med_ibi)

    # Estimate rough drum activity start time so silent intros don't create bogus 2/4 pickups
    drum_activity_times = _rough_drum_activity_times(drums_wav)

    # Fallback downbeat estimation when neural downbeats unavailable
    if len(downbeat_list) < 2:
        y_d, _ = librosa.load(str(drums_wav), sr=sr, mono=True)
        phase = _estimate_downbeat_phase(y_d, sr, beat_list, beats_per_bar)
        downbeat_list = [beat_list[i] for i in range(phase, len(beat_list), beats_per_bar)]

    measures = build_measures_from_beats(
        beat_list=beat_list,
        downbeats=downbeat_list,
        beats_per_bar=beats_per_bar,
        duration_s=duration_s,
        med_ibi=med_ibi,
        allow_meter_changes=True,
        drum_onset_times_s=drum_activity_times,
    )

    bpm_curve: list[dict] = []
    for i, t in enumerate(beat_list):
        if i + 1 < len(beat_list):
            dt = max(beat_list[i + 1] - t, 0.15)
            local_bpm = round(60.0 / dt, 2)
        else:
            local_bpm = bpm
        bpm_curve.append({"time_ms": round(t * 1000.0, 1), "bpm": local_bpm})

    return BeatGrid(
        bpm=bpm,
        beats_per_bar=beats_per_bar,
        beat_times_s=beat_list,
        downbeat_times_s=downbeat_list,
        bpm_curve=bpm_curve,
        measures=measures,
        duration_ms=duration_ms,
        engine_name=engine_name,
    )


def _rough_drum_activity_times(drums_wav: Path) -> list[float]:
    try:
        y, sr = sf.read(str(drums_wav), dtype="float32")
        if y.ndim == 2:
            y = np.mean(y, axis=1)
        if len(y) < sr // 2:
            return []
        frame = max(1, int(0.25 * sr))
        n_frames = len(y) // frame
        rms = np.sqrt(np.mean(y[: n_frames * frame].reshape(n_frames, frame) ** 2, axis=1))
        peak = float(np.percentile(rms, 95))
        if peak < 1e-4:
            return []
        active = np.where(rms >= peak * 0.14)[0]
        return [float(i * 0.25) for i in active]
    except Exception:
        return []


def _estimate_downbeat_phase(
    y: np.ndarray,
    sr: int,
    beat_times: list[float],
    beats_per_bar: int,
) -> int:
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
