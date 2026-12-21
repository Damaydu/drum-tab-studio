#!/usr/bin/env python3
"""Extract 15 acoustic drumkit voices from MIT-licensed MuseScore_General (drums.sf3).

Outputs lightweight, onset-trimmed, balanced `.ogg` (Vorbis) and `.m4a` (AAC for Safari)
samples plus `kit.json` and `LICENSE-MuseScore_General.txt` into `frontend/public/drumkit/`.
"""
from __future__ import annotations

import json
import struct
import subprocess
import tempfile
import urllib.request
from pathlib import Path

import numpy as np
import soundfile as sf

DRUMS_SF3_URL = "https://raw.githubusercontent.com/hikashop-nicolas/scoredit-sounds/main/gm/drums.sf3"
LICENSE_URL = "https://raw.githubusercontent.com/hikashop-nicolas/scoredit-sounds/main/LICENSE.md"

# Exact MuseScore / GM Percussion MIDI key -> DrumSync voice mapping
VOICE_MAP: list[tuple[str, int, float, float]] = [
    # (drum_class, midi_key, target_peak, max_dur_s)
    ("kick", 36, 0.92, 0.70),
    ("snare_rim", 37, 0.80, 0.35),
    ("snare", 38, 0.88, 0.65),
    ("hihat", 42, 0.56, 0.25),
    ("floor_tom", 43, 0.85, 1.00),
    ("hihat_pedal", 44, 0.55, 0.25),
    ("tom2", 45, 0.82, 0.90),
    ("hihat_open", 46, 0.62, 1.25),
    ("tom", 47, 0.80, 0.85),
    ("cymbal", 49, 0.72, 2.20),
    ("ride", 51, 0.62, 1.60),
    ("china", 52, 0.72, 1.80),
    ("ride_bell", 53, 0.68, 1.50),
    ("splash", 55, 0.68, 1.25),
    ("crash2", 57, 0.72, 2.10),
]


def parse_sf3(data: bytes) -> tuple[bytes, dict[int, tuple[str, int, int, int]]]:
    """Parse SF3 RIFF chunks and return (smpl_bytes, midi_key -> (name, start, end, sr))."""
    if data[:4] != b"RIFF" or data[8:12] != b"sfbk":
        raise ValueError("Invalid SF3/SF2 header")

    pos = 12
    chunks: dict[tuple[bytes, bytes], bytes] = {}
    while pos < len(data):
        cid = data[pos : pos + 4]
        csz = struct.unpack("<I", data[pos + 4 : pos + 8])[0]
        if cid == b"LIST":
            ltype = data[pos + 8 : pos + 12]
            subpos = pos + 12
            end = pos + 8 + csz
            while subpos < end:
                scid = data[subpos : subpos + 4]
                scsz = struct.unpack("<I", data[subpos + 4 : subpos + 8])[0]
                chunks[(ltype, scid)] = data[subpos + 8 : subpos + 8 + scsz]
                subpos += 8 + scsz + (scsz % 2)
        pos += 8 + csz + (csz % 2)

    smpl = chunks[(b"sdta", b"smpl")]
    shdr = chunks[(b"pdta", b"shdr")]
    igen = chunks[(b"pdta", b"igen")]
    ibag = chunks[(b"pdta", b"ibag")]
    inst = chunks[(b"pdta", b"inst")]

    n_shdr = len(shdr) // 46 - 1
    samples: list[tuple[str, int, int, int, int]] = []
    for i in range(n_shdr):
        rec = shdr[i * 46 : (i + 1) * 46]
        name = rec[:20].split(b"\x00", 1)[0].decode("latin1", "ignore")
        start, end, _ls, _le, sr, _op, _pc, _sl, stype = struct.unpack("<IIIIIBbHH", rec[20:])
        samples.append((name, start, end, sr, stype))

    key_to_sample: dict[int, tuple[str, int, int, int]] = {}
    target_keys = {k for _, k, _, _ in VOICE_MAP}
    n_inst = len(inst) // 22 - 1
    for ii in range(n_inst):
        b0 = struct.unpack("<H", inst[ii * 22 + 20 : ii * 22 + 22])[0]
        b1 = struct.unpack("<H", inst[(ii + 1) * 22 + 20 : (ii + 1) * 22 + 22])[0]
        for bi in range(b0, b1):
            g0 = struct.unpack("<H", ibag[bi * 4 : bi * 4 + 2])[0]
            g1 = struct.unpack("<H", ibag[(bi + 1) * 4 : (bi + 1) * 4 + 2])[0]
            kr = (0, 127)
            sid = None
            for gi in range(g0, g1):
                op, amt = struct.unpack("<HH", igen[gi * 4 : gi * 4 + 4])
                if op == 43:
                    kr = (amt & 0xFF, (amt >> 8) & 0xFF)
                elif op == 53:
                    sid = amt
            if sid is not None and sid < len(samples):
                sname, sstart, send, ssr, stype = samples[sid]
                for k in target_keys:
                    if kr[0] <= k <= kr[1] and k not in key_to_sample:
                        if stype & 0x10:  # Ogg Vorbis compressed SF3 sample
                            key_to_sample[k] = (sname, sstart, send, ssr)
    return smpl, key_to_sample


def trim_and_normalize(audio: np.ndarray, sr: int, target_peak: float, max_dur_s: float) -> np.ndarray:
    """Trim leading silence cleanly, cap duration with smooth tail fade, and normalize peak."""
    if audio.ndim == 2:
        mono_env = np.max(np.abs(audio), axis=1)
    else:
        mono_env = np.abs(audio)
    peak = float(np.max(mono_env)) if len(mono_env) else 0.0
    if peak < 1e-6:
        return audio

    # Trim leading silence below 1% of peak (keep 1ms preroll)
    thresh = peak * 0.012
    idx = np.where(mono_env >= thresh)[0]
    start = max(0, int(idx[0]) - int(sr * 0.001)) if len(idx) else 0
    out = audio[start:].astype(np.float32, copy=True)

    # Cap max duration with 35ms exponential/linear fade-out
    max_len = int(sr * max_dur_s)
    if len(out) > max_len:
        out = out[:max_len]
        fade_n = min(len(out), int(sr * 0.04))
        fade = np.linspace(1.0, 0.0, fade_n, dtype=np.float32)
        if out.ndim == 2:
            out[-fade_n:] *= fade[:, None]
        else:
            out[-fade_n:] *= fade

    # Trim trailing near-silence (-55 dB)
    env2 = np.max(np.abs(out), axis=1) if out.ndim == 2 else np.abs(out)
    nz = np.where(env2 >= peak * 0.0018)[0]
    if len(nz):
        end = min(len(out), int(nz[-1]) + int(sr * 0.02))
        out = out[:end]

    # Peak normalize to balanced acoustic target
    cur_peak = float(np.max(np.abs(out)))
    if cur_peak > 1e-6:
        out = np.clip(out * (target_peak / cur_peak), -0.98, 0.98)
    return out


def encode_audio(wav_path: Path, out_ogg: Path, out_m4a: Path) -> None:
    subprocess.run(
        [
            "ffmpeg", "-y", "-v", "error", "-i", str(wav_path),
            "-c:a", "libvorbis", "-q:a", "4", str(out_ogg),
        ],
        check=True,
    )
    subprocess.run(
        [
            "ffmpeg", "-y", "-v", "error", "-i", str(wav_path),
            "-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart", str(out_m4a),
        ],
        check=True,
    )


def main() -> None:
    root = Path(__file__).resolve().parent.parent.parent
    out_dir = root / "frontend" / "public" / "drumkit"
    out_dir.mkdir(parents=True, exist_ok=True)

    print(f"Downloading MIT MuseScore_General drums.sf3 ...")
    sf3_bytes = urllib.request.urlopen(DRUMS_SF3_URL, timeout=60).read()
    lic_bytes = urllib.request.urlopen(LICENSE_URL, timeout=30).read()
    (out_dir / "LICENSE-MuseScore_General.txt").write_bytes(lic_bytes)

    smpl, key_to_sample = parse_sf3(sf3_bytes)
    manifest_voices: dict[str, dict] = {}

    with tempfile.TemporaryDirectory() as tmp:
        tmp_dir = Path(tmp)
        for voice, midi_key, target_peak, max_dur in VOICE_MAP:
            if midi_key not in key_to_sample:
                raise RuntimeError(f"Missing MIDI key {midi_key} ({voice}) in drums.sf3")
            sname, sstart, send, _ssr = key_to_sample[midi_key]
            raw_ogg = tmp_dir / f"{voice}_raw.ogg"
            raw_ogg.write_bytes(smpl[sstart:send])
            audio, sr = sf.read(str(raw_ogg), dtype="float32")
            cleaned = trim_and_normalize(audio, sr, target_peak=target_peak, max_dur_s=max_dur)

            wav_path = tmp_dir / f"{voice}.wav"
            sf.write(str(wav_path), cleaned, sr, subtype="PCM_16")

            ogg_name = f"{voice}.ogg"
            m4a_name = f"{voice}.m4a"
            encode_audio(wav_path, out_dir / ogg_name, out_dir / m4a_name)
            dur_ms = int(round(len(cleaned) / sr * 1000))
            manifest_voices[voice] = {
                "midi": midi_key,
                "source_sample": sname,
                "ogg": ogg_name,
                "m4a": m4a_name,
                "duration_ms": dur_ms,
                "gain": 1.0,
            }
            print(f"  {voice:12s} (MIDI {midi_key}) <- {sname:18s} {dur_ms:4d}ms")

    manifest = {
        "name": "MuseScore_General Standard Drum Kit",
        "license": "MIT (S. Christian Collins / Frank Wen FluidR3 / MuseScore)",
        "version": 2,
        "voices": manifest_voices,
    }
    (out_dir / "kit.json").write_text(json.dumps(manifest, indent=2, ensure_ascii=False), encoding="utf-8")

    total_kb = sum(p.stat().st_size for p in out_dir.iterdir() if p.is_file()) / 1024.0
    print(f"Done! Wrote {len(manifest_voices)} voices to {out_dir} (total {total_kb:.1f} KB)")


if __name__ == "__main__":
    main()
