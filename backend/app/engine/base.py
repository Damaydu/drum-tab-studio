from __future__ import annotations

from abc import ABC, abstractmethod
from dataclasses import dataclass
from pathlib import Path
from typing import Callable

ProgressCallback = Callable[[int, str], None]

# 11 core drum classes matching DrumSync's audio & notation architecture
DRUM_CLASSES = [
    "kick",
    "snare",
    "snare_rim",
    "hihat",
    "hihat_open",
    "ride",
    "ride_bell",
    "cymbal",
    "tom",
    "tom2",
    "floor_tom",
]

# General MIDI Percussion (Channel 10) mapping + MusicXML percussion display coordinates
DRUM_SPEC: dict[str, dict] = {
    "kick": {
        "id": "P1-I36",
        "name": "Bass Drum 1",
        "midi": 36,
        "display_step": "F",
        "display_octave": 4,
        "notehead": "normal",
        "stem": "down",
        "voice": 2,
    },
    "snare": {
        "id": "P1-I38",
        "name": "Acoustic Snare",
        "midi": 38,
        "display_step": "C",
        "display_octave": 5,
        "notehead": "normal",
        "stem": "up",
        "voice": 1,
    },
    "snare_rim": {
        "id": "P1-I37",
        "name": "Side Stick / Rimshot",
        "midi": 37,
        "display_step": "C",
        "display_octave": 5,
        "notehead": "x",
        "stem": "up",
        "voice": 1,
    },
    "hihat": {
        "id": "P1-I42",
        "name": "Closed Hi-Hat",
        "midi": 42,
        "display_step": "G",
        "display_octave": 5,
        "notehead": "x",
        "stem": "up",
        "voice": 1,
    },
    "hihat_open": {
        "id": "P1-I46",
        "name": "Open Hi-Hat",
        "midi": 46,
        "display_step": "G",
        "display_octave": 5,
        "notehead": "circle-x",
        "stem": "up",
        "voice": 1,
    },
    "ride": {
        "id": "P1-I51",
        "name": "Ride Cymbal 1",
        "midi": 51,
        "display_step": "F",
        "display_octave": 5,
        "notehead": "x",
        "stem": "up",
        "voice": 1,
    },
    "ride_bell": {
        "id": "P1-I53",
        "name": "Ride Bell",
        "midi": 53,
        "display_step": "F",
        "display_octave": 5,
        "notehead": "diamond",
        "stem": "up",
        "voice": 1,
    },
    "cymbal": {
        "id": "P1-I49",
        "name": "Crash Cymbal 1",
        "midi": 49,
        "display_step": "A",
        "display_octave": 5,
        "notehead": "x",
        "stem": "up",
        "voice": 1,
    },
    "tom": {
        "id": "P1-I48",
        "name": "Hi-Mid Tom",
        "midi": 48,
        "display_step": "E",
        "display_octave": 5,
        "notehead": "normal",
        "stem": "up",
        "voice": 1,
    },
    "tom2": {
        "id": "P1-I45",
        "name": "Low Tom",
        "midi": 45,
        "display_step": "D",
        "display_octave": 5,
        "notehead": "normal",
        "stem": "up",
        "voice": 1,
    },
    "floor_tom": {
        "id": "P1-I41",
        "name": "Low Floor Tom",
        "midi": 41,
        "display_step": "A",
        "display_octave": 4,
        "notehead": "normal",
        "stem": "up",
        "voice": 1,
    },
}

SUBDIVISION_DENOM = {
    "straight": 4,
    "triplet": 3,
    "sextuplet": 6,
    "thirtysecond": 8,
}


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
