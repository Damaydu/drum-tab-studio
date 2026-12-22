from __future__ import annotations

import importlib.util
import logging
import threading
from pathlib import Path
from typing import Any

import librosa
import numpy as np
from scipy.signal import butter, sosfiltfilt

from .base import CURRENT_TRANSCRIBER_VERSION, BaseDrumTranscriber, ProgressCallback, base_voice
from .beat_tracker import (
    BeatGrid,
    TempoMode,
    _halve_beat_sequence,
    build_measures_from_beats,
    track_beats,
)
from .drum_stem_sep import DrumSubStems, is_drumsep_available, separate_drum_sub_stems
from .groove_grammar import apply_drummer_groove_and_fill_grammar

logger = logging.getLogger(__name__)

_ADTOF_LOCK = threading.Lock()
_ADTOF_MODEL: Any = None

# ADTOF Frame_RNN 5 output channels: [Kick, Snare, Tom, Hi-Hat, Cymbal]
ADTOF_LABELS_5 = [35, 38, 47, 42, 49]
# Per-channel peak picker config: shorter pre_avg (0.03s) on Hi-Hat prevents steady 8ths from canceling out.
ADTOF_PEAK_CFG_5: dict[int, dict[str, float]] = {
    35: {"threshold": 0.20, "pre_avg": 0.08, "post_avg": 0.01, "combine": 0.030},
    38: {"threshold": 0.21, "pre_avg": 0.08, "post_avg": 0.01, "combine": 0.025},
    47: {"threshold": 0.25, "pre_avg": 0.08, "post_avg": 0.01, "combine": 0.030},
    42: {"threshold": 0.11, "pre_avg": 0.03, "post_avg": 0.01, "combine": 0.030},
    49: {"threshold": 0.22, "pre_avg": 0.08, "post_avg": 0.01, "combine": 0.040},
}


def is_adtof_available() -> bool:
    return (
        importlib.util.find_spec("adtof_pytorch") is not None
        and importlib.util.find_spec("torch") is not None
    )


def _get_adtof_model() -> Any:
    global _ADTOF_MODEL
    if _ADTOF_MODEL is not None:
        return _ADTOF_MODEL
    with _ADTOF_LOCK:
        if _ADTOF_MODEL is not None:
            return _ADTOF_MODEL
        import torch
        from adtof_pytorch import (
            calculate_n_bins,
            create_frame_rnn_model,
            get_default_weights_path,
            load_pytorch_weights,
        )

        device = "cuda" if torch.cuda.is_available() else "cpu"
        n_bins = calculate_n_bins()
        model = create_frame_rnn_model(n_bins)
        model.eval()
        weights_path = get_default_weights_path()
        if weights_path and Path(weights_path).exists():
            model = load_pytorch_weights(model, str(weights_path), strict=False)
        model.to(device)
        _ADTOF_MODEL = (model, device)
        return _ADTOF_MODEL


def _peak_pick_1d(
    activation: np.ndarray,
    threshold: float,
    fps: int = 100,
    pre_avg: float = 0.10,
    post_avg: float = 0.01,
    pre_max: float = 0.02,
    post_max: float = 0.01,
    combine: float = 0.025,
) -> list[tuple[float, float]]:
    """Lightweight ADTOF/madmom-equivalent peak picker returning [(time_s, peak_score)]."""
    act = np.asarray(activation, dtype=np.float32).reshape(-1)
    if act.size == 0:
        return []
    pre_avg_f = int(round(pre_avg * fps))
    post_avg_f = int(round(post_avg * fps))
    if pre_avg_f > 0 or post_avg_f > 0:
        kernel = np.ones(pre_avg_f + 1 + post_avg_f, dtype=np.float32)
        kernel /= kernel.size
        padded = np.pad(act, (pre_avg_f, post_avg_f), mode="edge")
        avg = np.convolve(padded, kernel, mode="valid")
        proc = np.maximum(0.0, act - avg)
    else:
        proc = act

    pre_max_f = int(round(pre_max * fps))
    post_max_f = int(round(post_max * fps))
    if pre_max_f > 0 or post_max_f > 0:
        size = pre_max_f + 1 + post_max_f
        padded = np.pad(proc, (pre_max_f, post_max_f), mode="edge")
        windows = np.stack([padded[k : k + len(proc)] for k in range(size)], axis=0)
        is_peak = (proc >= windows.max(axis=0)) & (proc >= threshold)
    else:
        is_peak = proc >= threshold

    idxs = np.where(is_peak)[0]
    if idxs.size == 0:
        return []

    combine_f = max(1, int(round(combine * fps)))
    kept: list[int] = []
    group = [int(idxs[0])]
    for i in idxs[1:]:
        ii = int(i)
        if ii - group[-1] <= combine_f:
            group.append(ii)
        else:
            kept.append(max(group, key=lambda k: float(proc[k])))
            group = [ii]
    kept.append(max(group, key=lambda k: float(proc[k])))
    return [(k / float(fps), float(act[k])) for k in kept]


def _bandpass(y: np.ndarray, sr: int, lo: float, hi: float) -> np.ndarray:
    nyq = sr * 0.5
    low = max(10.0, lo) / nyq
    high = min(nyq * 0.96, hi) / nyq
    if low >= high:
        return y
    sos = butter(4, [low, high], btype="band", output="sos")
    return sosfiltfilt(sos, y)


def _highpass(y: np.ndarray, sr: int, cutoff: float) -> np.ndarray:
    nyq = sr * 0.5
    sos = butter(4, min(nyq * 0.96, cutoff) / nyq, btype="high", output="sos")
    return sosfiltfilt(sos, y)


def _detect_band_onsets(
    y_band: np.ndarray,
    sr: int,
    hop: int = 256,
    delta: float = 0.13,
    wait_ms: float = 48.0,
) -> list[tuple[float, float]]:
    env = librosa.onset.onset_strength(y=y_band, sr=sr, hop_length=hop)
    peak = float(np.max(env))
    if peak < 1e-6:
        return []
    env_norm = env / peak
    wait_frames = max(1, int(round((wait_ms / 1000.0) * sr / hop)))
    frames = librosa.onset.onset_detect(
        onset_envelope=env_norm,
        sr=sr,
        hop_length=hop,
        pre_max=2,
        post_max=2,
        pre_avg=4,
        post_avg=4,
        delta=delta,
        wait=wait_frames,
    )
    out: list[tuple[float, float]] = []
    for fr in frames:
        t = float(librosa.frames_to_time(fr, sr=sr, hop_length=hop))
        strength = float(env_norm[min(fr, len(env_norm) - 1)])
        out.append((t, strength))
    return out


class ElevenClassDrumTranscriber(BaseDrumTranscriber):
    """Hybrid Neural (ADTOF-pytorch + Beat This!) + Precision Acoustic Sub-classifier.

    Improvements over v2.0:
    - `tempo_mode` ("auto" | "ballad") + automatic snare-backbeat tempo-octave verification
      (detects half-time 129 BPM ballad double-tracking and folds cleanly to 65 BPM).
    - Verified mid-song meter change support (e.g., 2/4 bar inside 4/4).
    - Higher Hi-Hat sensitivity + snare-masked 8th-note Hi-Hat recovery from raw ADTOF activations.
    - Strict precision gates on rare voices (`ride_bell`, `hihat_pedal`, `snare_rim`) to eliminate
      false triggers while keeping all 15 voices editable in the editor.
    - Silent intro/outro bleed suppression so piano/vocal intros stay clean multi-measure rests.
    """

    name = "adtof-neural-hybrid-15class"

    def __init__(self, use_neural: bool = True, tempo_mode: TempoMode = "auto") -> None:
        self.use_neural = use_neural
        self.tempo_mode: TempoMode = tempo_mode

    def transcribe(
        self,
        drums_wav: Path,
        original_wav: Path,
        beats_per_bar: int = 4,
        on_progress: ProgressCallback | None = None,
    ) -> dict:
        use_bt = self.use_neural
        if on_progress:
            on_progress(
                66,
                "使用 Beat This! 神經網路追蹤節拍與轉拍小節線…" if use_bt else "分析節拍、BPM 曲線與小節位置…",
            )

        sr = 44100
        y, _ = librosa.load(str(drums_wav), sr=sr, mono=True)
        grid = track_beats(
            drums_wav,
            original_wav,
            beats_per_bar=beats_per_bar,
            use_neural=use_bt,
            tempo_mode=self.tempo_mode,
        )

        peak_amp = float(np.max(np.abs(y))) if len(y) else 0.0
        raw_hits: list[dict] = []
        adtof_pred: np.ndarray | None = None
        sub_stems: DrumSubStems | None = None
        used_adtof = False

        if peak_amp > 1e-4:
            y_norm = y / peak_amp
            if self.use_neural and is_drumsep_available():
                sub_stems = separate_drum_sub_stems(drums_wav, on_progress=on_progress)

            if self.use_neural and is_adtof_available():
                try:
                    if on_progress:
                        on_progress(77, "使用雙軌 ADTOF 神經網路融合辨識鼓點與 6 軌音色驗證…")
                    raw_hits, adtof_pred = self._detect_neural_adtof_hits(
                        drums_wav, original_wav, y_norm, sr, sub_stems=sub_stems
                    )
                    used_adtof = True
                except Exception as exc:
                    logger.warning("ADTOF-pytorch inference failed, falling back to spectral DSP: %s", exc)

            if not used_adtof:
                if on_progress:
                    on_progress(75, "多頻段偵測鼓件打擊點與音色分類（DSP 模式）…")
                raw_hits = self._detect_spectral_dsp_hits(y_norm, sr)

            # Suppress stray bleed hits in silent intro/outro bars (e.g., 46-bar piano intro)
            raw_hits = self._filter_silent_bar_bleed(raw_hits, y_norm, sr, grid.measures)

            # Auto backbeat tempo-octave verification: if a slow ballad was double-tracked (e.g. 129 -> 65 BPM)
            if self.tempo_mode == "auto" and beats_per_bar == 4 and 112.0 <= grid.bpm <= 162.0:
                grid = self._maybe_fold_double_time_ballad(grid, raw_hits)

        if on_progress:
            on_progress(86, "套用爵士鼓節奏慣性、過門文法與雙手物理規則…")

        measures_out = self._quantize_hits_to_measures(raw_hits, grid.measures, grid.beats_per_bar)

        # Stage 4: Proactive Auto-Fill Hi-Hat + Fill Zone Grammar (v3.1-auto-hihat)
        if used_adtof or sub_stems is not None:
            measures_out = apply_drummer_groove_and_fill_grammar(
                measures_out,
                adtof_pred=adtof_pred,
                sub_stems=sub_stems,
                fps=100,
                proactive_ostinato=True,
            )

        if used_adtof and sub_stems is not None:
            engine_label = f"adtof+drumsep+{grid.engine_name}"
        elif used_adtof:
            engine_label = f"adtof+{grid.engine_name}"
        else:
            engine_label = f"spectral-dsp+{grid.engine_name}"

        return {
            "version": 2,
            "transcriber_version": CURRENT_TRANSCRIBER_VERSION if used_adtof else "v1-dsp",
            "tempo_mode": self.tempo_mode,
            "engine": engine_label,
            "beat_tracker": grid.engine_name,
            "bpm": grid.bpm,
            "beats_per_bar": grid.beats_per_bar,
            "duration_ms": grid.duration_ms,
            "swing": "off",
            "bpm_curve": grid.bpm_curve,
            "measures": measures_out,
        }

    def _filter_silent_bar_bleed(
        self,
        hits: list[dict],
        y_norm: np.ndarray,
        sr: int,
        measures: list[dict],
    ) -> list[dict]:
        """Remove faint Demucs stem-bleed false triggers inside silent intro/outro measures."""
        if not hits or not measures:
            return hits
        bar_rms: list[float] = []
        for m in measures:
            i0 = max(0, int((m["start_ms"] / 1000.0) * sr))
            i1 = min(len(y_norm), int((m["end_ms"] / 1000.0) * sr))
            seg = y_norm[i0:i1]
            bar_rms.append(float(np.sqrt(np.mean(seg**2))) if len(seg) > 64 else 0.0)
        nonzero = [r for r in bar_rms if r > 1e-4]
        if not nonzero:
            return hits
        ref_rms = float(np.percentile(nonzero, 80))
        quiet_thresh = ref_rms * 0.085
        silent_bars = {i for i, r in enumerate(bar_rms) if r < quiet_thresh}
        if not silent_bars:
            return hits

        kept: list[dict] = []
        for h in hits:
            m_idx = self._find_measure(measures, h["time_s"] * 1000.0)
            if m_idx is not None and m_idx in silent_bars:
                continue
            kept.append(h)
        return kept

    def _maybe_fold_double_time_ballad(self, grid: BeatGrid, raw_hits: list[dict]) -> BeatGrid:
        """Detect double-time ballad tracking (e.g., 129 BPM where snares hit once per bar
        and hi-hats fall mostly on quarter beats) and fold cleanly to half-time (65 BPM).
        """
        if len(grid.beat_times_s) < 16 or len(raw_hits) < 12:
            return grid

        probe_measures = self._quantize_hits_to_measures(raw_hits, grid.measures, grid.beats_per_bar)
        active_bars = [m for m in probe_measures if len(m["notes"]) >= 2]
        if len(active_bars) < 4:
            return grid

        # Check 1: Average snares per active 4/4 bar (double-time ballad has ~1 snare/bar instead of ~2)
        snare_counts = [
            sum(1 for n in m["notes"] if n["drum_class"] in ("snare", "snare_rim") and not n.get("ghost"))
            for m in active_bars
        ]
        bars_with_snare = [c for c in snare_counts if c > 0]
        if len(bars_with_snare) < 3:
            return grid
        single_snare_ratio = sum(1 for c in bars_with_snare if c == 1) / float(len(bars_with_snare))

        # Check 2: Are Hi-Hats / Rides predominantly on quarter beats (sub==0) rather than eighth offbeats (sub==2)?
        hh_onbeat = 0
        hh_offbeat = 0
        for m in active_bars:
            for n in m["notes"]:
                if n["drum_class"] in ("hihat", "hihat_open", "ride"):
                    sub = n["quantized_position"]["subdivision"]
                    if sub == 0:
                        hh_onbeat += 1
                    elif sub == 2:
                        hh_offbeat += 1
        hh_total = hh_onbeat + hh_offbeat
        onbeat_hh_ratio = (hh_onbeat / float(hh_total)) if hh_total >= 8 else 0.0

        if single_snare_ratio >= 0.62 and onbeat_hh_ratio >= 0.72:
            logger.info(
                "Auto-folding double-time ballad %.2f BPM -> %.2f BPM (single_snare=%.2f, onbeat_hh=%.2f)",
                grid.bpm,
                grid.bpm / 2.0,
                single_snare_ratio,
                onbeat_hh_ratio,
            )
            med_ibi = float(np.median(np.diff(grid.beat_times_s))) if len(grid.beat_times_s) >= 2 else 0.5
            halved_beats, halved_dbs = _halve_beat_sequence(grid.beat_times_s, grid.downbeat_times_s, med_ibi)
            new_ibi = med_ibi * 2.0
            new_bpm = round(grid.bpm / 2.0, 2)
            drum_times = [h["time_s"] for h in raw_hits]
            new_measures = build_measures_from_beats(
                beat_list=halved_beats,
                downbeats=halved_dbs,
                beats_per_bar=grid.beats_per_bar,
                duration_s=grid.duration_ms / 1000.0,
                med_ibi=new_ibi,
                allow_meter_changes=True,
                drum_onset_times_s=drum_times,
            )
            new_curve = []
            for i, t in enumerate(halved_beats):
                local_bpm = round(60.0 / max(halved_beats[i + 1] - t, 0.25), 2) if i + 1 < len(halved_beats) else new_bpm
                new_curve.append({"time_ms": round(t * 1000.0, 1), "bpm": local_bpm})
            return BeatGrid(
                bpm=new_bpm,
                beats_per_bar=grid.beats_per_bar,
                beat_times_s=halved_beats,
                downbeat_times_s=halved_dbs,
                bpm_curve=new_curve,
                measures=new_measures,
                duration_ms=grid.duration_ms,
                engine_name=grid.engine_name,
            )
        return grid

    @staticmethod
    def _augment_peaks_with_stem(
        peaks: list[tuple[float, float]],
        stem_onsets: list[tuple[float, float]],
        dedupe_s: float = 0.040,
    ) -> list[tuple[float, float]]:
        """Merge isolated sub-stem transient onsets into ADTOF peaks without duplicating hits."""
        merged = list(peaks)
        for t_s, st in stem_onsets:
            if not any(abs(pt - t_s) <= dedupe_s for pt, _ in merged):
                merged.append((t_s, max(0.18, float(st) * 0.55)))
        merged.sort(key=lambda x: x[0])
        return merged

    # ------------------------------------------------------------------
    # Dual-Pass Neural ADTOF-pytorch + 6-Stem DrumSep Fusion
    # ------------------------------------------------------------------
    def _detect_neural_adtof_hits(
        self,
        drums_wav: Path,
        original_wav: Path,
        y_norm: np.ndarray,
        sr: int,
        sub_stems: DrumSubStems | None = None,
    ) -> tuple[list[dict], np.ndarray]:
        import torch
        from adtof_pytorch import load_audio_for_model

        model, device = _get_adtof_model()
        x_drums = load_audio_for_model(str(drums_wav)).to(device)
        with torch.no_grad():
            pred_drums = model(x_drums).cpu().numpy()[0]  # [T1, 5] at 100 fps

        pred = pred_drums
        if original_wav is not None and Path(original_wav).exists() and Path(original_wav) != Path(drums_wav):
            try:
                x_mix = load_audio_for_model(str(original_wav)).to(device)
                with torch.no_grad():
                    pred_mix = model(x_mix).cpu().numpy()[0]  # [T2, 5] at 100 fps
                t_len = min(pred_drums.shape[0], pred_mix.shape[0])
                if t_len > 0:
                    pd = pred_drums[:t_len]
                    pm = pred_mix[:t_len]
                    fused = np.empty_like(pd)
                    # Kick (0) & Tom (2): trust isolated drums stem heavily so bass never false-triggers kicks
                    for ch in (0, 2):
                        fused[:, ch] = np.maximum(0.85 * pd[:, ch] + 0.15 * pm[:, ch], 0.90 * pd[:, ch])
                    # Snare (1), Hi-Hat (3), Cymbal (4): mix recovers soft ballad hats/crashes attenuated by Demucs
                    for ch in (1, 3, 4):
                        fused[:, ch] = np.maximum(0.68 * pd[:, ch] + 0.32 * pm[:, ch], 0.85 * pd[:, ch])
                    pred = fused
            except Exception as exc:
                logger.warning("ADTOF mix-pass failed; using drums-only activations: %s", exc)

        peaks_by_label: dict[int, list[tuple[float, float]]] = {}
        for ch_idx, lab in enumerate(ADTOF_LABELS_5):
            cfg = ADTOF_PEAK_CFG_5[lab]
            peaks_by_label[lab] = _peak_pick_1d(
                pred[:, ch_idx],
                threshold=cfg["threshold"],
                fps=100,
                pre_avg=cfg["pre_avg"],
                post_avg=cfg["post_avg"],
                combine=cfg["combine"],
            )

        # Direct 6-stem onset augmentation (captures snare-masked hats, rapid tom fills, missed crashes)
        if sub_stems is not None:
            hh_onsets = sub_stems.detect_stem_onsets("hh", delta=0.12, wait_ms=65.0, min_rms=0.014)
            peaks_by_label[42] = self._augment_peaks_with_stem(peaks_by_label[42], hh_onsets, dedupe_s=0.040)

            raw_tom_onsets = sub_stems.detect_stem_onsets("toms", delta=0.16, wait_ms=65.0, min_rms=0.028)
            tom_onsets = [
                (t_s, st)
                for t_s, st in raw_tom_onsets
                if sub_stems.attack_rms("toms", t_s) >= max(
                    sub_stems.attack_rms("kick", t_s), sub_stems.attack_rms("snare", t_s)
                ) * 0.85
            ]
            peaks_by_label[47] = self._augment_peaks_with_stem(peaks_by_label[47], tom_onsets, dedupe_s=0.040)

            raw_crash_onsets = sub_stems.detect_stem_onsets("crash", delta=0.20, wait_ms=180.0, min_rms=0.038)
            crash_onsets = [
                (t_s, st)
                for t_s, st in raw_crash_onsets
                if sub_stems.attack_rms("crash", t_s) > sub_stems.attack_rms("ride", t_s) * 1.2
                and sub_stems.attack_rms("crash", t_s) > sub_stems.attack_rms("hh", t_s) * 1.1
            ]
            peaks_by_label[49] = self._augment_peaks_with_stem(peaks_by_label[49], crash_onsets, dedupe_s=0.040)

        y_high = _highpass(y_norm, sr, 5000.0)
        y_snare_src = sub_stems.stems["snare"] if sub_stems is not None else y_norm
        y_tom_src = sub_stems.stems["toms"] if sub_stems is not None else y_norm
        y_ride_src = sub_stems.stems["ride"] if sub_stems is not None else y_norm
        y_snare_high = _highpass(y_snare_src, sr, 5000.0) if sub_stems is not None else y_high
        y_tom_high = _highpass(y_tom_src, sr, 5000.0) if sub_stems is not None else y_high
        y_ride_high = _highpass(y_ride_src, sr, 5000.0) if sub_stems is not None else y_high

        kick_items: list[tuple[float, float, dict, float]] = []
        snare_items: list[tuple[float, float, dict, float]] = []
        tom_items: list[tuple[float, float, dict]] = []
        hihat_items: list[tuple[float, float, dict]] = []
        cymbal_items: list[tuple[float, float, dict]] = []

        for t, score in peaks_by_label[35]:
            feat = self._extract_hit_features(y_norm, y_high, sr, t)
            if sub_stems is not None:
                k_rms = sub_stems.attack_rms("kick", t)
                if k_rms < 0.012:
                    continue
                kick_items.append((t, score, feat, k_rms))
            elif feat["rms"] >= 0.012:
                kick_items.append((t, score, feat, feat["rms"]))

        for t, score in peaks_by_label[38]:
            feat = self._extract_hit_features(y_snare_src, y_snare_high, sr, t)
            if sub_stems is not None:
                s_rms = sub_stems.attack_rms("snare", t)
                t_rms = sub_stems.attack_rms("toms", t)
                if s_rms < 0.010 and t_rms > s_rms * 2.0:
                    continue
                if s_rms < 0.010 and feat["rms"] < 0.010:
                    continue
                snare_items.append((t, score, feat, s_rms))
            elif feat["rms"] >= 0.012:
                snare_items.append((t, score, feat, feat["rms"]))

        for t, score in peaks_by_label[47]:
            feat = self._extract_hit_features(y_tom_src, y_tom_high, sr, t)
            if sub_stems is not None:
                t_rms = sub_stems.attack_rms("toms", t)
                k_rms = sub_stems.attack_rms("kick", t)
                s_rms = sub_stems.attack_rms("snare", t)
                if t_rms < 0.012 and (k_rms > t_rms * 2.2 or s_rms > t_rms * 2.2):
                    continue
                if t_rms >= 0.012 or feat["rms"] >= 0.018:
                    tom_items.append((t, score, feat))
            elif feat["rms"] >= 0.015:
                tom_items.append((t, score, feat))

        for t, score in peaks_by_label[42]:
            feat = self._extract_hit_features(y_norm, y_high, sr, t)
            if sub_stems is not None:
                hh_atk = sub_stems.attack_rms("hh", t)
                if hh_atk >= 0.005 or feat["high_rms"] >= 0.002 or feat["rms"] >= 0.006:
                    hihat_items.append((t, score, feat))
            elif feat["high_rms"] >= 0.002 or feat["rms"] >= 0.006:
                hihat_items.append((t, score, feat))

        for t, score in peaks_by_label[49]:
            feat = self._extract_hit_features(y_norm, y_high, sr, t)
            if sub_stems is not None:
                c_rms = sub_stems.attack_rms("crash", t)
                r_rms = sub_stems.attack_rms("ride", t)
                if max(c_rms, r_rms) >= 0.008 or feat["high_rms"] >= 0.006 or feat["rms"] >= 0.014:
                    cymbal_items.append((t, score, feat))
            elif feat["high_rms"] >= 0.006 or feat["rms"] >= 0.014:
                cymbal_items.append((t, score, feat))

        hits: list[dict] = []

        # 1. Kicks
        kick_p90 = float(np.percentile([r for _, _, _, r in kick_items], 90)) if kick_items else 0.35
        kick_p90 = max(kick_p90, 0.04)
        for t, score, _feat, k_rms in kick_items:
            rel = float(np.clip(k_rms / kick_p90, 0.2, 1.15))
            vel = float(np.clip(0.38 + 0.52 * rel + 0.1 * score, 0.25, 1.0))
            hits.append(
                {
                    "time_s": t,
                    "drum_class": "kick",
                    "velocity": round(vel, 3),
                    "flam": False,
                    "ghost": False,
                    "accent": False,
                    "roll": 0,
                    "drag": False,
                }
            )

        # 2. Snares -> snare / strict snare_rim + dynamic ghost & accent
        snare_med = float(np.median([r for _, _, _, r in snare_items])) if snare_items else 0.28
        snare_med = max(snare_med, 0.03)
        for t, score, feat, s_rms in snare_items:
            rel = s_rms / snare_med
            wire_to_body = feat["snare_wire_energy"] / (feat["mid_energy"] + 1e-9)
            is_rim = (
                feat["centroid"] > 4200.0
                and feat["crest"] > 6.8
                and feat["decay_ratio"] < 0.16
                and wire_to_body > 1.80
                and rel < 0.72
            )
            cls = "snare_rim" if is_rim else "snare"
            ghost = (cls == "snare") and (rel < 0.30)
            accent = (not ghost) and (rel > 1.40 and score > 0.60)
            vel = float(np.clip(0.22 if ghost else (0.94 if accent else 0.48 + 0.36 * min(rel, 1.3)), 0.16, 1.0))
            hits.append(
                {
                    "time_s": t,
                    "drum_class": cls,
                    "velocity": round(vel, 3),
                    "flam": False,
                    "ghost": ghost,
                    "accent": accent,
                    "roll": 0,
                    "drag": False,
                }
            )

        # 3. Toms -> song-adaptive pitch clustering measured from isolated toms stem when available
        tom_classes = self._classify_tom_pitches([f["low_mid_peak_hz"] for _, _, f in tom_items])
        tom_med = float(np.median([f["rms"] for _, _, f in tom_items])) if tom_items else 0.25
        tom_med = max(tom_med, 0.04)
        for (t, _score, feat), cls in zip(tom_items, tom_classes):
            rel = feat["rms"] / tom_med
            vel = float(np.clip(0.45 + 0.38 * min(rel, 1.3), 0.25, 1.0))
            hits.append(
                {
                    "time_s": t,
                    "drum_class": cls,
                    "velocity": round(vel, 3),
                    "flam": False,
                    "ghost": False,
                    "accent": rel > 1.45,
                    "roll": 0,
                    "drag": False,
                }
            )

        # 4. Cymbals -> Crash (cymbal) / Ride / Ultra-strict Ride Bell
        cym_times = [t for t, _, _ in cymbal_items]
        cym_med_hr = float(np.median([f["high_rms"] for _, _, f in cymbal_items])) if cymbal_items else 0.08
        for idx, (t, score, feat) in enumerate(cymbal_items):
            if sub_stems is not None:
                e_crash = sub_stems.attack_rms("crash", t)
                e_ride = sub_stems.attack_rms("ride", t)
                d_crash = sub_stems.transient_delta("crash", t)
                d_ride = sub_stems.transient_delta("ride", t)
            else:
                e_crash = 0.0
                e_ride = 0.0
                d_crash = 0.0
                d_ride = 0.0

            is_sub_crash = sub_stems is not None and (
                (d_crash > d_ride * 1.25 and d_crash >= 0.015)
                or (e_crash > e_ride * 1.35 and d_crash >= 0.010)
            )
            is_sub_ride = sub_stems is not None and not is_sub_crash and (
                (d_ride > d_crash * 1.15 and d_ride >= 0.006)
                or (e_ride > e_crash * 1.15)
            )

            if is_sub_crash:
                cls = "cymbal"
            elif is_sub_ride:
                r_feat = self._extract_hit_features(y_ride_src, y_ride_high, sr, t)
                r_bell_ratio = r_feat["bell_energy"] / (r_feat["high_energy"] + 1e-9)
                if (
                    r_bell_ratio > 1.50
                    and r_feat["bell_peak_prominence"] > 18.0
                    and r_feat["flatness"] < 0.085
                    and 2500.0 < r_feat["centroid"] < 4600.0
                ):
                    cls = "ride_bell"
                else:
                    cls = "ride"
            else:
                h_decay = feat["high_decay_ratio"]
                bell_ratio = feat["bell_energy"] / (feat["high_energy"] + 1e-9)
                prev_gap = t - cym_times[idx - 1] if idx > 0 else 9.9
                next_gap = cym_times[idx + 1] - t if idx + 1 < len(cym_times) else 9.9
                in_ride_groove = (0.14 <= prev_gap <= 0.95) and (0.14 <= next_gap <= 0.95)

                if (
                    bell_ratio > 1.50
                    and feat["bell_peak_prominence"] > 18.0
                    and feat["flatness"] < 0.085
                    and 2500.0 < feat["centroid"] < 4600.0
                ):
                    cls = "ride_bell"
                elif (
                    h_decay > 0.45
                    and feat["high_rms"] >= cym_med_hr * 1.12
                    and feat["mid_high_energy"] > feat["high_energy"] * 0.24
                    and not (in_ride_groove and feat["high_rms"] < cym_med_hr * 1.45)
                ):
                    cls = "cymbal"
                elif not in_ride_groove and h_decay > 0.34:
                    cls = "cymbal"
                else:
                    cls = "ride"

            vel = float(np.clip(0.52 + 0.38 * score, 0.32, 1.0))
            hits.append(
                {
                    "time_s": t,
                    "drum_class": cls,
                    "velocity": round(vel, 3),
                    "flam": False,
                    "ghost": False,
                    "accent": False,
                    "roll": 0,
                    "drag": False,
                }
            )

        # 5. Hi-Hats -> isolated hh stem sustain ratio prevents Crash wash from causing false open hats
        for t, score, feat in hihat_items:
            if sub_stems is not None:
                hh_atk = sub_stems.attack_rms("hh", t)
                hh_tail = sub_stems.tail_rms("hh", t)
                is_open = hh_atk > 0.022 and (hh_tail / (hh_atk + 1e-9)) > 0.46
            else:
                is_open = feat["high_decay_ratio"] > 0.44 and feat["high_rms"] > 0.030

            cls = "hihat_open" if is_open else "hihat"
            vel = float(np.clip(0.45 + 0.42 * score, 0.28, 0.95))
            hits.append(
                {
                    "time_s": t,
                    "drum_class": cls,
                    "velocity": round(vel, 3),
                    "flam": False,
                    "ghost": False,
                    "accent": False,
                    "roll": 0,
                    "drag": False,
                }
            )

        return self._dedupe_and_flam(hits), pred

    @staticmethod
    def _classify_tom_pitches(pitches_hz: list[float]) -> list[str]:
        if not pitches_hz:
            return []
        arr = np.asarray(pitches_hz, dtype=np.float64)
        if len(arr) >= 6 and (float(np.max(arr)) - float(np.min(arr))) >= 55.0:
            centers = np.array([95.0, 155.0, 225.0], dtype=np.float64)
            for _ in range(8):
                dists = np.abs(arr[:, None] - centers[None, :])
                labels = np.argmin(dists, axis=1)
                for k in range(3):
                    pts = arr[labels == k]
                    if len(pts):
                        centers[k] = float(np.median(pts))
            centers.sort()
            c_low = min(max(centers[0], 70.0), 130.0)
            c_mid = min(max(centers[1], c_low + 25.0), 205.0)
            c_hi = max(centers[2], c_mid + 25.0)
            t1 = 0.5 * (c_low + c_mid)
            t2 = 0.5 * (c_mid + c_hi)
        else:
            t1, t2 = 132.0, 195.0

        out: list[str] = []
        for f0 in arr:
            if f0 >= t2:
                out.append("tom")
            elif f0 >= t1:
                out.append("tom2")
            else:
                out.append("floor_tom")
        return out

    # ------------------------------------------------------------------
    # Pure CPU Spectral DSP fallback
    # ------------------------------------------------------------------
    def _detect_spectral_dsp_hits(self, y: np.ndarray, sr: int) -> list[dict]:
        y_low = _bandpass(y, sr, 30.0, 120.0)
        y_mid = _bandpass(y, sr, 95.0, 520.0)
        y_snare = _bandpass(y, sr, 750.0, 4800.0)
        y_high = _highpass(y, sr, 5500.0)

        low_onsets = _detect_band_onsets(y_low, sr, delta=0.14, wait_ms=70.0)
        mid_onsets = _detect_band_onsets(y_mid, sr, delta=0.14, wait_ms=60.0)
        snare_onsets = _detect_band_onsets(y_snare, sr, delta=0.12, wait_ms=52.0)
        high_onsets = _detect_band_onsets(y_high, sr, delta=0.09, wait_ms=48.0)

        hits: list[dict] = []

        for t, strength in low_onsets:
            feat = self._extract_hit_features(y, y_high, sr, t)
            if feat["rms"] < 0.03:
                continue
            if feat["low_ratio"] >= 0.22 and feat["sub_energy"] >= feat["tom_low_energy"] * 0.75:
                hits.append(self._make_hit(t, "kick", strength, feat))

        body_candidates = sorted(snare_onsets + mid_onsets, key=lambda x: x[0])
        merged_body: list[tuple[float, float]] = []
        for t, st in body_candidates:
            if merged_body and abs(t - merged_body[-1][0]) < 0.032:
                if st > merged_body[-1][1]:
                    merged_body[-1] = (t, st)
            else:
                merged_body.append((t, st))

        for t, strength in merged_body:
            feat = self._extract_hit_features(y, y_high, sr, t)
            if feat["rms"] < 0.032:
                continue
            if feat["low_ratio"] > 0.30 and feat["snare_wire_energy"] < feat["sub_energy"] * 0.15:
                continue
            if feat["high_ratio"] > 0.48 and feat["mid_energy"] < feat["high_energy"] * 0.18:
                continue

            wire_to_body = feat["snare_wire_energy"] / (feat["mid_energy"] + 1e-9)
            if wire_to_body >= 0.18 and feat["flatness"] >= 0.14:
                if feat["mid_energy"] < feat["high_energy"] * 0.10 and feat["high_ratio"] > 0.45:
                    continue
                if feat["centroid"] > 4200.0 and feat["crest"] > 6.8 and feat["decay_ratio"] < 0.16 and wire_to_body > 1.8:
                    cls = "snare_rim"
                else:
                    cls = "snare"
                hits.append(self._make_hit(t, cls, strength, feat))
            elif feat["flatness"] < 0.14 and feat["centroid"] < 2600.0 and feat["low_ratio"] < 0.25:
                f0 = feat["low_mid_peak_hz"]
                cls = "tom" if f0 >= 200.0 else ("tom2" if f0 >= 135.0 else "floor_tom")
                hits.append(self._make_hit(t, cls, strength, feat))

        for t, strength in high_onsets:
            feat = self._extract_hit_features(y, y_high, sr, t)
            if feat["high_rms"] < 0.010:
                continue
            if feat["high_ratio"] < 0.04 and feat["flatness"] < 0.12:
                continue

            h_decay = feat["high_decay_ratio"]
            bell_ratio = feat["bell_energy"] / (feat["high_energy"] + 1e-9)
            if h_decay > 0.52 and feat["high_rms"] > 0.075 and feat["mid_high_energy"] > feat["high_energy"] * 0.35:
                cls = "cymbal"
            elif bell_ratio > 1.50 and feat["bell_peak_prominence"] > 18.0 and feat["flatness"] < 0.085:
                cls = "ride_bell"
            elif h_decay > 0.36 and feat["mid_high_energy"] > feat["high_energy"] * 0.20:
                cls = "ride"
            elif h_decay > 0.44:
                cls = "hihat_open"
            else:
                cls = "hihat"
            hits.append(self._make_hit(t, cls, strength, feat))

        return self._dedupe_and_flam(hits)

    @staticmethod
    def _dedupe_and_flam(hits: list[dict]) -> list[dict]:
        hits.sort(key=lambda h: (h["time_s"], h["drum_class"]))
        filtered: list[dict] = []
        for h in hits:
            merged = False
            for prev in reversed(filtered[-10:]):
                dt = h["time_s"] - prev["time_s"]
                if dt > 0.055:
                    break
                if prev["drum_class"] == h["drum_class"]:
                    if dt < 0.018:
                        if h["velocity"] > prev["velocity"]:
                            prev["velocity"] = h["velocity"]
                        merged = True
                        break
                    elif dt <= 0.045 and prev["drum_class"] in ("snare", "tom", "tom2", "floor_tom"):
                        if prev["velocity"] < h["velocity"]:
                            h["flam"] = True
                            filtered.remove(prev)
                        else:
                            prev["flam"] = True
                            merged = True
                        break
            if not merged:
                filtered.append(h)
        return filtered

    def _extract_hit_features(self, y: np.ndarray, y_high: np.ndarray, sr: int, t: float) -> dict:
        idx = int(round(t * sr))
        attack_len = int(0.055 * sr)
        a0 = max(0, idx - int(0.004 * sr))
        a1 = min(len(y), idx + attack_len)
        seg = y[a0:a1]
        if len(seg) < 64:
            return {
                "rms": 0.0,
                "high_rms": 0.0,
                "crest": 1.0,
                "sub_energy": 0.0,
                "tom_low_energy": 0.0,
                "mid_energy": 0.0,
                "snare_wire_energy": 0.0,
                "bell_energy": 0.0,
                "bell_peak_prominence": 0.0,
                "mid_high_energy": 0.0,
                "high_energy": 0.0,
                "low_ratio": 0.0,
                "high_ratio": 0.0,
                "centroid": 0.0,
                "flatness": 0.0,
                "low_mid_peak_hz": 120.0,
                "decay_ratio": 0.0,
                "high_decay_ratio": 0.0,
            }

        win = seg * np.hanning(len(seg))
        spec = np.abs(np.fft.rfft(win))
        freqs = np.fft.rfftfreq(len(win), d=1.0 / sr)
        power = spec**2 + 1e-12
        total_p = float(np.sum(power))

        def band_p(lo: float, hi: float) -> float:
            m = (freqs >= lo) & (freqs < hi)
            return float(np.sum(power[m])) if np.any(m) else 0.0

        sub_e = band_p(30, 115)
        tom_low_e = band_p(90, 170)
        mid_e = band_p(130, 520)
        wire_e = band_p(900, 4800)
        bell_e = band_p(2200, 4400)
        mid_high_e = band_p(2500, 6500)
        high_e = band_p(5500, 16000)

        bell_mask = (freqs >= 2200) & (freqs <= 4500)
        if np.any(bell_mask):
            bp_arr = power[bell_mask]
            bell_peak_prominence = float(np.max(bp_arr) / (np.median(bp_arr) + 1e-12))
        else:
            bell_peak_prominence = 0.0

        lm_mask = (freqs >= 65) & (freqs <= 420)
        if np.any(lm_mask):
            lm_freqs = freqs[lm_mask]
            lm_spec = spec[lm_mask]
            low_mid_peak_hz = float(lm_freqs[int(np.argmax(lm_spec))])
        else:
            low_mid_peak_hz = 120.0

        centroid = float(np.sum(freqs * spec) / (np.sum(spec) + 1e-9))
        fl_mask = (freqs >= 500) & (freqs <= 12000)
        fl_p = power[fl_mask]
        flatness = float(np.exp(np.mean(np.log(fl_p))) / (np.mean(fl_p) + 1e-12)) if len(fl_p) else 0.0

        rms = float(np.sqrt(np.mean(seg**2)))
        crest = float(np.max(np.abs(seg)) / (rms + 1e-9))

        hi_atk = y_high[a0 : min(len(y_high), idx + int(0.035 * sr))]
        hi_tail = y_high[min(len(y_high), idx + int(0.095 * sr)) : min(len(y_high), idx + int(0.200 * sr))]
        high_rms = float(np.sqrt(np.mean(hi_atk**2))) if len(hi_atk) > 32 else 0.0
        if len(hi_tail) > 32 and high_rms > 1e-5:
            high_decay_ratio = float(np.sqrt(np.mean(hi_tail**2))) / (high_rms + 1e-9)
        else:
            high_decay_ratio = 0.0

        tail_all = y[min(len(y), idx + int(0.06 * sr)) : min(len(y), idx + int(0.13 * sr))]
        decay_ratio = float(np.sqrt(np.mean(tail_all**2))) / (rms + 1e-9) if len(tail_all) > 32 else 0.0

        return {
            "rms": rms,
            "high_rms": high_rms,
            "crest": crest,
            "sub_energy": sub_e,
            "tom_low_energy": tom_low_e,
            "mid_energy": mid_e,
            "snare_wire_energy": wire_e,
            "bell_energy": bell_e,
            "bell_peak_prominence": bell_peak_prominence,
            "mid_high_energy": mid_high_e,
            "high_energy": high_e,
            "low_ratio": sub_e / total_p,
            "high_ratio": high_e / total_p,
            "centroid": centroid,
            "flatness": flatness,
            "low_mid_peak_hz": low_mid_peak_hz,
            "decay_ratio": decay_ratio,
            "high_decay_ratio": high_decay_ratio,
        }

    def _make_hit(self, t: float, cls: str, strength: float, feat: dict) -> dict:
        vel = float(np.clip(0.2 + 0.8 * strength, 0.12, 1.0))
        ghost = cls == "snare" and (vel < 0.34 or feat["rms"] < 0.09)
        accent = vel > 0.88 and not ghost and cls == "snare"
        return {
            "time_s": t,
            "drum_class": cls,
            "velocity": round(vel, 3),
            "flam": False,
            "ghost": ghost,
            "accent": accent,
            "roll": 0,
            "drag": False,
        }

    def _quantize_hits_to_measures(
        self,
        raw_hits: list[dict],
        measures: list[dict],
        default_bpb: int,
    ) -> list[dict]:
        out_measures: list[dict] = []
        for m in measures:
            out_measures.append(
                {
                    "measure_index": m["measure_index"],
                    "start_ms": m["start_ms"],
                    "end_ms": m["end_ms"],
                    "beats_per_bar": m.get("beats_per_bar", default_bpb),
                    "pickup": bool(m.get("pickup", False)),
                    "hidden": False,
                    "notes": [],
                }
            )

        if not out_measures:
            return out_measures

        seen: dict[tuple, dict] = {}

        for hit in raw_hits:
            t_ms = hit["time_s"] * 1000.0
            m_idx = self._find_measure(out_measures, t_ms)
            if m_idx is None:
                continue
            m = out_measures[m_idx]
            bpb = m["beats_per_bar"]
            beat_times = measures[m_idx].get("beat_times_ms") or []
            m_dur = max(m["end_ms"] - m["start_ms"], 100.0)

            if len(beat_times) == bpb and bpb >= 1:
                beat_pos = 0.0
                for bi in range(bpb):
                    b_start = beat_times[bi]
                    b_end = beat_times[bi + 1] if bi + 1 < bpb else m["end_ms"]
                    if t_ms <= b_end or bi == bpb - 1:
                        frac = (t_ms - b_start) / max(b_end - b_start, 10.0)
                        beat_pos = bi + float(np.clip(frac, 0.0, 0.999))
                        break
            else:
                beat_pos = ((t_ms - m["start_ms"]) / m_dur) * bpb
                beat_pos = float(np.clip(beat_pos, 0.0, bpb - 0.001))

            beat_num = int(beat_pos) + 1
            frac_in_beat = beat_pos - int(beat_pos)

            straight_sub = int(round(frac_in_beat * 4))
            straight_err = abs(frac_in_beat - straight_sub / 4.0)
            trip_sub = int(round(frac_in_beat * 3))
            trip_err = abs(frac_in_beat - trip_sub / 3.0)

            if trip_sub in (1, 2) and trip_err < straight_err * 0.65 and trip_err < 0.075:
                sub = trip_sub
                sub_type = "triplet"
            else:
                if straight_sub >= 4:
                    beat_num += 1
                    sub = 0
                else:
                    sub = straight_sub
                sub_type = "straight"

            target_m_idx = m_idx
            if beat_num > bpb:
                if m_idx + 1 < len(out_measures):
                    target_m_idx = m_idx + 1
                    beat_num = 1
                    sub = 0
                    sub_type = "straight"
                else:
                    beat_num = bpb
                    sub = 3
                    sub_type = "straight"

            bv = base_voice(hit["drum_class"])
            key = (target_m_idx, beat_num, sub, sub_type, bv)
            note_obj = {
                "drum_class": hit["drum_class"],
                "original_time_ms": round(t_ms, 1),
                "velocity": hit["velocity"],
                "flam": hit["flam"],
                "ghost": hit["ghost"],
                "accent": hit["accent"],
                "roll": hit["roll"],
                "drag": hit["drag"],
                "quantized_position": {
                    "beat": beat_num,
                    "subdivision": sub,
                    "subdivision_type": sub_type,
                },
            }
            if key not in seen or note_obj["velocity"] > seen[key]["velocity"]:
                seen[key] = note_obj

        for (m_idx, _, _, _, _), note_obj in seen.items():
            out_measures[m_idx]["notes"].append(note_obj)

        for m in out_measures:
            m["notes"].sort(
                key=lambda n: (
                    n["quantized_position"]["beat"],
                    n["quantized_position"]["subdivision"]
                    / (3 if n["quantized_position"]["subdivision_type"] == "triplet" else 4),
                    n["drum_class"],
                )
            )
        return out_measures

    @staticmethod
    def _find_measure(measures: list[dict], t_ms: float) -> int | None:
        for i, m in enumerate(measures):
            if m["start_ms"] - 35.0 <= t_ms < m["end_ms"]:
                return i
        if measures and abs(t_ms - measures[-1]["end_ms"]) <= 45.0:
            return len(measures) - 1
        return None
