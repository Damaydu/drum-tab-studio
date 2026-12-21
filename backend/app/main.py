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


def _load_sync_map(song_id: str) -> dict:
    p = _song_dir(song_id) / "sync_map.json"
    if not p.exists():
        raise HTTPException(status_code=404, detail="找不到 sync_map.json")
    return json.loads(p.read_text(encoding="utf-8"))


def _save_sync_map_and_regenerate(song_id: str, sync_map: dict) -> dict:
    song = db.get_song(song_id)
    if not song:
        raise HTTPException(status_code=404, detail="找不到這首歌")
    sdir = _song_dir(song_id)
    (sdir / "sync_map.json").write_text(
        json.dumps(sync_map, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )
    xml_str = generate_musicxml(
        sync_map,
        title=song["title"],
        annotations=song["annotations"],
        dynamics=song["dynamics"],
        line_breaks=song["line_breaks"],
    )
    (sdir / "score.musicxml").write_text(xml_str, encoding="utf-8")
    midi_bytes = generate_midi_bytes(sync_map, title=song["title"])
    (sdir / "score.mid").write_bytes(midi_bytes)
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
    }
    if filename not in allowed:
        raise HTTPException(status_code=404, detail="檔案不允許存取")
    fpath = _song_dir(song_id) / filename
    if not fpath.exists():
        raise HTTPException(status_code=404, detail="找不到檔案")
    headers = {"Cache-Control": "no-store"} if filename.endswith((".json", ".musicxml", ".mid")) else {}
    return FileResponse(fpath, media_type=allowed[filename], headers=headers)


@app.post("/api/songs/{song_id}/edit")
def api_edit_notes(song_id: str, req: EditNotesRequest):
    sync_map = _load_sync_map(song_id)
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

        if op.measure_index is None or op.measure_index not in measures_by_idx:
            continue
        m = measures_by_idx[op.measure_index]
        touched_measures.append(op.measure_index)

        if op.op == "clear_measure":
            m["notes"] = []
            continue

        if op.op == "replace_measure" and op.notes is not None:
            m["notes"] = op.notes
            continue

        if op.beat is None or op.subdivision is None or not op.drum_class:
            continue

        target_base = base_voice(op.drum_class)
        m["notes"] = [
            n
            for n in m["notes"]
            if not (
                n["quantized_position"]["beat"] == op.beat
                and n["quantized_position"]["subdivision"] == op.subdivision
                and n["quantized_position"]["subdivision_type"] == op.subdivision_type
                and base_voice(n["drum_class"]) == target_base
            )
        ]

        if op.op == "set":
            if op.drum_class not in DRUM_CLASSES:
                continue
            bpb = int(m.get("beats_per_bar") or sync_map.get("beats_per_bar", 4))
            denom = SUBDIVISION_DENOM.get(op.subdivision_type, 4)
            frac = (op.beat - 1 + op.subdivision / float(denom)) / max(bpb, 1)
            orig_ms = round(m["start_ms"] + frac * (m["end_ms"] - m["start_ms"]), 1)
            vel = op.velocity if op.velocity is not None else (0.20 if op.ghost else (0.95 if op.accent else 0.74))
            m["notes"].append(
                {
                    "drum_class": op.drum_class,
                    "original_time_ms": orig_ms,
                    "velocity": round(float(vel), 3),
                    "flam": bool(op.flam),
                    "ghost": bool(op.ghost),
                    "accent": bool(op.accent),
                    "roll": int(op.roll or 0),
                    "drag": bool(op.drag),
                    "quantized_position": {
                        "beat": int(op.beat),
                        "subdivision": int(op.subdivision),
                        "subdivision_type": op.subdivision_type,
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

    if touched_measures:
        db.mark_measures_edited(song_id, touched_measures)

    _save_sync_map_and_regenerate(song_id, sync_map)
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
    sync_map = _load_sync_map(song_id)
    sync_map["bpm"] = round(float(req.bpm), 2)
    _save_sync_map_and_regenerate(song_id, sync_map)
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
    anns = dict(song["annotations"])
    key = str(req.measure_index)
    if req.text.strip():
        anns[key] = req.text.strip()
    else:
        anns.pop(key, None)
    db.update_song_field(song_id, annotations=anns)
    sync_map = _load_sync_map(song_id)
    _save_sync_map_and_regenerate(song_id, sync_map)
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
    db.update_song_field(song_id, dynamics=req.dynamics)
    sync_map = _load_sync_map(song_id)
    _save_sync_map_and_regenerate(song_id, sync_map)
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
    db.update_song_field(song_id, swing=req.swing)
    sync_map = _load_sync_map(song_id)
    sync_map["swing"] = req.swing
    _save_sync_map_and_regenerate(song_id, sync_map)
    return {"ok": True, "swing": req.swing}


@app.post("/api/songs/{song_id}/line_breaks")
def api_set_line_breaks(song_id: str, req: LineBreaksRequest):
    song = db.get_song(song_id)
    if not song:
        raise HTTPException(status_code=404, detail="找不到這首歌")
    db.update_song_field(song_id, line_breaks=req.line_breaks)
    sync_map = _load_sync_map(song_id)
    _save_sync_map_and_regenerate(song_id, sync_map)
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
