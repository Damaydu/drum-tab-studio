from __future__ import annotations

import json
import shutil
from pathlib import Path

from .audio_io import (
    AudioMetadata,
    check_ffmpeg,
    check_ytdlp,
    convert_to_wav,
    download_youtube_audio,
    encode_to_m4a,
    probe_audio,
)
from .base import BaseStemSeparator, ProgressCallback
from .drum_transcriber import ElevenClassDrumTranscriber
from .notation import generate_midi_bytes, generate_musicxml
from .separator_demucs import DemucsStemSeparator
from .separator_dsp import FastDspStemSeparator


def get_separators() -> dict[str, BaseStemSeparator]:
    return {
        "demucs": DemucsStemSeparator(model_name="htdemucs"),
        "dsp": FastDspStemSeparator(),
    }


def get_engine_status() -> dict:
    seps = get_separators()
    return {
        "ffmpeg": check_ffmpeg(),
        "yt_dlp": check_ytdlp(),
        "engines": [
            {
                "id": "demucs",
                "name": "Demucs 神經網路分軌 (htdemucs)",
                "description": "使用 Meta Demucs 精準分離鼓軌與去鼓伴奏，適合完整歌曲（CPU 處理較久）",
                "available": seps["demucs"].is_available(),
            },
            {
                "id": "dsp",
                "name": "快速 CPU DSP 分軌 (HPSS)",
                "description": "純 CPU 諧波／打擊樂快速分離，幾秒內完成並輸出相同格式檔案",
                "available": seps["dsp"].is_available(),
            },
        ],
        "default_engine": "dsp",
    }


def run_transcription_pipeline(
    song_dir: Path,
    source_kind: str,
    source_value: str,
    title_override: str | None = None,
    engine: str = "dsp",
    beats_per_bar: int = 4,
    on_progress: ProgressCallback | None = None,
) -> dict:
    """Execute full end-to-end audio ingestion -> stem separation -> 11-class drum transcription -> MusicXML/MIDI."""
    song_dir.mkdir(parents=True, exist_ok=True)
    work_dir = song_dir / "_work"
    work_dir.mkdir(parents=True, exist_ok=True)

    try:
        # 1. Acquire & normalize audio to 44.1kHz stereo WAV
        if source_kind == "youtube":
            original_wav, meta = download_youtube_audio(source_value, work_dir, on_progress)
        elif source_kind == "file":
            src_path = Path(source_value)
            if not src_path.exists():
                raise FileNotFoundError(f"找不到音檔：{src_path}")
            if on_progress:
                on_progress(12, "解碼上傳音檔為 44.1kHz WAV…")
            original_wav = work_dir / "original.wav"
            convert_to_wav(src_path, original_wav)
            dur_ms, sr, ch = probe_audio(original_wav)
            meta = AudioMetadata(
                title=title_override or src_path.stem,
                duration_ms=dur_ms,
                sample_rate=sr,
                channels=ch,
            )
        else:
            raise ValueError(f"不支援的來源類型：{source_kind}")

        title = title_override or meta.title

        # 2. Stem separation (demucs or dsp)
        seps = get_separators()
        chosen = engine if engine in seps and seps[engine].is_available() else "dsp"
        separator = seps[chosen]
        sep_res = separator.separate(original_wav, work_dir, on_progress=on_progress)

        # 3. Beat tracking + 11-class drum transcription
        transcriber = ElevenClassDrumTranscriber()
        sync_map = transcriber.transcribe(
            drums_wav=sep_res.drums_wav,
            original_wav=sep_res.original_wav,
            beats_per_bar=beats_per_bar,
            on_progress=on_progress,
        )
        sync_map["separator_engine"] = sep_res.engine_name
        sync_map["title"] = title
        if meta.youtube_id:
            sync_map["youtube_id"] = meta.youtube_id

        # 4. Encode stems to M4A (and retain original wav fallback for re-analysis)
        if on_progress:
            on_progress(91, "壓縮輸出三軌音訊 (original / drums / no_drums)…")

        encode_to_m4a(sep_res.original_wav, song_dir / "original.m4a")
        encode_to_m4a(sep_res.drums_wav, song_dir / "drums.m4a")
        encode_to_m4a(sep_res.no_drums_wav, song_dir / "no_drums.m4a")
        # Keep source wav for instant re-analysis with another engine without re-downloading
        shutil.copy2(sep_res.original_wav, song_dir / "source.wav")

        # 5. Write sync_map.json, score.musicxml, score.mid
        if on_progress:
            on_progress(96, "產生 sync_map.json、MusicXML 與 MIDI 譜面…")

        (song_dir / "sync_map.json").write_text(
            json.dumps(sync_map, ensure_ascii=False, indent=2),
            encoding="utf-8",
        )
        xml_str = generate_musicxml(sync_map, title=title)
        (song_dir / "score.musicxml").write_text(xml_str, encoding="utf-8")
        midi_bytes = generate_midi_bytes(sync_map, title=title)
        (song_dir / "score.mid").write_bytes(midi_bytes)

        if on_progress:
            on_progress(100, "轉譜完成")

        return {
            "title": title,
            "duration_ms": meta.duration_ms,
            "bpm": sync_map["bpm"],
            "beats_per_bar": sync_map["beats_per_bar"],
            "measures": len(sync_map["measures"]),
            "youtube_id": meta.youtube_id,
            "source_url": meta.source_url,
            "engine": sep_res.engine_name,
        }
    finally:
        shutil.rmtree(work_dir, ignore_errors=True)
