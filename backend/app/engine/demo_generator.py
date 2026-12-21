from __future__ import annotations

import json
from pathlib import Path

import librosa
import numpy as np
import soundfile as sf

from .audio_io import encode_to_m4a
from .base import CURRENT_TRANSCRIBER_VERSION
from .notation import generate_midi_bytes, generate_musicxml


def _load_musescore_sample(voice: str, sr: int = 44100) -> np.ndarray | None:
    kit_dir = Path(__file__).resolve().parent.parent.parent.parent / "frontend" / "public" / "drumkit"
    ogg = kit_dir / f"{voice}.ogg"
    if not ogg.is_file():
        return None
    try:
        y, file_sr = sf.read(str(ogg), dtype="float32")
        if y.ndim == 2:
            y = np.mean(y, axis=1)
        if file_sr != sr:
            y = librosa.resample(y, orig_sr=file_sr, target_sr=sr)
        return y.astype(np.float32)
    except Exception:
        return None


def _synth_drum_hit(voice: str, sr: int = 44100) -> np.ndarray:
    """Use bundled MuseScore_General acoustic sample when available, else clean procedural fallback."""
    sampled = _load_musescore_sample(voice, sr)
    if sampled is not None and len(sampled) > 64:
        return sampled

    rng = np.random.default_rng(42)
    if voice == "kick":
        dur = 0.35
        t = np.linspace(0, dur, int(sr * dur), endpoint=False)
        freq = 140.0 * np.exp(-t * 28.0) + 48.0
        phase = 2 * np.pi * np.cumsum(freq) / sr
        body = np.sin(phase) * np.exp(-t * 10.5)
        click = rng.normal(0, 0.25, len(t)) * np.exp(-t * 180.0)
        return ((body * 0.9 + click) * 0.85).astype(np.float32)

    if voice == "snare":
        dur = 0.28
        t = np.linspace(0, dur, int(sr * dur), endpoint=False)
        body = np.sin(2 * np.pi * 195.0 * t) * np.exp(-t * 18.0) * 0.5
        noise = rng.normal(0, 1.0, len(t)) * np.exp(-t * 14.0) * 0.55
        return ((body + noise) * 0.8).astype(np.float32)

    if voice == "hihat":
        dur = 0.08
        t = np.linspace(0, dur, int(sr * dur), endpoint=False)
        sig = np.diff(rng.normal(0, 1.0, len(t)), prepend=0.0)
        return (sig * np.exp(-t * 55.0) * 0.28).astype(np.float32)

    if voice == "hihat_open":
        dur = 0.36
        t = np.linspace(0, dur, int(sr * dur), endpoint=False)
        sig = np.diff(rng.normal(0, 1.0, len(t)), prepend=0.0)
        return (sig * np.exp(-t * 9.0) * 0.30).astype(np.float32)

    if voice == "cymbal":
        dur = 1.1
        t = np.linspace(0, dur, int(sr * dur), endpoint=False)
        sig = np.diff(rng.normal(0, 1.0, len(t)), prepend=0.0)
        metal = sum(np.sin(2 * np.pi * f * t) for f in (310, 465, 645, 842)) * 0.06
        return ((sig * 0.45 + metal) * np.exp(-t * 3.2) * 0.42).astype(np.float32)

    if voice == "ride":
        dur = 0.65
        t = np.linspace(0, dur, int(sr * dur), endpoint=False)
        sig = np.diff(rng.normal(0, 1.0, len(t)), prepend=0.0) * 0.25
        ping = np.sin(2 * np.pi * 2400.0 * t) * np.exp(-t * 14.0) * 0.16
        return ((sig * np.exp(-t * 5.0) + ping) * 0.45).astype(np.float32)

    if voice in ("tom", "tom2", "floor_tom"):
        f0 = {"tom": 210.0, "tom2": 150.0, "floor_tom": 102.0}[voice]
        dur = 0.42
        t = np.linspace(0, dur, int(sr * dur), endpoint=False)
        freq = f0 * (1.0 + 0.35 * np.exp(-t * 30.0))
        phase = 2 * np.pi * np.cumsum(freq) / sr
        return (np.sin(phase) * np.exp(-t * 8.5) * 0.72).astype(np.float32)

    return np.zeros(int(sr * 0.1), dtype=np.float32)


def create_demo_song(song_dir: Path) -> dict:
    """Generate a ready-to-play 10-bar 116 BPM rock/funk demo song with real MuseScore drumkit stems."""
    song_dir.mkdir(parents=True, exist_ok=True)
    sr = 44100
    bpm = 116.0
    bpb = 4
    n_bars = 10  # Bars 1-2: bass/keys intro (multi-measure rest!), Bars 3-6: Verse, Bars 7-10: Chorus
    beat_s = 60.0 / bpm
    bar_s = beat_s * bpb
    total_s = bar_s * n_bars + 1.0
    n_samples = int(sr * total_s)

    drums_mono = np.zeros(n_samples, dtype=np.float32)
    band_mono = np.zeros(n_samples, dtype=np.float32)

    chord_roots = [110.0, 110.0, 110.0, 110.0, 146.83, 146.83, 164.81, 130.81, 146.83, 164.81]
    for bar_i in range(n_bars):
        root = chord_roots[bar_i]
        bar_t0 = bar_i * bar_s
        for beat_i in range(bpb):
            t0 = bar_t0 + beat_i * beat_s
            dur = beat_s * 0.92
            i0 = int(t0 * sr)
            i1 = min(n_samples, i0 + int(dur * sr))
            if i1 <= i0:
                continue
            t = np.linspace(0, (i1 - i0) / sr, i1 - i0, endpoint=False)
            env = np.minimum(1.0, t / 0.01) * np.exp(-t * 2.8)
            bass_freq = root * (1.0 if beat_i in (0, 2) else 1.5 if beat_i == 3 else 1.25)
            bass = (np.sin(2 * np.pi * bass_freq * t) + 0.35 * np.sin(4 * np.pi * bass_freq * t)) * env * 0.28
            pad = np.zeros_like(t)
            if beat_i in (0, 2):
                for ratio in (2.0, 2.5, 3.0, 3.5):
                    pad += np.sin(2 * np.pi * root * ratio * t) * 0.045
                pad *= np.minimum(1.0, t / 0.02) * np.exp(-t * 1.8)
            band_mono[i0:i1] += (bass + pad).astype(np.float32)

    hit_cache = {
        v: _synth_drum_hit(v, sr)
        for v in ("kick", "snare", "hihat", "hihat_open", "cymbal", "ride", "tom", "tom2", "floor_tom")
    }

    measures: list[dict] = []
    bpm_curve: list[dict] = []

    for bar_i in range(n_bars):
        m_num = bar_i + 1
        start_s = bar_i * bar_s
        end_s = (bar_i + 1) * bar_s
        for b in range(bpb):
            bpm_curve.append({"time_ms": round((start_s + b * beat_s) * 1000.0, 1), "bpm": bpm})

        notes: list[dict] = []

        def add_note(beat: int, sub: int, cls: str, vel: float = 0.72, ghost: bool = False, accent: bool = False, flam: bool = False):
            t_hit = start_s + (beat - 1 + sub / 4.0) * beat_s
            notes.append(
                {
                    "drum_class": cls,
                    "original_time_ms": round(t_hit * 1000.0, 1),
                    "velocity": vel,
                    "flam": flam,
                    "ghost": ghost,
                    "accent": accent,
                    "roll": 0,
                    "drag": False,
                    "quantized_position": {
                        "beat": beat,
                        "subdivision": sub,
                        "subdivision_type": "straight",
                    },
                }
            )
            sample = hit_cache.get(cls)
            if sample is not None:
                gain = 0.28 if ghost else (1.10 if accent else vel)
                idx0 = int(t_hit * sr)
                idx1 = min(n_samples, idx0 + len(sample))
                if idx1 > idx0:
                    drums_mono[idx0:idx1] += (sample[: idx1 - idx0] * gain * 0.85).astype(np.float32)
                if flam and idx0 > 900:
                    g0 = idx0 - 900
                    g1 = min(n_samples, g0 + len(sample))
                    drums_mono[g0:g1] += (sample[: g1 - g0] * (gain * 0.38)).astype(np.float32)

        if m_num <= 2:
            # 2-bar intro rest (showcases MuseScore multi-measure rest!)
            pass
        elif m_num <= 6:
            # Verse (bars 3-6)
            if m_num == 3:
                add_note(1, 0, "cymbal", 0.92, accent=True)
            for b in range(1, 5):
                if m_num == 6 and b >= 3:
                    continue
                if not (m_num == 3 and b == 1):
                    add_note(b, 0, "hihat", 0.65)
                add_note(b, 2, "hihat_open" if (m_num == 4 and b == 4) else "hihat", 0.58)
            add_note(1, 0, "kick", 0.90, accent=True)
            add_note(2, 0, "snare", 0.88, accent=True)
            add_note(2, 3, "snare", 0.22, ghost=True)
            add_note(3, 0, "kick", 0.82)
            if m_num != 6:
                add_note(3, 2, "kick", 0.78)
                add_note(4, 0, "snare", 0.88, accent=True)
            else:
                add_note(3, 0, "snare", 0.85, flam=True)
                add_note(3, 2, "tom", 0.80)
                add_note(3, 3, "tom", 0.78)
                add_note(4, 0, "tom2", 0.82)
                add_note(4, 1, "tom2", 0.80)
                add_note(4, 2, "floor_tom", 0.88)
                add_note(4, 3, "floor_tom", 0.90, accent=True)
        else:
            # Chorus (bars 7-10)
            if m_num == 7:
                add_note(1, 0, "cymbal", 0.92, accent=True)
            for b in range(1, 5):
                if m_num == 10 and b == 4:
                    continue
                if not (m_num == 7 and b == 1):
                    add_note(b, 0, "ride", 0.72)
                add_note(b, 2, "ride", 0.62)
            add_note(1, 0, "kick", 0.92, accent=True)
            add_note(1, 3, "kick", 0.78)
            add_note(2, 0, "snare", 0.90, accent=True)
            add_note(3, 0, "kick", 0.84)
            add_note(3, 2, "kick", 0.80)
            if m_num != 10:
                add_note(4, 0, "snare", 0.90, accent=True)
            else:
                add_note(4, 0, "snare", 0.92, flam=True, accent=True)
                add_note(4, 1, "tom", 0.82)
                add_note(4, 2, "tom2", 0.84)
                add_note(4, 3, "floor_tom", 0.92, accent=True)

        measures.append(
            {
                "measure_index": m_num,
                "start_ms": round(start_s * 1000.0, 1),
                "end_ms": round(end_s * 1000.0, 1),
                "beats_per_bar": bpb,
                "pickup": False,
                "hidden": False,
                "notes": notes,
            }
        )

    orig_mono = np.clip(drums_mono * 0.92 + band_mono * 0.82, -0.98, 0.98)
    drums_stereo = np.stack([drums_mono, drums_mono], axis=1)
    band_stereo = np.stack([band_mono, band_mono], axis=1)
    orig_stereo = np.stack([orig_mono, orig_mono], axis=1)

    orig_wav = song_dir / "source.wav"
    drums_wav = song_dir / "_demo_drums.wav"
    band_wav = song_dir / "_demo_band.wav"
    sf.write(str(orig_wav), orig_stereo, sr, subtype="PCM_16")
    sf.write(str(drums_wav), np.clip(drums_stereo, -0.98, 0.98), sr, subtype="PCM_16")
    sf.write(str(band_wav), np.clip(band_stereo, -0.98, 0.98), sr, subtype="PCM_16")

    encode_to_m4a(orig_wav, song_dir / "original.m4a")
    encode_to_m4a(drums_wav, song_dir / "drums.m4a")
    encode_to_m4a(band_wav, song_dir / "no_drums.m4a")
    drums_wav.unlink(missing_ok=True)
    band_wav.unlink(missing_ok=True)

    duration_ms = int(round(total_s * 1000))
    title = "Demo Groove — Funk Rock 116 BPM"
    sync_map = {
        "version": 2,
        "transcriber_version": CURRENT_TRANSCRIBER_VERSION,
        "engine": "demo-musescore-kit",
        "separator_engine": "studio-stems",
        "title": title,
        "bpm": bpm,
        "beats_per_bar": bpb,
        "duration_ms": duration_ms,
        "swing": "off",
        "bpm_curve": bpm_curve,
        "measures": measures,
    }
    annotations = {"3": "主歌", "7": "副歌"}
    dynamics = [
        {"measure_index": 3, "beat": 1, "kind": "mf"},
        {"measure_index": 6, "beat": 3, "end_measure_index": 6, "end_beat": 4, "kind": "crescendo"},
        {"measure_index": 7, "beat": 1, "kind": "f"},
    ]

    (song_dir / "sync_map.json").write_text(json.dumps(sync_map, ensure_ascii=False, indent=2), encoding="utf-8")
    (song_dir / "score.musicxml").write_text(
        generate_musicxml(sync_map, title=title, annotations=annotations, dynamics=dynamics),
        encoding="utf-8",
    )
    (song_dir / "score.mid").write_bytes(generate_midi_bytes(sync_map, title=title))

    return {
        "title": title,
        "duration_ms": duration_ms,
        "bpm": bpm,
        "beats_per_bar": bpb,
        "measures": len(measures),
        "annotations": annotations,
        "dynamics": dynamics,
    }
