from __future__ import annotations

import concurrent.futures
import json
import shutil
import time
import uuid
from pathlib import Path

from fastapi import FastAPI, File, Form, HTTPException, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, HTMLResponse
from fastapi.staticfiles import StaticFiles

from . import db
from .engine.audio_io import extract_youtube_id
from .engine.base import CURRENT_TRANSCRIBER_VERSION, DRUM_CLASSES, SUBDIVISION_DENOM, base_voice
from .engine.demo_generator import create_demo_song
from .engine.notation import generate_midi_bytes, generate_musicxml
from .engine.pipeline import get_engine_status, run_transcription_pipeline
from .engine.simplifier import BEGINNER_CLASS_MAP, simplify_sync_map_to_44_eighth
from .schemas import (
    AnnotationRequest,
    BpmUpdateRequest,
    DynamicsRequest,
    EditNotesRequest,
    LineBreaksRequest,
    MeterRequest,
    PlaylistCreateRequest,
    PlaylistRenameRequest,
    PlaylistSongsRequest,
    ReanalyseRequest,
    RenameRequest,
    SimplifyRequest,
    SongOrderRequest,
    SwingRequest,
    YoutubeJobRequest,
)

APP_VERSION = "v2.0.0-local"
MAX_UPLOAD_BYTES = 95 * 1024 * 1024

app = FastAPI(title="DrumSync Studio Local API", version=APP_VERSION)
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)

executor = concurrent.futures.ThreadPoolExecutor(max_workers=2)


def _song_dir(song_id: str) -> Path:
    return db.SONGS_DIR / song_id


def _sync_map_path(song_id: str, variant: str = "normal") -> Path:
    name = "sync_map_simple.json" if variant == "simple" else "sync_map.json"
    return _song_dir(song_id) / name


def _musicxml_path(song_id: str, variant: str = "normal") -> Path:
    name = "score_simple.musicxml" if variant == "simple" else "score.musicxml"
    return _song_dir(song_id) / name


def _midi_path(song_id: str, variant: str = "normal") -> Path:
    name = "score_simple.mid" if variant == "simple" else "score.mid"
    return _song_dir(song_id) / name


def _clear_simple_files(song_id: str) -> None:
    for p in (
        _sync_map_path(song_id, "simple"),
        _musicxml_path(song_id, "simple"),
        _midi_path(song_id, "simple"),
    ):
        p.unlink(missing_ok=True)


def _load_sync_map(song_id: str, variant: str = "normal") -> dict:
    p = _sync_map_path(song_id, variant)
    if not p.exists():
        raise HTTPException(status_code=404, detail=f"找不到 {p.name}")
    return json.loads(p.read_text(encoding="utf-8"))


def _save_sync_map_and_regenerate(song_id: str, sync_map: dict, variant: str = "normal") -> dict:
    song = db.get_song(song_id)
    if not song:
        raise HTTPException(status_code=404, detail="找不到這首歌")

    _sync_map_path(song_id, variant).write_text(
        json.dumps(sync_map, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )

    if variant == "simple":
        xml_str = generate_musicxml(
            sync_map,
            title=f"{song['title']} (簡化版)",
            annotations=sync_map.get("annotations") or {},
            dynamics=sync_map.get("dynamics") or [],
            line_breaks=sync_map.get("line_breaks") or [],
        )
        _musicxml_path(song_id, "simple").write_text(xml_str, encoding="utf-8")
        midi_bytes = generate_midi_bytes(sync_map, title=f"{song['title']} Simple")
        _midi_path(song_id, "simple").write_bytes(midi_bytes)
        return sync_map

    xml_str = generate_musicxml(
        sync_map,
        title=song["title"],
        annotations=song["annotations"],
        dynamics=song["dynamics"],
        line_breaks=song["line_breaks"],
    )
    _musicxml_path(song_id, "normal").write_text(xml_str, encoding="utf-8")
    midi_bytes = generate_midi_bytes(sync_map, title=song["title"])
    _midi_path(song_id, "normal").write_bytes(midi_bytes)
    db.update_song_field(
        song_id,
        bpm=float(sync_map.get("bpm", song["bpm"])),
        beats_per_bar=int(sync_map.get("beats_per_bar", song["beats_per_bar"])),
        measures=len(sync_map.get("measures") or []),
        swing=sync_map.get("swing", song["swing"]),
    )
    return sync_map


def _ensure_demo_song() -> None:
    if db.list_songs():
        return
    demo_id = "demo-funk-rock-116"
    sdir = _song_dir(demo_id)
    info = create_demo_song(sdir)
    db.upsert_song(
        {
            "song_id": demo_id,
            "title": info["title"],
            "duration_ms": info["duration_ms"],
            "bpm": info["bpm"],
            "beats_per_bar": info["beats_per_bar"],
            "measures": info["measures"],
            "youtube_id": None,
            "source_url": None,
            "engine": "studio-stems",
            "transcriber_version": CURRENT_TRANSCRIBER_VERSION,
            "edited_measures": [],
            "swing": "off",
            "annotations": info["annotations"],
            "dynamics": info["dynamics"],
            "line_breaks": [],
            "sort_order": 0,
            "demo": True,
            "created_at": time.time(),
        }
    )


@app.on_event("startup")
def on_startup() -> None:
    db.init_db()
    _ensure_demo_song()


@app.get("/api/version")
def api_version():
    return {
        "version": APP_VERSION,
        "transcriber_version": CURRENT_TRANSCRIBER_VERSION,
        "mode": "local",
    }


@app.get("/api/engines")
def api_engines():
    status = get_engine_status()
    cookies_path = db.DATA_DIR / "cookies.txt"
    status["cookies_configured"] = cookies_path.is_file() and cookies_path.stat().st_size > 0
    return status


@app.post("/api/settings/cookies")
async def api_upload_cookies(file: UploadFile = File(...)):
    raw = await file.read()
    if len(raw) == 0 or len(raw) > 2 * 1024 * 1024:
        raise HTTPException(status_code=400, detail="cookies.txt 檔案大小無效")
    text = raw.decode("utf-8", errors="ignore")
    if "youtube.com" not in text and "Netscape" not in text and "\t" not in text:
        raise HTTPException(status_code=400, detail="請上傳 Netscape 格式的 cookies.txt 檔案")
    db.DATA_DIR.mkdir(parents=True, exist_ok=True)
    (db.DATA_DIR / "cookies.txt").write_bytes(raw)
    return {"ok": True, "cookies_configured": True}


@app.delete("/api/settings/cookies")
def api_delete_cookies():
    (db.DATA_DIR / "cookies.txt").unlink(missing_ok=True)
    return {"ok": True, "cookies_configured": False}


@app.post("/api/demo/reset")
def api_reset_demo():
    demo_id = "demo-funk-rock-116"
    sdir = _song_dir(demo_id)
    _clear_simple_files(demo_id)
    info = create_demo_song(sdir)
    db.upsert_song(
        {
            "song_id": demo_id,
            "title": info["title"],
            "duration_ms": info["duration_ms"],
            "bpm": info["bpm"],
            "beats_per_bar": info["beats_per_bar"],
            "measures": info["measures"],
            "youtube_id": None,
            "source_url": None,
            "engine": "studio-stems",
            "transcriber_version": CURRENT_TRANSCRIBER_VERSION,
            "edited_measures": [],
            "swing": "off",
            "annotations": info["annotations"],
            "dynamics": info["dynamics"],
            "line_breaks": [],
            "sort_order": 0,
            "demo": True,
            "created_at": time.time(),
        }
    )
    return db.get_song(demo_id)


@app.get("/api/songs")
def api_list_songs():
    return {"items": db.list_songs()}


@app.put("/api/songs/order")
def api_set_song_order(req: SongOrderRequest):
    for idx, sid in enumerate(req.order):
        db.update_song_field(sid, sort_order=idx)
    return {"ok": True}


@app.get("/api/songs/{song_id}")
def api_get_song(song_id: str):
    song = db.get_song(song_id)
    if not song:
        raise HTTPException(status_code=404, detail="找不到這首歌")
    return song


@app.delete("/api/songs/{song_id}")
def api_delete_song(song_id: str):
    song = db.get_song(song_id)
    if not song:
        raise HTTPException(status_code=404, detail="找不到這首歌")
    db.delete_song_record(song_id)
    shutil.rmtree(_song_dir(song_id), ignore_errors=True)
    return {"ok": True}


@app.post("/api/songs/{song_id}/rename")
def api_rename_song(song_id: str, req: RenameRequest):
    song = db.get_song(song_id)
    if not song:
        raise HTTPException(status_code=404, detail="找不到這首歌")
    db.update_song_field(song_id, title=req.title.strip())
    sync_map = _load_sync_map(song_id)
    sync_map["title"] = req.title.strip()
    _save_sync_map_and_regenerate(song_id, sync_map)
    return db.get_song(song_id)


def _run_job_bg(
    job_id: str,
    song_id: str,
    source_kind: str,
    source_value: str,
    engine: str,
    beats_per_bar: int,
    title_override: str | None = None,
    cleanup_source_file: Path | None = None,
    preserve_edits: bool = False,
    meter_changed: bool = False,
    tempo_mode: str = "auto",
) -> None:
    db.update_job(job_id, status="running", progress=1, stage="啟動轉譜管線…")

    def on_progress(pct: int, msg: str) -> None:
        db.update_job(job_id, progress=pct, stage=msg)

    try:
        sdir = _song_dir(song_id)
        existing = db.get_song(song_id)
        res = run_transcription_pipeline(
            song_dir=sdir,
            source_kind=source_kind,
            source_value=source_value,
            title_override=title_override,
            engine=engine,
            beats_per_bar=beats_per_bar,
            tempo_mode=tempo_mode,
            on_progress=on_progress,
            preserve_edits=preserve_edits,
            edited_measures=(existing["edited_measures"] if existing else []),
            annotations=(existing["annotations"] if existing else {}),
            dynamics=(existing["dynamics"] if existing else []),
            line_breaks=(existing["line_breaks"] if existing else []),
            meter_changed=meter_changed,
        )
        if not preserve_edits:
            _clear_simple_files(song_id)
        db.upsert_song(
            {
                "song_id": song_id,
                "title": res["title"],
                "duration_ms": res["duration_ms"],
                "bpm": res["bpm"],
                "beats_per_bar": res["beats_per_bar"],
                "measures": res["measures"],
                "youtube_id": res.get("youtube_id") or (existing["youtube_id"] if existing else None),
                "source_url": res.get("source_url") or (existing["source_url"] if existing else None),
                "engine": res["engine"],
                "transcriber_version": res.get("transcriber_version", CURRENT_TRANSCRIBER_VERSION),
                "edited_measures": res.get("edited_measures", []),
                "swing": existing["swing"] if (existing and preserve_edits) else "off",
                "annotations": existing["annotations"] if (existing and preserve_edits) else {},
                "dynamics": existing["dynamics"] if (existing and preserve_edits) else [],
                "line_breaks": existing["line_breaks"] if (existing and preserve_edits) else [],
                "sort_order": existing["sort_order"] if existing else 0,
                "demo": False,
                "created_at": existing["created_at"] if existing else time.time(),
            }
        )
        db.update_job(
            job_id,
            status="completed",
            progress=100,
            stage="完成",
            title=res["title"],
            result=res.get("merge_report"),
        )
    except Exception as exc:
        db.update_job(job_id, status="failed", stage="失敗", error=str(exc))
    finally:
        if cleanup_source_file and cleanup_source_file.exists():
            cleanup_source_file.unlink(missing_ok=True)


@app.post("/api/jobs")
def api_create_youtube_job(req: YoutubeJobRequest):
    yt_id = extract_youtube_id(req.url)
    if not yt_id:
        raise HTTPException(status_code=400, detail="請輸入有效的 YouTube 影片連結")
    job_id = f"job_{uuid.uuid4().hex[:12]}"
    song_id = f"yt_{yt_id}_{uuid.uuid4().hex[:6]}"
    job = db.create_job(job_id, song_id, engine=req.engine, title=req.title or f"YouTube ({yt_id})")
    executor.submit(
        _run_job_bg,
        job_id,
        song_id,
        "youtube",
        req.url.strip(),
        req.engine,
        req.beats_per_bar,
        req.title,
        None,
        False,
        False,
        req.tempo_mode,
    )
    return {"job_id": job_id, "song_id": song_id, "job": job}


@app.post("/api/jobs/upload")
async def api_upload_job(
    file: UploadFile = File(...),
    engine: str = Form("demucs"),
    beats_per_bar: int = Form(4),
    tempo_mode: str = Form("auto"),
):
    if engine not in ("demucs", "dsp"):
        engine = "demucs"
    t_mode = "ballad" if tempo_mode == "ballad" else "auto"
    raw = await file.read()
    if len(raw) > MAX_UPLOAD_BYTES:
        raise HTTPException(status_code=413, detail="檔案超過 95 MB 上限")
    if len(raw) == 0:
        raise HTTPException(status_code=400, detail="上傳檔案為空")

    orig_name = Path(file.filename or "audio.mp3").name
    stem_title = Path(orig_name).stem or "Uploaded Track"
    ext = Path(orig_name).suffix or ".mp3"
    job_id = f"job_{uuid.uuid4().hex[:12]}"
    song_id = f"up_{uuid.uuid4().hex[:10]}"

    tmp_dir = db.DATA_DIR / "_uploads"
    tmp_dir.mkdir(parents=True, exist_ok=True)
    saved_path = tmp_dir / f"{song_id}{ext}"
    saved_path.write_bytes(raw)

    job = db.create_job(job_id, song_id, engine=engine, title=stem_title)
    executor.submit(
        _run_job_bg,
        job_id,
        song_id,
        "file",
        str(saved_path),
        engine,
        max(2, min(12, int(beats_per_bar))),
        stem_title,
        saved_path,
        False,
        False,
        t_mode,
    )
    return {"job_id": job_id, "song_id": song_id, "job": job}


@app.get("/api/jobs/{job_id}")
def api_job_status(job_id: str):
    job = db.get_job(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="找不到轉譜工作")
    return job


@app.post("/api/songs/{song_id}/reanalyse")
def api_reanalyse_song(song_id: str, req: ReanalyseRequest):
    song = db.get_song(song_id)
    if not song:
        raise HTTPException(status_code=404, detail="找不到這首歌")
    src_wav = _song_dir(song_id) / "source.wav"
    if not src_wav.exists():
        raise HTTPException(status_code=400, detail="此歌曲沒有保留原始音訊 source.wav 無法重新分析")
    job_id = f"job_{uuid.uuid4().hex[:12]}"
    bpb = req.beats_per_bar or song["beats_per_bar"]
    meter_changed = bpb != song["beats_per_bar"]
    job = db.create_job(job_id, song_id, engine=req.engine, title=song["title"])
    executor.submit(
        _run_job_bg,
        job_id,
        song_id,
        "file",
        str(src_wav),
        req.engine,
        bpb,
        song["title"],
        None,
        req.preserve_edits,
        meter_changed,
        req.tempo_mode,
    )
    return {"job_id": job_id, "song_id": song_id, "job": job}


@app.get("/api/songs/{song_id}/files/{filename}")
def api_song_file(song_id: str, filename: str):
    allowed = {
        "original.m4a": "audio/mp4",
        "drums.m4a": "audio/mp4",
        "no_drums.m4a": "audio/mp4",
        "original.wav": "audio/wav",
        "drums.wav": "audio/wav",
        "no_drums.wav": "audio/wav",
        "sync_map.json": "application/json",
        "score.musicxml": "application/vnd.recordare.musicxml+xml",
        "score.mid": "audio/midi",
        "sync_map_simple.json": "application/json",
        "score_simple.musicxml": "application/vnd.recordare.musicxml+xml",
        "score_simple.mid": "audio/midi",
    }
    if filename not in allowed:
        raise HTTPException(status_code=404, detail="檔案不允許存取")
    fpath = _song_dir(song_id) / filename
    if not fpath.exists():
        raise HTTPException(status_code=404, detail="找不到檔案")
    headers = {"Cache-Control": "no-store"} if filename.endswith((".json", ".musicxml", ".mid")) else {}
    return FileResponse(fpath, media_type=allowed[filename], headers=headers)


def _sanitize_simple_note(note: dict, measure: dict) -> dict | None:
    raw_cls = str(note.get("drum_class") or "")
    mapped_cls = BEGINNER_CLASS_MAP.get(raw_cls)
    if mapped_cls is None or mapped_cls not in DRUM_CLASSES:
        return None
    qp = note.get("quantized_position") or {}
    beat = max(1, min(4, int(qp.get("beat") or 1)))
    raw_sub = int(qp.get("subdivision") or 0)
    sub = 0 if raw_sub < 2 else 2
    m_start = float(measure.get("start_ms", 0.0))
    m_end = float(measure.get("end_ms", m_start + 1000.0))
    span = max(100.0, m_end - m_start)
    orig_ms = round(m_start + ((beat - 1 + sub / 4.0) / 4.0) * span, 1)
    vel = max(0.45, min(1.0, float(note.get("velocity") or 0.74)))
    return {
        "drum_class": mapped_cls,
        "original_time_ms": orig_ms,
        "velocity": round(vel, 3),
        "flam": False,
        "ghost": False,
        "accent": False,
        "roll": 0,
        "drag": False,
        "quantized_position": {
            "beat": beat,
            "subdivision": sub,
            "subdivision_type": "straight",
        },
    }


@app.post("/api/songs/{song_id}/simplify")
def api_simplify_song(song_id: str, req: SimplifyRequest):
    song = db.get_song(song_id)
    if not song:
        raise HTTPException(status_code=404, detail="找不到這首歌")

    simple_path = _sync_map_path(song_id, "simple")
    if simple_path.exists() and not req.force:
        sm = _load_sync_map(song_id, "simple")
        if not _musicxml_path(song_id, "simple").exists() or not _midi_path(song_id, "simple").exists():
            _save_sync_map_and_regenerate(song_id, sm, "simple")
        return {
            "ok": True,
            "exists": True,
            "sync_map": sm,
            "annotations": sm.get("annotations") or {},
            "dynamics": sm.get("dynamics") or [],
            "line_breaks": sm.get("line_breaks") or [],
        }

    normal_sm = _load_sync_map(song_id, "normal")
    simple_map = simplify_sync_map_to_44_eighth(
        normal_sm,
        annotations=song["annotations"],
        dynamics=song["dynamics"],
        line_breaks=song["line_breaks"],
    )
    _save_sync_map_and_regenerate(song_id, simple_map, "simple")
    return {
        "ok": True,
        "exists": False,
        "sync_map": simple_map,
        "annotations": simple_map.get("annotations") or {},
        "dynamics": simple_map.get("dynamics") or [],
        "line_breaks": simple_map.get("line_breaks") or [],
    }


@app.post("/api/songs/{song_id}/edit")
def api_edit_notes(song_id: str, req: EditNotesRequest):
    variant = req.variant
    sync_map = _load_sync_map(song_id, variant)
    measures_by_idx = {int(m["measure_index"]): m for m in sync_map.get("measures") or []}
    touched_measures: list[int] = []

    for op in req.ops:
        if op.op == "hide_measures":
            targets = op.measure_indices or ([] if op.measure_index is None else [op.measure_index])
            for mi in targets:
                if mi in measures_by_idx:
                    measures_by_idx[mi]["hidden"] = True
                    touched_measures.append(mi)
            continue
        if op.op == "unhide_measures":
            if op.measure_indices:
                for mi in op.measure_indices:
                    if mi in measures_by_idx:
                        measures_by_idx[mi]["hidden"] = False
                        touched_measures.append(mi)
            else:
                for mi, m in measures_by_idx.items():
                    if m.get("hidden"):
                        m["hidden"] = False
                        touched_measures.append(mi)
            continue

        if op.op == "confirm_auto_filled":
            targets = (
                [op.measure_index]
                if op.measure_index is not None and op.measure_index in measures_by_idx
                else list(measures_by_idx.keys())
            )
            for mi in targets:
                changed = False
                for n in measures_by_idx[mi].get("notes") or []:
                    if n.get("auto_filled"):
                        n["auto_filled"] = False
                        changed = True
                if changed:
                    touched_measures.append(mi)
            continue

        if op.op == "clear_auto_filled":
            targets = (
                [op.measure_index]
                if op.measure_index is not None and op.measure_index in measures_by_idx
                else list(measures_by_idx.keys())
            )
            for mi in targets:
                old_notes = measures_by_idx[mi].get("notes") or []
                kept = [n for n in old_notes if not n.get("auto_filled")]
                if len(kept) != len(old_notes):
                    measures_by_idx[mi]["notes"] = kept
                    touched_measures.append(mi)
            continue

        if op.measure_index is None or op.measure_index not in measures_by_idx:
            continue
        m = measures_by_idx[op.measure_index]
        touched_measures.append(op.measure_index)

        if op.op == "clear_measure":
            m["notes"] = []
            continue

        if op.op == "replace_measure" and op.notes is not None:
            if variant == "simple":
                dedup: dict[tuple[int, int, str], dict] = {}
                for raw_note in op.notes:
                    clean = _sanitize_simple_note(raw_note, m)
                    if not clean:
                        continue
                    qp = clean["quantized_position"]
                    key = (qp["beat"], qp["subdivision"], base_voice(clean["drum_class"]))
                    if key not in dedup or clean["velocity"] > dedup[key]["velocity"]:
                        dedup[key] = clean
                m["notes"] = sorted(
                    dedup.values(),
                    key=lambda n: (
                        n["quantized_position"]["beat"],
                        n["quantized_position"]["subdivision"],
                        n["drum_class"],
                    ),
                )
            else:
                m["notes"] = op.notes
            continue

        if op.beat is None or op.subdivision is None or not op.drum_class:
            continue

        if variant == "simple":
            eff_cls = BEGINNER_CLASS_MAP.get(op.drum_class)
            if eff_cls is None:
                continue
            eff_beat = max(1, min(4, int(op.beat)))
            eff_sub = 0 if int(op.subdivision) < 2 else 2
            eff_sub_type = "straight"
            eff_flam = False
            eff_ghost = False
            eff_accent = False
            eff_roll = 0
            eff_drag = False
        else:
            eff_cls = op.drum_class
            eff_beat = int(op.beat)
            eff_sub = int(op.subdivision)
            eff_sub_type = op.subdivision_type
            eff_flam = bool(op.flam)
            eff_ghost = bool(op.ghost)
            eff_accent = bool(op.accent)
            eff_roll = int(op.roll or 0)
            eff_drag = bool(op.drag)

        target_base = base_voice(eff_cls)
        m["notes"] = [
            n
            for n in m["notes"]
            if not (
                n["quantized_position"]["beat"] == eff_beat
                and n["quantized_position"]["subdivision"] == eff_sub
                and n["quantized_position"]["subdivision_type"] == eff_sub_type
                and base_voice(n["drum_class"]) == target_base
            )
        ]

        if op.op == "set":
            if eff_cls not in DRUM_CLASSES:
                continue
            bpb = 4 if variant == "simple" else int(m.get("beats_per_bar") or sync_map.get("beats_per_bar", 4))
            denom = SUBDIVISION_DENOM.get(eff_sub_type, 4)
            frac = (eff_beat - 1 + eff_sub / float(denom)) / max(bpb, 1)
            orig_ms = round(m["start_ms"] + frac * (m["end_ms"] - m["start_ms"]), 1)
            if variant == "simple":
                vel = max(0.45, min(1.0, float(op.velocity))) if op.velocity is not None else 0.74
            else:
                vel = op.velocity if op.velocity is not None else (0.20 if eff_ghost else (0.95 if eff_accent else 0.74))
            m["notes"].append(
                {
                    "drum_class": eff_cls,
                    "original_time_ms": orig_ms,
                    "velocity": round(float(vel), 3),
                    "flam": eff_flam,
                    "ghost": eff_ghost,
                    "accent": eff_accent,
                    "roll": eff_roll,
                    "drag": eff_drag,
                    "auto_filled": False,
                    "quantized_position": {
                        "beat": eff_beat,
                        "subdivision": eff_sub,
                        "subdivision_type": eff_sub_type,
                    },
                }
            )
            m["notes"].sort(
                key=lambda n: (
                    n["quantized_position"]["beat"],
                    n["quantized_position"]["subdivision"]
                    / SUBDIVISION_DENOM.get(n["quantized_position"]["subdivision_type"], 4),
                    n["drum_class"],
                )
            )

    if touched_measures and variant == "normal":
        db.mark_measures_edited(song_id, touched_measures)

    _save_sync_map_and_regenerate(song_id, sync_map, variant)
    return {"ok": True, "sync_map": sync_map}


@app.post("/api/songs/{song_id}/meter")
def api_set_meter(song_id: str, req: MeterRequest):
    song = db.get_song(song_id)
    if not song:
        raise HTTPException(status_code=404, detail="找不到這首歌")

    # Whole-song meter change with reanalyse=True triggers real re-transcription (per user spec)
    if req.measure_index is None and req.reanalyse:
        src_wav = _song_dir(song_id) / "source.wav"
        if src_wav.exists():
            eng_status = get_engine_status()
            target_engine = "demucs" if song["engine"] == "demucs" or eng_status["default_engine"] == "demucs" else "dsp"
            job_id = f"job_{uuid.uuid4().hex[:12]}"
            job = db.create_job(job_id, song_id, engine=target_engine, title=song["title"])
            executor.submit(
                _run_job_bg,
                job_id,
                song_id,
                "file",
                str(src_wav),
                target_engine,
                req.beats_per_bar,
                song["title"],
                None,
                req.preserve_edits,
                True,
            )
            return {"ok": True, "reanalysing": True, "job_id": job_id, "job": job}

    sync_map = _load_sync_map(song_id)
    if req.measure_index is not None:
        for m in sync_map.get("measures") or []:
            if int(m["measure_index"]) == req.measure_index:
                m["beats_per_bar"] = req.beats_per_bar
                db.mark_measures_edited(song_id, [req.measure_index])
                break
    else:
        sync_map["beats_per_bar"] = req.beats_per_bar
        for m in sync_map.get("measures") or []:
            if not m.get("pickup"):
                m["beats_per_bar"] = req.beats_per_bar
    _save_sync_map_and_regenerate(song_id, sync_map)
    return {"ok": True, "reanalysing": False, "sync_map": sync_map}


@app.post("/api/songs/{song_id}/bpm")
def api_set_bpm(song_id: str, req: BpmUpdateRequest):
    variant = req.variant
    sync_map = _load_sync_map(song_id, variant)
    sync_map["bpm"] = round(float(req.bpm), 2)
    _save_sync_map_and_regenerate(song_id, sync_map, variant)
    return {"ok": True, "sync_map": sync_map}


@app.get("/api/songs/{song_id}/annotations")
def api_get_annotations(song_id: str):
    song = db.get_song(song_id)
    if not song:
        raise HTTPException(status_code=404, detail="找不到這首歌")
    return {"annotations": song["annotations"]}


@app.post("/api/songs/{song_id}/annotations")
def api_set_annotation(song_id: str, req: AnnotationRequest):
    song = db.get_song(song_id)
    if not song:
        raise HTTPException(status_code=404, detail="找不到這首歌")
    variant = req.variant
    sync_map = _load_sync_map(song_id, variant)
    anns = dict((sync_map.get("annotations") or {}) if variant == "simple" else song["annotations"])
    key = str(req.measure_index)
    if req.text.strip():
        anns[key] = req.text.strip()
    else:
        anns.pop(key, None)
    if variant == "simple":
        sync_map["annotations"] = anns
    else:
        db.update_song_field(song_id, annotations=anns)
    _save_sync_map_and_regenerate(song_id, sync_map, variant)
    return {"ok": True, "annotations": anns}


@app.get("/api/songs/{song_id}/dynamics")
def api_get_dynamics(song_id: str):
    song = db.get_song(song_id)
    if not song:
        raise HTTPException(status_code=404, detail="找不到這首歌")
    return {"dynamics": song["dynamics"]}


@app.post("/api/songs/{song_id}/dynamics")
def api_set_dynamics(song_id: str, req: DynamicsRequest):
    song = db.get_song(song_id)
    if not song:
        raise HTTPException(status_code=404, detail="找不到這首歌")
    variant = req.variant
    sync_map = _load_sync_map(song_id, variant)
    if variant == "simple":
        sync_map["dynamics"] = req.dynamics
    else:
        db.update_song_field(song_id, dynamics=req.dynamics)
    _save_sync_map_and_regenerate(song_id, sync_map, variant)
    return {"ok": True, "dynamics": req.dynamics}


@app.get("/api/songs/{song_id}/swing")
def api_get_swing(song_id: str):
    song = db.get_song(song_id)
    if not song:
        raise HTTPException(status_code=404, detail="找不到這首歌")
    return {"swing": song["swing"]}


@app.post("/api/songs/{song_id}/swing")
def api_set_swing(song_id: str, req: SwingRequest):
    song = db.get_song(song_id)
    if not song:
        raise HTTPException(status_code=404, detail="找不到這首歌")
    variant = req.variant
    eff_swing = "off" if variant == "simple" else req.swing
    sync_map = _load_sync_map(song_id, variant)
    sync_map["swing"] = eff_swing
    if variant != "simple":
        db.update_song_field(song_id, swing=eff_swing)
    _save_sync_map_and_regenerate(song_id, sync_map, variant)
    return {"ok": True, "swing": eff_swing}


@app.post("/api/songs/{song_id}/line_breaks")
def api_set_line_breaks(song_id: str, req: LineBreaksRequest):
    song = db.get_song(song_id)
    if not song:
        raise HTTPException(status_code=404, detail="找不到這首歌")
    variant = req.variant
    sync_map = _load_sync_map(song_id, variant)
    if variant == "simple":
        sync_map["line_breaks"] = req.line_breaks
    else:
        db.update_song_field(song_id, line_breaks=req.line_breaks)
    _save_sync_map_and_regenerate(song_id, sync_map, variant)
    return {"ok": True, "line_breaks": req.line_breaks}


# --- Playlists ---
@app.get("/api/playlists")
def api_list_playlists():
    return {"items": db.list_playlists()}


@app.post("/api/playlists")
def api_create_playlist(req: PlaylistCreateRequest):
    pid = f"pl_{uuid.uuid4().hex[:8]}"
    return db.save_playlist(pid, req.name.strip(), [])


@app.post("/api/playlists/{pid}/rename")
def api_rename_playlist(pid: str, req: PlaylistRenameRequest):
    pls = {p["id"]: p for p in db.list_playlists()}
    if pid not in pls:
        raise HTTPException(status_code=404, detail="找不到播放清單")
    return db.save_playlist(pid, req.name.strip(), pls[pid]["song_ids"])


@app.put("/api/playlists/{pid}/songs")
def api_set_playlist_songs(pid: str, req: PlaylistSongsRequest):
    pls = {p["id"]: p for p in db.list_playlists()}
    if pid not in pls:
        raise HTTPException(status_code=404, detail="找不到播放清單")
    return db.save_playlist(pid, pls[pid]["name"], req.song_ids)


@app.delete("/api/playlists/{pid}")
def api_delete_playlist(pid: str):
    db.delete_playlist_record(pid)
    return {"ok": True}


# Serve built frontend dist if present
FRONTEND_DIST = Path(__file__).resolve().parent.parent.parent / "frontend" / "dist"
if (FRONTEND_DIST / "index.html").is_file():
    if (FRONTEND_DIST / "assets").is_dir():
        app.mount("/assets", StaticFiles(directory=str(FRONTEND_DIST / "assets")), name="assets")

    @app.get("/{full_path:path}")
    def serve_spa(full_path: str):
        if full_path.startswith("api/"):
            raise HTTPException(status_code=404, detail="Not Found")
        candidate = FRONTEND_DIST / full_path
        if candidate.is_file():
            return FileResponse(candidate)
        return FileResponse(FRONTEND_DIST / "index.html")
else:

    @app.get("/{full_path:path}")
    def frontend_not_built(full_path: str):
        if full_path.startswith("api/"):
            raise HTTPException(status_code=404, detail="Not Found")
        return HTMLResponse(
            status_code=503,
            content=(
                "<!doctype html><html lang='zh-Hant'><head><meta charset='utf-8'>"
                "<title>DrumSync Studio — Frontend Not Built</title>"
                "<style>body{font-family:system-ui,-apple-system,sans-serif;background:#f5f5f3;color:#1c1e21;"
                "max-width:640px;margin:64px auto;padding:0 24px;line-height:1.6}code,pre{background:#e8e8e3;"
                "padding:2px 6px;border-radius:6px}pre{padding:12px 16px;overflow:auto}</style></head><body>"
                "<h1>前端尚未建置（frontend/dist 不存在）</h1>"
                "<p>請在專案根目錄執行以下指令建置前端後再重試：</p>"
                "<pre>npm --prefix frontend install &amp;&amp; npm --prefix frontend run build</pre>"
                "<p>或直接重新執行 <code>./setup.sh</code> 與 <code>./start.sh</code>。</p>"
                "</body></html>"
            ),
        )
