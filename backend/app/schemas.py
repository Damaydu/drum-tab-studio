from __future__ import annotations

from typing import Any, Literal
from pydantic import BaseModel, Field


class YoutubeJobRequest(BaseModel):
    url: str
    engine: Literal["demucs", "dsp"] = "demucs"
    beats_per_bar: int = Field(default=4, ge=2, le=12)
    tempo_mode: Literal["auto", "ballad"] = "auto"
    title: str | None = None


class RenameRequest(BaseModel):
    title: str = Field(min_length=1, max_length=200)


class SongOrderRequest(BaseModel):
    order: list[str]


class ReanalyseRequest(BaseModel):
    engine: Literal["demucs", "dsp"] = "demucs"
    beats_per_bar: int | None = Field(default=None, ge=2, le=12)
    tempo_mode: Literal["auto", "ballad"] = "auto"
    preserve_edits: bool = False


class EditNoteOp(BaseModel):
    op: Literal[
        "set",
        "delete",
        "clear_measure",
        "hide_measures",
        "unhide_measures",
        "replace_measure",
        "confirm_auto_filled",
        "clear_auto_filled",
    ]
    measure_index: int | None = None
    measure_indices: list[int] | None = None
    beat: int | None = None
    subdivision: int | None = None
    subdivision_type: Literal["straight", "triplet", "sextuplet", "thirtysecond"] = "straight"
    drum_class: str | None = None
    velocity: float | None = None
    flam: bool = False
    ghost: bool = False
    accent: bool = False
    roll: int = 0
    drag: bool = False
    notes: list[dict[str, Any]] | None = None


class EditNotesRequest(BaseModel):
    ops: list[EditNoteOp]
    commit: bool = True
    variant: Literal["normal", "simple"] = "normal"


class SimplifyRequest(BaseModel):
    force: bool = False


class MeterRequest(BaseModel):
    beats_per_bar: int = Field(ge=2, le=12)
    measure_index: int | None = None
    reanalyse: bool = False
    preserve_edits: bool = False


class BpmUpdateRequest(BaseModel):
    bpm: float = Field(ge=30.0, le=300.0)
    variant: Literal["normal", "simple"] = "normal"


class AnnotationRequest(BaseModel):
    measure_index: int = Field(ge=1)
    text: str = ""
    variant: Literal["normal", "simple"] = "normal"


class DynamicsRequest(BaseModel):
    dynamics: list[dict[str, Any]]
    variant: Literal["normal", "simple"] = "normal"


class SwingRequest(BaseModel):
    swing: Literal["off", "8th", "16th"]
    variant: Literal["normal", "simple"] = "normal"


class LineBreaksRequest(BaseModel):
    line_breaks: list[int]
    variant: Literal["normal", "simple"] = "normal"


class PlaylistCreateRequest(BaseModel):
    name: str = Field(min_length=1, max_length=120)


class PlaylistRenameRequest(BaseModel):
    name: str = Field(min_length=1, max_length=120)


class PlaylistSongsRequest(BaseModel):
    song_ids: list[str]
