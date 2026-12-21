from __future__ import annotations

from abc import ABC, abstractmethod
from dataclasses import dataclass
from pathlib import Path
from typing import Callable

ProgressCallback = Callable[[int, str], None]

# Bump this whenever the neural transcription pipeline improves so older songs show "有新版辨識"
CURRENT_TRANSCRIBER_VERSION = "v2.1-ballad-musescore"

# 15 MuseScore / DrumSync standard drum classes (11 core + 4 extra via "+ 鼓件")
DRUM_CLASSES = [
    "kick",
    "snare",
    "snare_rim",
    "hihat",
    "hihat_open",
    "hihat_pedal",
    "ride",
    "ride_bell",
    "cymbal",
    "crash2",
    "china",
    "splash",
    "tom",
    "tom2",
    "floor_tom",
]

EXTRA_DRUM_CLASSES = {"hihat_pedal", "crash2", "china", "splash"}

# Exact MuseScore 4 / General MIDI Channel 10 Percussion mapping & MusicXML staff coordinates
# Note: MusicXML <midi-unpitched> is 1-indexed (MIDI pitch + 1), matching MuseScore & DrumSync.
DRUM_SPEC: dict[str, dict] = {
    "kick": {
        "id": "P1-I37",
        "name": "Bass Drum 1",
        "label": "大鼓",
        "midi": 36,
        "display_step": "F",
        "display_octave": 4,
        "notehead": "normal",
        "stem": "down",
        "voice": 2,
        "extra": False,
    },
    "snare": {
        "id": "P1-I39",
        "name": "Acoustic Snare",
        "label": "小鼓",
        "midi": 38,
        "display_step": "C",
        "display_octave": 5,
        "notehead": "normal",
        "stem": "up",
        "voice": 1,
        "extra": False,
    },
    "snare_rim": {
        "id": "P1-I38",
        "name": "Side Stick",
        "label": "小鼓邊擊",
        "midi": 37,
        "display_step": "C",
        "display_octave": 5,
        "notehead": "x",
        "stem": "up",
        "voice": 1,
        "extra": False,
    },
    "hihat": {
        "id": "P1-I43",
        "name": "Closed Hi-Hat",
        "label": "Hi-hat",
        "midi": 42,
        "display_step": "G",
        "display_octave": 5,
        "notehead": "x",
        "stem": "up",
        "voice": 1,
        "extra": False,
    },
    "hihat_open": {
        "id": "P1-I47",
        "name": "Open Hi-Hat",
        "label": "Hi-hat（開）",
        "midi": 46,
        "display_step": "G",
        "display_octave": 5,
        "notehead": "circle-x",
        "stem": "up",
        "voice": 1,
        "extra": False,
    },
    "hihat_pedal": {
        "id": "P1-I45",
        "name": "Pedal Hi-Hat",
        "label": "踏鈸",
        "midi": 44,
        "display_step": "C",
        "display_octave": 4,
        "notehead": "x",
        "stem": "down",
        "voice": 2,
        "extra": True,
    },
    "tom": {
        "id": "P1-I48",
        "name": "Low-Mid Tom",
        "label": "Tom 1",
        "midi": 47,
        "display_step": "E",
        "display_octave": 5,
        "notehead": "normal",
        "stem": "up",
        "voice": 1,
        "extra": False,
    },
    "tom2": {
        "id": "P1-I46",
        "name": "Low Tom",
        "label": "Tom 2",
        "midi": 45,
        "display_step": "D",
        "display_octave": 5,
        "notehead": "normal",
        "stem": "up",
        "voice": 1,
        "extra": False,
    },
    "floor_tom": {
        "id": "P1-I44",
        "name": "High Floor Tom",
        "label": "落地鼓",
        "midi": 43,
        "display_step": "A",
        "display_octave": 4,
        "notehead": "normal",
        "stem": "up",
        "voice": 1,
        "extra": False,
    },
    "ride": {
        "id": "P1-I52",
        "name": "Ride Cymbal 1",
        "label": "Ride",
        "midi": 51,
        "display_step": "F",
        "display_octave": 5,
        "notehead": "x",
        "stem": "up",
        "voice": 1,
        "extra": False,
    },
    "ride_bell": {
        "id": "P1-I54",
        "name": "Ride Bell",
        "label": "Ride 鈴",
        "midi": 53,
        "display_step": "F",
        "display_octave": 5,
        "notehead": "diamond",
        "stem": "up",
        "voice": 1,
        "extra": False,
    },
    "cymbal": {
        "id": "P1-I50",
        "name": "Crash Cymbal 1",
        "label": "Crash",
        "midi": 49,
        "display_step": "A",
        "display_octave": 5,
        "notehead": "x",
        "stem": "up",
        "voice": 1,
        "extra": False,
    },
    "crash2": {
        "id": "P1-I58",
        "name": "Crash Cymbal 2",
        "label": "Crash 2",
        "midi": 57,
        "display_step": "B",
        "display_octave": 5,
        "notehead": "x",
        "stem": "up",
        "voice": 1,
        "extra": True,
    },
    "china": {
        "id": "P1-I53",
        "name": "Chinese Cymbal",
        "label": "China",
        "midi": 52,
        "display_step": "C",
        "display_octave": 6,
        "notehead": "x",
        "stem": "up",
        "voice": 1,
        "extra": True,
    },
    "splash": {
        "id": "P1-I56",
        "name": "Splash Cymbal",
        "label": "Splash",
        "midi": 55,
        "display_step": "D",
        "display_octave": 6,
        "notehead": "x",
        "stem": "up",
        "voice": 1,
        "extra": True,
    },
}

SUBDIVISION_DENOM = {
    "straight": 4,
    "triplet": 3,
    "sextuplet": 6,
    "thirtysecond": 8,
}


def base_voice(drum_class: str) -> str:
    """Group mutually-exclusive articulation variants on the same editor row."""
    if drum_class == "hihat_open":
        return "hihat"
    if drum_class == "ride_bell":
        return "ride"
    if drum_class == "snare_rim":
        return "snare"
    return drum_class


@dataclass
class StemSeparationResult:
    original_wav: Path
    drums_wav: Path
    no_drums_wav: Path
    engine_name: str


class BaseStemSeparator(ABC):
    name: str

    @abstractmethod
    def is_available(self) -> bool:
        ...

    @abstractmethod
    def separate(
        self,
        input_wav: Path,
        output_dir: Path,
        on_progress: ProgressCallback | None = None,
    ) -> StemSeparationResult:
        ...


class BaseDrumTranscriber(ABC):
    name: str

    @abstractmethod
    def transcribe(
        self,
        drums_wav: Path,
        original_wav: Path,
        beats_per_bar: int = 4,
        on_progress: ProgressCallback | None = None,
    ) -> dict:
        """Returns a DrumSync-compatible sync_map dict."""
        ...
