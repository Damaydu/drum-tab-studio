from __future__ import annotations

from pathlib import Path

import librosa
import numpy as np
from scipy.signal import butter, sosfiltfilt

from .base import BaseDrumTranscriber, ProgressCallback
from .beat_tracker import track_beats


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
    """Return list of (time_s, peak_strength_norm) for a frequency band."""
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
    """Multi-band spectral onset + calibrated timbre drum transcriber covering all 11 DrumSync classes.

    Classes:
      kick, snare, snare_rim, hihat, hihat_open, ride, ride_bell, cymbal, tom, tom2, floor_tom

    Outputs a DrumSync-compatible `sync_map.json` dict with quantized positions, velocities,
    ghost notes, accents, and flams. Designed behind `BaseDrumTranscriber` so a neural ADT
    checkpoint can be dropped in later with zero frontend or API changes.
    """

    name = "eleven-class-spectral-adt"

    def transcribe(
        self,
        drums_wav: Path,
        original_wav: Path,
        beats_per_bar: int = 4,
        on_progress: ProgressCallback | None = None,
    ) -> dict:
        if on_progress:
            on_progress(68, "分析節拍、BPM 曲線與小節位置…")

        sr = 44100
        y, _ = librosa.load(str(drums_wav), sr=sr, mono=True)
        grid = track_beats(drums_wav, original_wav, beats_per_bar=beats_per_bar)

        if on_progress:
            on_progress(75, "多頻段偵測 11 鼓件打擊點與音色分類…")

        peak_amp = float(np.max(np.abs(y)))
        raw_hits: list[dict] = []
        if peak_amp > 1e-4:
            y_norm = y / peak_amp
            raw_hits = self._detect_all_drum_hits(y_norm, sr)

        if on_progress:
            on_progress(86, "對齊節拍格線並辨識重音、鬼音與 Flam…")

        measures_out = self._quantize_hits_to_measures(raw_hits, grid.measures, grid.beats_per_bar)

        return {
            "version": 1,
            "engine": self.name,
            "bpm": grid.bpm,
            "beats_per_bar": grid.beats_per_bar,
            "duration_ms": grid.duration_ms,
            "swing": "off",
            "bpm_curve": grid.bpm_curve,
            "measures": measures_out,
        }

    def _detect_all_drum_hits(self, y: np.ndarray, sr: int) -> list[dict]:
        # 4 complementary acoustic bands
        y_low = _bandpass(y, sr, 30.0, 120.0)        # Kick sub-bass
        y_mid = _bandpass(y, sr, 95.0, 520.0)        # Toms & snare shell body
        y_snare = _bandpass(y, sr, 750.0, 4800.0)    # Snare wire / rimshot / ride bell
        y_high = _highpass(y, sr, 5500.0)            # Hi-hat / ride / crash cymbal

        low_onsets = _detect_band_onsets(y_low, sr, delta=0.14, wait_ms=70.0)
        mid_onsets = _detect_band_onsets(y_mid, sr, delta=0.14, wait_ms=60.0)
        snare_onsets = _detect_band_onsets(y_snare, sr, delta=0.12, wait_ms=52.0)
        high_onsets = _detect_band_onsets(y_high, sr, delta=0.10, wait_ms=48.0)

        hits: list[dict] = []

        # 1. Kick detector (strict sub-bass dominance so snare/floor-tom bleed never causes false kicks)
        for t, strength in low_onsets:
            feat = self._extract_hit_features(y, y_high, sr, t)
            if feat["rms"] < 0.03:
                continue
            if feat["low_ratio"] >= 0.22 and feat["sub_energy"] >= feat["tom_low_energy"] * 0.75:
                hits.append(self._make_hit(t, "kick", strength, feat))

        # 2. Snare / Rimshot / Toms detector (mid + snare wire bands merged)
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
            # Ignore pure kick hits (strong sub, negligible mid/wire)
            if feat["low_ratio"] > 0.30 and feat["snare_wire_energy"] < feat["sub_energy"] * 0.15:
                continue
            # Ignore pure hi-hat/cymbal hits (very high ratio, very weak mid shell energy)
            if feat["high_ratio"] > 0.48 and feat["mid_energy"] < feat["high_energy"] * 0.18:
                continue

            wire_to_body = feat["snare_wire_energy"] / (feat["mid_energy"] + 1e-9)

            # Snare vs Toms: calibrated on Demucs stems (snare has wire noise + high flatness; toms are tonal with low flatness)
            if wire_to_body >= 0.18 and feat["flatness"] >= 0.14:
                # Snare family
                if feat["mid_energy"] < feat["high_energy"] * 0.10 and feat["high_ratio"] > 0.45:
                    continue  # Pure cymbal/hi-hat transient
                if feat["centroid"] > 3800.0 and feat["crest"] > 5.8 and feat["decay_ratio"] < 0.20 and wire_to_body > 1.4:
                    cls = "snare_rim"
                else:
                    cls = "snare"
                hits.append(self._make_hit(t, cls, strength, feat))
            elif feat["flatness"] < 0.14 and feat["centroid"] < 2600.0 and feat["low_ratio"] < 0.25:
                # Tonal tom family separated by dominant fundamental peak in 70-420 Hz
                f0 = feat["low_mid_peak_hz"]
                if f0 >= 200.0:
                    cls = "tom"
                elif f0 >= 135.0:
                    cls = "tom2"
                else:
                    cls = "floor_tom"
                hits.append(self._make_hit(t, cls, strength, feat))

        # 3. Cymbals / Hi-Hat / Ride detector
        for t, strength in high_onsets:
            feat = self._extract_hit_features(y, y_high, sr, t)
            if feat["high_rms"] < 0.012:
                continue
            # Suppress pure tom hits with negligible high content
            if feat["high_ratio"] < 0.04 and feat["flatness"] < 0.12:
                continue

            h_decay = feat["high_decay_ratio"]  # [55..115ms] / [0..35ms] clean inter-hit decay
            bell_ratio = feat["bell_energy"] / (feat["high_energy"] + 1e-9)

            if h_decay > 0.52 and feat["high_rms"] > 0.075 and feat["mid_high_energy"] > feat["high_energy"] * 0.35:
                cls = "cymbal"      # Crash cymbal: strong broad high-mid sustain
            elif bell_ratio > 0.90 and feat["flatness"] < 0.15 and 2000.0 < feat["centroid"] < 5500.0:
                cls = "ride_bell"   # Metallic ping
            elif h_decay > 0.34 and feat["mid_high_energy"] > feat["high_energy"] * 0.18:
                cls = "ride"        # Sustained shimmer
            elif h_decay > 0.36:
                cls = "hihat_open"  # Open hi-hat sizzle
            else:
                cls = "hihat"       # Crisp closed hi-hat
            hits.append(self._make_hit(t, cls, strength, feat))

        # Chronological sort + flam detection (15-45ms same-voice pair)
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
        power = spec ** 2 + 1e-12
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

        lm_mask = (freqs >= 70) & (freqs <= 420)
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

        rms = float(np.sqrt(np.mean(seg ** 2)))
        crest = float(np.max(np.abs(seg)) / (rms + 1e-9))

        # Short inter-hit decay window [55..115ms] vs attack [0..35ms] so adjacent 8th/16th hits don't pollute decay
        hi_atk = y_high[a0 : min(len(y_high), idx + int(0.035 * sr))]
        hi_tail = y_high[min(len(y_high), idx + int(0.055 * sr)) : min(len(y_high), idx + int(0.115 * sr))]
        high_rms = float(np.sqrt(np.mean(hi_atk ** 2))) if len(hi_atk) > 32 else 0.0
        if len(hi_tail) > 32 and high_rms > 1e-5:
            high_decay_ratio = float(np.sqrt(np.mean(hi_tail ** 2))) / (high_rms + 1e-9)
        else:
            high_decay_ratio = 0.0

        tail_all = y[min(len(y), idx + int(0.06 * sr)) : min(len(y), idx + int(0.13 * sr))]
        decay_ratio = float(np.sqrt(np.mean(tail_all ** 2))) / (rms + 1e-9) if len(tail_all) > 32 else 0.0

        return {
            "rms": rms,
            "high_rms": high_rms,
            "crest": crest,
            "sub_energy": sub_e,
            "tom_low_energy": tom_low_e,
            "mid_energy": mid_e,
            "snare_wire_energy": wire_e,
            "bell_energy": bell_e,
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
        accent = vel > 0.86 and not ghost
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

            base_voice = _base_voice(hit["drum_class"])
            key = (target_m_idx, beat_num, sub, sub_type, base_voice)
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


def _base_voice(drum_class: str) -> str:
    if drum_class == "hihat_open":
        return "hihat"
    if drum_class == "ride_bell":
        return "ride"
    if drum_class == "snare_rim":
        return "snare"
    return drum_class
