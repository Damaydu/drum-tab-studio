from __future__ import annotations

import copy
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
from .base import CURRENT_TRANSCRIBER_VERSION, SUBDIVISION_DENOM, BaseStemSeparator, ProgressCallback
from .beat_tracker import is_beat_this_available
from .drum_stem_sep import is_drumsep_available
from .drum_transcriber import ElevenClassDrumTranscriber, is_adtof_available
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
    demucs_ok = seps["demucs"].is_available()
    drumsep_ok = is_drumsep_available()
    adtof_ok = is_adtof_available()
    bt_ok = is_beat_this_available()
    return {
        "ffmpeg": check_ffmpeg(),
        "yt_dlp": check_ytdlp(),
        "drumsep": drumsep_ok,
        "adtof": adtof_ok,
        "beat_this": bt_ok,
        "transcriber_version": CURRENT_TRANSCRIBER_VERSION,
        "engines": [
            {
                "id": "demucs",
                "name": "神經網路精準轉譜 v3 (Demucs + 6軌分鼓 + 節奏過門引擎)",
                "description": "Meta Demucs 去鼓＋6 軌 DrumSep 分鼓＋雙軌 ADTOF＋Beat This!＋爵士鼓節奏過門文法（最推薦）",
                "available": demucs_ok,
            },
            {
                "id": "dsp",
                "name": "快速 CPU DSP 模式",
                "description": "純 CPU 快速分軌與轉譜，幾秒內完成，適合快速預覽或低規格電腦",
                "available": seps["dsp"].is_available(),
            },
        ],
        "default_engine": "demucs" if demucs_ok else "dsp",
    }


def merge_edited_measures(
    old_sync_map: dict,
    new_sync_map: dict,
    edited_measures: list[int],
    meter_changed: bool = False,
) -> tuple[dict, list[int], list[str]]:
    """Merge user-edited measures from `old_sync_map` onto `new_sync_map` and report any conflicts."""
    merged = copy.deepcopy(new_sync_map)
    old_by_idx = {int(m["measure_index"]): m for m in (old_sync_map.get("measures") or [])}
    new_by_idx = {int(m["measure_index"]): m for m in (merged.get("measures") or [])}

    kept: list[int] = []
    conflicts: list[str] = []

    for m_idx in sorted(set(int(x) for x in edited_measures)):
        old_m = old_by_idx.get(m_idx)
        if not old_m:
            continue
        new_m = new_by_idx.get(m_idx)
        if not new_m:
            conflicts.append(f"第 {m_idx} 小節超出新譜總小節數（共 {len(new_by_idx)} 小節），無法保留原手動修改")
            continue

        old_bpb = int(old_m.get("beats_per_bar") or old_sync_map.get("beats_per_bar", 4))
        new_bpb = int(new_m.get("beats_per_bar") or merged.get("beats_per_bar", 4))
        target_bpb = new_bpb if meter_changed else old_bpb
        if not meter_changed:
            new_m["beats_per_bar"] = old_bpb

        new_m["hidden"] = bool(old_m.get("hidden", False))
        span = max(float(new_m["end_ms"]) - float(new_m["start_ms"]), 100.0)

        realigned_notes: list[dict] = []
        dropped = 0
        for raw_n in old_m.get("notes") or []:
            n = copy.deepcopy(raw_n)
            qp = n.get("quantized_position") or {}
            beat = int(qp.get("beat", 1))
            if beat > target_bpb:
                dropped += 1
                continue
            sub = int(qp.get("subdivision", 0))
            denom = SUBDIVISION_DENOM.get(qp.get("subdivision_type", "straight"), 4)
            frac = (beat - 1 + sub / float(denom)) / max(target_bpb, 1)
            n["original_time_ms"] = round(float(new_m["start_ms"]) + frac * span, 1)
            realigned_notes.append(n)

        new_m["notes"] = realigned_notes
        kept.append(m_idx)

        if meter_changed and old_bpb != new_bpb:
            if dropped > 0:
                conflicts.append(
                    f"第 {m_idx} 小節：拍號由 {old_bpb} 拍變更為 {new_bpb} 拍，已保留有效拍位音符（{dropped} 個超出拍位音符已略過）"
                )
            else:
                conflicts.append(
                    f"第 {m_idx} 小節：拍號由 {old_bpb} 拍變更為 {new_bpb} 拍，已套用原手動音符，建議確認拍點位置"
                )

    return merged, kept, conflicts


def run_transcription_pipeline(
    song_dir: Path,
    source_kind: str,
    source_value: str,
    title_override: str | None = None,
    engine: str = "demucs",
    beats_per_bar: int = 4,
    tempo_mode: str = "auto",
    on_progress: ProgressCallback | None = None,
    preserve_edits: bool = False,
    edited_measures: list[int] | None = None,
    annotations: dict[str, str] | None = None,
    dynamics: list[dict] | None = None,
    line_breaks: list[int] | None = None,
    meter_changed: bool = False,
) -> dict:
    """Execute end-to-end audio ingestion -> stem separation -> neural/DSP drum transcription -> MusicXML/MIDI."""
    song_dir.mkdir(parents=True, exist_ok=True)
    work_dir = song_dir / "_work"
    work_dir.mkdir(parents=True, exist_ok=True)

    old_sync_map: dict | None = None
    old_sync_path = song_dir / "sync_map.json"
    if preserve_edits and edited_measures and old_sync_path.is_file():
        try:
            old_sync_map = json.loads(old_sync_path.read_text(encoding="utf-8"))
        except Exception:
            old_sync_map = None

    try:
        # 1. Acquire & normalize audio to 44.1kHz stereo WAV
        if source_kind == "youtube":
            original_wav, meta = download_youtube_audio(source_value, work_dir, on_progress)
        elif source_kind == "file":
            src_path = Path(source_value)
            if not src_path.exists():
                raise FileNotFoundError(f"找不到音檔：{src_path}")
            if on_progress:
                on_progress(12, "解碼音訊為 44.1kHz WAV…")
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

        # 3. Beat tracking + drum transcription (use neural models unless pure DSP requested and neural not preferred)
        use_neural = (chosen == "demucs") or is_adtof_available()
        t_mode = "ballad" if tempo_mode == "ballad" else "auto"
        transcriber = ElevenClassDrumTranscriber(use_neural=use_neural, tempo_mode=t_mode)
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

        # 3.5 Preserve manually edited measures if requested
        merge_report: dict | None = None
        kept_edited_measures: list[int] = []
        if preserve_edits and old_sync_map and edited_measures:
            sync_map, kept_edited_measures, conflicts = merge_edited_measures(
                old_sync_map,
                sync_map,
                edited_measures,
                meter_changed=meter_changed,
            )
            merge_report = {
                "preserved": True,
                "kept_measures": kept_edited_measures,
                "conflicts": conflicts,
            }

        # 4. Encode stems to M4A (and retain original wav fallback for re-analysis)
        if on_progress:
            on_progress(91, "壓縮輸出三軌音訊 (original / drums / no_drums)…")

        encode_to_m4a(sep_res.original_wav, song_dir / "original.m4a")
        encode_to_m4a(sep_res.drums_wav, song_dir / "drums.m4a")
        encode_to_m4a(sep_res.no_drums_wav, song_dir / "no_drums.m4a")
        shutil.copy2(sep_res.original_wav, song_dir / "source.wav")

        # 5. Write sync_map.json, score.musicxml, score.mid
        if on_progress:
            on_progress(96, "產生 MuseScore 15 聲部 MusicXML 與 MIDI 譜面…")

        (song_dir / "sync_map.json").write_text(
            json.dumps(sync_map, ensure_ascii=False, indent=2),
            encoding="utf-8",
        )
        xml_str = generate_musicxml(
            sync_map,
            title=title,
            annotations=annotations if preserve_edits else None,
            dynamics=dynamics if preserve_edits else None,
            line_breaks=line_breaks if preserve_edits else None,
        )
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
            "transcriber_version": sync_map.get("transcriber_version", CURRENT_TRANSCRIBER_VERSION),
            "edited_measures": kept_edited_measures if preserve_edits else [],
            "merge_report": merge_report,
        }
    finally:
        shutil.rmtree(work_dir, ignore_errors=True)
