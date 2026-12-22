from __future__ import annotations

import json
import os
import sqlite3
import time
from pathlib import Path
from typing import Any

from .engine.base import CURRENT_TRANSCRIBER_VERSION

_ROOT_DIR = Path(__file__).resolve().parent.parent.parent
_ENV_DATA_DIR = os.environ.get("DRUMSYNC_DATA_DIR", "").strip()
DATA_DIR = (
    (Path(_ENV_DATA_DIR) if Path(_ENV_DATA_DIR).is_absolute() else (_ROOT_DIR / _ENV_DATA_DIR))
    if _ENV_DATA_DIR
    else (_ROOT_DIR / "data_8001")
)
SONGS_DIR = DATA_DIR / "songs"
DB_PATH = DATA_DIR / "drumsync.db"


def get_conn() -> sqlite3.Connection:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    SONGS_DIR.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(DB_PATH), check_same_thread=False)
    conn.row_factory = sqlite3.Row
    return conn


def init_db() -> None:
    conn = get_conn()
    cur = conn.cursor()
    cur.executescript(
        """
        CREATE TABLE IF NOT EXISTS songs (
            song_id TEXT PRIMARY KEY,
            title TEXT NOT NULL,
            duration_ms INTEGER NOT NULL DEFAULT 0,
            bpm REAL NOT NULL DEFAULT 120.0,
            beats_per_bar INTEGER NOT NULL DEFAULT 4,
            measures INTEGER NOT NULL DEFAULT 0,
            youtube_id TEXT,
            source_url TEXT,
            engine TEXT NOT NULL DEFAULT 'demucs',
            transcriber_version TEXT NOT NULL DEFAULT 'v1-dsp',
            edited_measures_json TEXT NOT NULL DEFAULT '[]',
            swing TEXT NOT NULL DEFAULT 'off',
            annotations_json TEXT NOT NULL DEFAULT '{}',
            dynamics_json TEXT NOT NULL DEFAULT '[]',
            line_breaks_json TEXT NOT NULL DEFAULT '[]',
            sort_order INTEGER NOT NULL DEFAULT 0,
            demo INTEGER NOT NULL DEFAULT 0,
            created_at REAL NOT NULL
        );

        CREATE TABLE IF NOT EXISTS jobs (
            job_id TEXT PRIMARY KEY,
            song_id TEXT,
            status TEXT NOT NULL,
            progress INTEGER NOT NULL DEFAULT 0,
            stage TEXT NOT NULL DEFAULT '',
            engine TEXT NOT NULL DEFAULT 'demucs',
            title TEXT,
            error TEXT,
            result_json TEXT,
            created_at REAL NOT NULL,
            updated_at REAL NOT NULL
        );

        CREATE TABLE IF NOT EXISTS playlists (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            song_ids_json TEXT NOT NULL DEFAULT '[]',
            created_at REAL NOT NULL
        );
        """
    )

    # Safe schema migrations for existing SQLite databases
    song_cols = {row["name"] for row in cur.execute("PRAGMA table_info(songs)").fetchall()}
    if "transcriber_version" not in song_cols:
        cur.execute("ALTER TABLE songs ADD COLUMN transcriber_version TEXT NOT NULL DEFAULT 'v1-dsp'")
    if "edited_measures_json" not in song_cols:
        cur.execute("ALTER TABLE songs ADD COLUMN edited_measures_json TEXT NOT NULL DEFAULT '[]'")

    job_cols = {row["name"] for row in cur.execute("PRAGMA table_info(jobs)").fetchall()}
    if "result_json" not in job_cols:
        cur.execute("ALTER TABLE jobs ADD COLUMN result_json TEXT")

    conn.commit()
    conn.close()


def row_to_song(row: sqlite3.Row) -> dict[str, Any]:
    tv = row["transcriber_version"] or "v1-dsp"
    is_demo = bool(row["demo"])
    edited_measures = json.loads(row["edited_measures_json"] or "[]")
    return {
        "song_id": row["song_id"],
        "title": row["title"],
        "duration_ms": row["duration_ms"],
        "bpm": row["bpm"],
        "beats_per_bar": row["beats_per_bar"],
        "measures": row["measures"],
        "youtube_id": row["youtube_id"],
        "source_url": row["source_url"],
        "engine": row["engine"],
        "transcriber_version": tv,
        "has_new_version": (not is_demo) and (tv != CURRENT_TRANSCRIBER_VERSION),
        "edited_measures": edited_measures,
        "swing": row["swing"],
        "annotations": json.loads(row["annotations_json"] or "{}"),
        "dynamics": json.loads(row["dynamics_json"] or "[]"),
        "line_breaks": json.loads(row["line_breaks_json"] or "[]"),
        "sort_order": row["sort_order"],
        "demo": is_demo,
        "created_at": row["created_at"],
    }


def list_songs() -> list[dict[str, Any]]:
    conn = get_conn()
    rows = conn.execute("SELECT * FROM songs ORDER BY sort_order ASC, created_at DESC").fetchall()
    conn.close()
    return [row_to_song(r) for r in rows]


def get_song(song_id: str) -> dict[str, Any] | None:
    conn = get_conn()
    row = conn.execute("SELECT * FROM songs WHERE song_id = ?", (song_id,)).fetchone()
    conn.close()
    return row_to_song(row) if row else None


def upsert_song(song: dict[str, Any]) -> None:
    conn = get_conn()
    conn.execute(
        """
        INSERT INTO songs (
            song_id, title, duration_ms, bpm, beats_per_bar, measures,
            youtube_id, source_url, engine, transcriber_version, edited_measures_json,
            swing, annotations_json, dynamics_json, line_breaks_json,
            sort_order, demo, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(song_id) DO UPDATE SET
            title=excluded.title,
            duration_ms=excluded.duration_ms,
            bpm=excluded.bpm,
            beats_per_bar=excluded.beats_per_bar,
            measures=excluded.measures,
            youtube_id=excluded.youtube_id,
            source_url=excluded.source_url,
            engine=excluded.engine,
            transcriber_version=excluded.transcriber_version,
            edited_measures_json=excluded.edited_measures_json,
            swing=excluded.swing,
            annotations_json=excluded.annotations_json,
            dynamics_json=excluded.dynamics_json,
            line_breaks_json=excluded.line_breaks_json
        """,
        (
            song["song_id"],
            song["title"],
            int(song.get("duration_ms", 0)),
            float(song.get("bpm", 120.0)),
            int(song.get("beats_per_bar", 4)),
            int(song.get("measures", 0)),
            song.get("youtube_id"),
            song.get("source_url"),
            song.get("engine", "demucs"),
            song.get("transcriber_version", CURRENT_TRANSCRIBER_VERSION),
            json.dumps(sorted(set(int(x) for x in (song.get("edited_measures") or [])))),
            song.get("swing", "off"),
            json.dumps(song.get("annotations", {}), ensure_ascii=False),
            json.dumps(song.get("dynamics", []), ensure_ascii=False),
            json.dumps(song.get("line_breaks", []), ensure_ascii=False),
            int(song.get("sort_order", 0)),
            1 if song.get("demo") else 0,
            float(song.get("created_at", time.time())),
        ),
    )
    conn.commit()
    conn.close()


def delete_song_record(song_id: str) -> None:
    conn = get_conn()
    conn.execute("DELETE FROM songs WHERE song_id = ?", (song_id,))
    conn.commit()
    conn.close()


def update_song_field(song_id: str, **fields: Any) -> None:
    if not fields:
        return
    conn = get_conn()
    cols = []
    vals = []
    for k, v in fields.items():
        if k in ("annotations", "dynamics", "line_breaks", "edited_measures"):
            cols.append(f"{k}_json = ?")
            vals.append(json.dumps(v, ensure_ascii=False))
        else:
            cols.append(f"{k} = ?")
            vals.append(v)
    vals.append(song_id)
    conn.execute(f"UPDATE songs SET {', '.join(cols)} WHERE song_id = ?", vals)
    conn.commit()
    conn.close()


def mark_measures_edited(song_id: str, measure_indices: list[int]) -> list[int]:
    song = get_song(song_id)
    if not song:
        return []
    merged = sorted(set(int(x) for x in song.get("edited_measures") or []) | set(int(x) for x in measure_indices if x > 0))
    update_song_field(song_id, edited_measures=merged)
    return merged


def create_job(job_id: str, song_id: str, engine: str, title: str | None = None) -> dict[str, Any]:
    now = time.time()
    conn = get_conn()
    conn.execute(
        """
        INSERT INTO jobs (job_id, song_id, status, progress, stage, engine, title, error, result_json, created_at, updated_at)
        VALUES (?, ?, 'queued', 0, '排隊中…', ?, ?, NULL, NULL, ?, ?)
        """,
        (job_id, song_id, engine, title, now, now),
    )
    conn.commit()
    conn.close()
    return get_job(job_id)  # type: ignore


def update_job(
    job_id: str,
    status: str | None = None,
    progress: int | None = None,
    stage: str | None = None,
    title: str | None = None,
    error: str | None = None,
    result: dict[str, Any] | None = None,
) -> None:
    conn = get_conn()
    cols = ["updated_at = ?"]
    vals: list[Any] = [time.time()]
    if status is not None:
        cols.append("status = ?")
        vals.append(status)
    if progress is not None:
        cols.append("progress = ?")
        vals.append(progress)
    if stage is not None:
        cols.append("stage = ?")
        vals.append(stage)
    if title is not None:
        cols.append("title = ?")
        vals.append(title)
    if error is not None:
        cols.append("error = ?")
        vals.append(error)
    if result is not None:
        cols.append("result_json = ?")
        vals.append(json.dumps(result, ensure_ascii=False))
    vals.append(job_id)
    conn.execute(f"UPDATE jobs SET {', '.join(cols)} WHERE job_id = ?", vals)
    conn.commit()
    conn.close()


def get_job(job_id: str) -> dict[str, Any] | None:
    conn = get_conn()
    row = conn.execute("SELECT * FROM jobs WHERE job_id = ?", (job_id,)).fetchone()
    conn.close()
    if not row:
        return None
    d = dict(row)
    raw_res = d.pop("result_json", None)
    d["result"] = json.loads(raw_res) if raw_res else None
    return d


def list_playlists() -> list[dict[str, Any]]:
    conn = get_conn()
    rows = conn.execute("SELECT * FROM playlists ORDER BY created_at ASC").fetchall()
    conn.close()
    return [
        {
            "id": r["id"],
            "name": r["name"],
            "song_ids": json.loads(r["song_ids_json"] or "[]"),
            "created_at": r["created_at"],
        }
        for r in rows
    ]


def save_playlist(pid: str, name: str, song_ids: list[str]) -> dict[str, Any]:
    now = time.time()
    conn = get_conn()
    conn.execute(
        """
        INSERT INTO playlists (id, name, song_ids_json, created_at)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET name=excluded.name, song_ids_json=excluded.song_ids_json
        """,
        (pid, name, json.dumps(song_ids), now),
    )
    conn.commit()
    conn.close()
    return {"id": pid, "name": name, "song_ids": song_ids, "created_at": now}


def delete_playlist_record(pid: str) -> None:
    conn = get_conn()
    conn.execute("DELETE FROM playlists WHERE id = ?", (pid,))
    conn.commit()
    conn.close()
