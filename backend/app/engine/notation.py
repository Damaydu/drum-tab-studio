from __future__ import annotations

from collections import defaultdict
from math import gcd
from pathlib import Path
from xml.etree import ElementTree as ET

import mido

from .base import DRUM_SPEC, SUBDIVISION_DENOM

# Divisions per quarter note = 24 (exact LCM of 4, 3, 6, 8 -> supports straight 16th, triplets, sextuplets, 32nd!)
DIVISIONS = 24

COMPOUND_METERS = {6, 7, 12}

DURATION_TYPES = {
    96: ("whole", 0),
    72: ("half", 1),
    48: ("half", 0),
    36: ("quarter", 1),
    24: ("quarter", 0),
    18: ("eighth", 1),
    12: ("eighth", 0),
    9: ("16th", 1),
    8: ("eighth", 0),       # triplet eighth
    6: ("16th", 0),
    4: ("16th", 0),         # sextuplet 16th
    3: ("32nd", 0),
}


def _beat_type_for_bpb(bpb: int) -> int:
    return 8 if bpb in COMPOUND_METERS else 4


def _ticks_per_beat(bpb: int) -> int:
    return 12 if bpb in COMPOUND_METERS else DIVISIONS


def _note_tick_in_measure(note: dict, bpb: int) -> int:
    qp = note["quantized_position"]
    beat = max(1, int(qp["beat"]))
    sub = max(0, int(qp["subdivision"]))
    sub_type = qp.get("subdivision_type", "straight")
    denom = SUBDIVISION_DENOM.get(sub_type, 4)
    tpb = _ticks_per_beat(bpb)
    return (beat - 1) * tpb + int(round(sub * tpb / denom))


def _split_duration_to_segments(dur: int) -> list[tuple[int, str, int, tuple[int, int] | None]]:
    """Decompose an integer tick duration into valid MusicXML note/rest durations.

    Returns list of (ticks, note_type, dots, time_modification_or_None).
    """
    out: list[tuple[int, str, int, tuple[int, int] | None]] = []
    rem = max(1, dur)
    # Ordered greedy decomposition
    candidates = [
        (96, "whole", 0, None),
        (72, "half", 1, None),
        (48, "half", 0, None),
        (36, "quarter", 1, None),
        (24, "quarter", 0, None),
        (18, "eighth", 1, None),
        (12, "eighth", 0, None),
        (9, "16th", 1, None),
        (8, "eighth", 0, (3, 2)),
        (6, "16th", 0, None),
        (4, "16th", 0, (3, 2)),
        (3, "32nd", 0, None),
        (2, "32nd", 0, (3, 2)),
        (1, "64th", 0, None),
    ]
    while rem > 0:
        matched = False
        for ticks, ntype, dots, tmod in candidates:
            if ticks <= rem:
                out.append((ticks, ntype, dots, tmod))
                rem -= ticks
                matched = True
                break
        if not matched:
            out.append((rem, "32nd", 0, None))
            break
    return out


def generate_musicxml(
    sync_map: dict,
    title: str = "DrumSync Score",
    annotations: dict[str, str] | None = None,
    dynamics: list[dict] | None = None,
    line_breaks: list[int] | None = None,
) -> str:
    """Generate a clean, OSMD/MuseScore/GuitarPro-compatible MusicXML 4.0 percussion score."""
    annotations = annotations or {}
    dynamics = dynamics or []
    line_break_set = set(line_breaks or [])

    dyn_by_measure: dict[int, list[dict]] = defaultdict(list)
    for d in dynamics:
        m_i = int(d.get("measure_index", 0))
        if m_i > 0:
            dyn_by_measure[m_i].append(d)

    score = ET.Element("score-partwise", version="4.0")
    work = ET.SubElement(score, "work")
    ET.SubElement(work, "work-title").text = title

    ident = ET.SubElement(score, "identification")
    enc = ET.SubElement(ident, "encoding")
    ET.SubElement(enc, "software").text = "DrumSync Studio Local Engine"

    part_list = ET.SubElement(score, "part-list")
    score_part = ET.SubElement(part_list, "score-part", id="P1")
    ET.SubElement(score_part, "part-name").text = "Drumset"
    ET.SubElement(score_part, "part-abbreviation").text = "Dr."

    for cls, spec in DRUM_SPEC.items():
        si = ET.SubElement(score_part, "score-instrument", id=spec["id"])
        ET.SubElement(si, "instrument-name").text = spec["name"]
    for cls, spec in DRUM_SPEC.items():
        mi = ET.SubElement(score_part, "midi-instrument", id=spec["id"])
        ET.SubElement(mi, "midi-channel").text = "10"
        ET.SubElement(mi, "midi-program").text = "1"
        ET.SubElement(mi, "midi-unpitched").text = str(spec["midi"] + 1)

    part = ET.SubElement(score, "part", id="P1")
    bpm = int(round(float(sync_map.get("bpm", 120))))
    default_bpb = int(sync_map.get("beats_per_bar", 4))
    swing = sync_map.get("swing", "off")

    prev_bpb: int | None = None
    measures = sync_map.get("measures") or []
    visible_measures = [m for m in measures if not m.get("hidden", False)]
    if not visible_measures:
        visible_measures = [
            {
                "measure_index": 1,
                "beats_per_bar": default_bpb,
                "notes": [],
            }
        ]

    for idx_pos, m in enumerate(visible_measures):
        m_num = int(m["measure_index"])
        bpb = int(m.get("beats_per_bar") or default_bpb)
        beat_type = _beat_type_for_bpb(bpb)
        tpb = _ticks_per_beat(bpb)
        bar_ticks = bpb * tpb

        m_el = ET.SubElement(part, "measure", number=str(m_num))

        if m_num in line_break_set and idx_pos > 0:
            ET.SubElement(m_el, "print", {"new-system": "yes"})

        # Attributes on first measure or meter change
        if idx_pos == 0 or bpb != prev_bpb:
            attrs = ET.SubElement(m_el, "attributes")
            if idx_pos == 0:
                ET.SubElement(attrs, "divisions").text = str(DIVISIONS)
                key = ET.SubElement(attrs, "key")
                ET.SubElement(key, "fifths").text = "0"
            time_el = ET.SubElement(attrs, "time")
            ET.SubElement(time_el, "beats").text = str(bpb)
            ET.SubElement(time_el, "beat-type").text = str(beat_type)
            if idx_pos == 0:
                clef = ET.SubElement(attrs, "clef")
                ET.SubElement(clef, "sign").text = "percussion"
                ET.SubElement(clef, "line").text = "2"
            prev_bpb = bpb

        # Tempo & Swing direction on first measure
        if idx_pos == 0:
            direction = ET.SubElement(m_el, "direction", placement="above")
            dt = ET.SubElement(direction, "direction-type")
            metro = ET.SubElement(dt, "metronome")
            ET.SubElement(metro, "beat-unit").text = "quarter"
            ET.SubElement(metro, "per-minute").text = str(bpm)
            if swing in ("8th", "16th"):
                dt2 = ET.SubElement(direction, "direction-type")
                ET.SubElement(dt2, "words").text = f"Swing ({swing})"
            ET.SubElement(direction, "sound", tempo=str(bpm))

        # Section annotation (Intro, Verse, Chorus, Fill, etc.)
        ann = annotations.get(str(m_num))
        if ann:
            d_el = ET.SubElement(m_el, "direction", placement="above")
            dt = ET.SubElement(d_el, "direction-type")
            ET.SubElement(dt, "rehearsal", enclosure="rectangle").text = ann

        # Measure dynamics
        for dyn in dyn_by_measure.get(m_num, []):
            d_el = ET.SubElement(m_el, "direction", placement="below")
            dt = ET.SubElement(d_el, "direction-type")
            kind = dyn.get("kind", "")
            if kind in ("pp", "p", "mp", "mf", "f", "ff"):
                dyn_tag = ET.SubElement(dt, "dynamics")
                ET.SubElement(dyn_tag, kind)
            elif kind in ("crescendo", "diminuendo"):
                ET.SubElement(dt, "wedge", type=kind)
            elif kind == "stop":
                ET.SubElement(dt, "wedge", type="stop")

        # Separate notes into voice 1 (hands: cymbals/hihat/snare/toms) and voice 2 (feet: kick)
        v1_by_tick: dict[int, list[dict]] = defaultdict(list)
        v2_by_tick: dict[int, list[dict]] = defaultdict(list)
        for n in m.get("notes") or []:
            cls = n.get("drum_class", "snare")
            spec = DRUM_SPEC.get(cls, DRUM_SPEC["snare"])
            tick = max(0, min(bar_ticks - 1, _note_tick_in_measure(n, bpb)))
            if spec["voice"] == 2:
                v2_by_tick[tick].append(n)
            else:
                v1_by_tick[tick].append(n)

        _write_voice_to_measure(m_el, v1_by_tick, bar_ticks, voice_id="1", stem="up")
        if v2_by_tick:
            backup = ET.SubElement(m_el, "backup")
            ET.SubElement(backup, "duration").text = str(bar_ticks)
            _write_voice_to_measure(m_el, v2_by_tick, bar_ticks, voice_id="2", stem="down")

    xml_body = ET.tostring(score, encoding="unicode")
    header = (
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        '<!DOCTYPE score-partwise PUBLIC "-//Recordare//DTD MusicXML 4.0 Partwise//EN" '
        '"http://www.musicxml.org/dtds/partwise.dtd">\n'
    )
    return header + xml_body


def _write_voice_to_measure(
    m_el: ET.Element,
    notes_by_tick: dict[int, list[dict]],
    bar_ticks: int,
    voice_id: str,
    stem: str,
) -> None:
    if not notes_by_tick:
        # Full measure rest for voice 1
        if voice_id == "1":
            for ticks, ntype, dots, tmod in _split_duration_to_segments(bar_ticks):
                _append_rest(m_el, ticks, ntype, dots, tmod, voice_id)
        return

    ticks_sorted = sorted(notes_by_tick.keys())
    cursor = 0

    for idx, tick in enumerate(ticks_sorted):
        if tick > cursor:
            gap = tick - cursor
            for t_seg, ntype, dots, tmod in _split_duration_to_segments(gap):
                _append_rest(m_el, t_seg, ntype, dots, tmod, voice_id)
            cursor = tick

        next_tick = ticks_sorted[idx + 1] if idx + 1 < len(ticks_sorted) else bar_ticks
        # Limit single percussion note duration cleanly to at most 1 quarter note (24 ticks)
        avail = max(1, next_tick - tick)
        note_dur = min(avail, 24)
        segs = _split_duration_to_segments(note_dur)
        primary_ticks, ntype, dots, tmod = segs[0]

        chord_notes = notes_by_tick[tick]
        # Emit grace notes for flams / drags before main chord
        for n in chord_notes:
            if n.get("flam"):
                _append_grace_note(m_el, n, voice_id, stem)
            elif n.get("drag"):
                _append_grace_note(m_el, n, voice_id, stem)
                _append_grace_note(m_el, n, voice_id, stem)

        for ci, n in enumerate(chord_notes):
            _append_percussion_note(
                m_el,
                n,
                ticks=primary_ticks,
                ntype=ntype,
                dots=dots,
                tmod=tmod,
                voice_id=voice_id,
                stem=stem,
                is_chord=ci > 0,
            )

        cursor += primary_ticks
        # Fill remainder if note was capped shorter than next_tick
        if cursor < next_tick:
            rem = next_tick - cursor
            for t_seg, rtype, rdots, rtmod in _split_duration_to_segments(rem):
                _append_rest(m_el, t_seg, rtype, rdots, rtmod, voice_id)
            cursor = next_tick

    if cursor < bar_ticks:
        for t_seg, rtype, rdots, rtmod in _split_duration_to_segments(bar_ticks - cursor):
            _append_rest(m_el, t_seg, rtype, rdots, rtmod, voice_id)


def _append_rest(
    m_el: ET.Element,
    ticks: int,
    ntype: str,
    dots: int,
    tmod: tuple[int, int] | None,
    voice_id: str,
) -> None:
    note_el = ET.SubElement(m_el, "note")
    ET.SubElement(note_el, "rest")
    ET.SubElement(note_el, "duration").text = str(ticks)
    ET.SubElement(note_el, "voice").text = voice_id
    ET.SubElement(note_el, "type").text = ntype
    for _ in range(dots):
        ET.SubElement(note_el, "dot")
    if tmod:
        tm = ET.SubElement(note_el, "time-modification")
        ET.SubElement(tm, "actual-notes").text = str(tmod[0])
        ET.SubElement(tm, "normal-notes").text = str(tmod[1])


def _append_grace_note(m_el: ET.Element, note: dict, voice_id: str, stem: str) -> None:
    spec = DRUM_SPEC.get(note.get("drum_class", "snare"), DRUM_SPEC["snare"])
    n_el = ET.SubElement(m_el, "note")
    ET.SubElement(n_el, "grace", slash="yes")
    unp = ET.SubElement(n_el, "unpitched")
    ET.SubElement(unp, "display-step").text = spec["display_step"]
    ET.SubElement(unp, "display-octave").text = str(spec["display_octave"])
    ET.SubElement(n_el, "instrument", id=spec["id"])
    ET.SubElement(n_el, "voice").text = voice_id
    ET.SubElement(n_el, "type").text = "eighth"
    ET.SubElement(n_el, "stem").text = stem


def _append_percussion_note(
    m_el: ET.Element,
    note: dict,
    ticks: int,
    ntype: str,
    dots: int,
    tmod: tuple[int, int] | None,
    voice_id: str,
    stem: str,
    is_chord: bool,
) -> None:
    spec = DRUM_SPEC.get(note.get("drum_class", "snare"), DRUM_SPEC["snare"])
    n_el = ET.SubElement(m_el, "note")
    if is_chord:
        ET.SubElement(n_el, "chord")

    unp = ET.SubElement(n_el, "unpitched")
    ET.SubElement(unp, "display-step").text = spec["display_step"]
    ET.SubElement(unp, "display-octave").text = str(spec["display_octave"])

    ET.SubElement(n_el, "duration").text = str(ticks)
    ET.SubElement(n_el, "instrument", id=spec["id"])
    ET.SubElement(n_el, "voice").text = voice_id
    ET.SubElement(n_el, "type").text = ntype
    for _ in range(dots):
        ET.SubElement(n_el, "dot")
    if tmod:
        tm = ET.SubElement(n_el, "time-modification")
        ET.SubElement(tm, "actual-notes").text = str(tmod[0])
        ET.SubElement(tm, "normal-notes").text = str(tmod[1])

    ET.SubElement(n_el, "stem").text = stem

    nh_attrs = {}
    if note.get("ghost"):
        nh_attrs["parentheses"] = "yes"
    if spec["notehead"] != "normal" or nh_attrs:
        nh = ET.SubElement(n_el, "notehead", nh_attrs)
        nh.text = spec["notehead"]

    roll = int(note.get("roll") or 0)
    has_accent = bool(note.get("accent"))
    if has_accent or roll > 0:
        notations = ET.SubElement(n_el, "notations")
        if has_accent:
            art = ET.SubElement(notations, "articulations")
            ET.SubElement(art, "accent")
        if roll > 0:
            orn = ET.SubElement(notations, "ornaments")
            ET.SubElement(orn, "tremolo", type="single").text = str(min(3, roll))


def generate_midi_bytes(sync_map: dict, title: str = "DrumSync Score") -> bytes:
    """Export General MIDI Channel 10 percussion track (.mid) from sync_map."""
    import io

    ppq = 480
    mid = mido.MidiFile(ticks_per_beat=ppq)
    track = mido.MidiTrack()
    mid.tracks.append(track)

    bpm = max(40.0, float(sync_map.get("bpm", 120.0)))
    safe_name = title.encode("ascii", "ignore").decode("ascii").strip() or "DrumSync Score"
    track.append(mido.MetaMessage("track_name", name=safe_name, time=0))
    track.append(mido.MetaMessage("set_tempo", tempo=mido.bpm2tempo(bpm), time=0))

    default_bpb = int(sync_map.get("beats_per_bar", 4))
    swing = sync_map.get("swing", "off")
    events: list[tuple[int, int, int, bool]] = []  # (abs_tick, midi_note, vel, is_on)

    measure_offset_ticks = 0
    for m in sync_map.get("measures") or []:
        if m.get("hidden"):
            continue
        bpb = int(m.get("beats_per_bar") or default_bpb)
        tpb = ppq // 2 if bpb in COMPOUND_METERS else ppq
        for n in m.get("notes") or []:
            spec = DRUM_SPEC.get(n.get("drum_class", "snare"), DRUM_SPEC["snare"])
            midi_note = spec["midi"]
            qp = n["quantized_position"]
            beat = max(1, int(qp["beat"]))
            sub = max(0, int(qp["subdivision"]))
            denom = SUBDIVISION_DENOM.get(qp.get("subdivision_type", "straight"), 4)
            frac = sub / float(denom)

            # Apply swing offset on off-beats
            if swing == "8th" and denom == 4 and sub == 2:
                frac = 2.0 / 3.0
            elif swing == "16th" and denom == 4 and sub in (1, 3):
                frac = (sub - 1) / 4.0 + (2.0 / 3.0) * 0.5

            abs_tick = measure_offset_ticks + int(round((beat - 1 + frac) * tpb))
            vel_norm = float(n.get("velocity", 0.7))
            if n.get("ghost"):
                vel_norm = min(vel_norm, 0.25)
            elif n.get("accent"):
                vel_norm = max(vel_norm, 0.95)
            midi_vel = max(18, min(127, int(round(vel_norm * 127))))

            # Flam grace hit 30 ticks before main hit
            if n.get("flam"):
                gt = max(0, abs_tick - 28)
                events.append((gt, midi_note, max(20, midi_vel // 2), True))
                events.append((gt + 24, midi_note, 0, False))
            elif n.get("drag"):
                for offset in (52, 26):
                    gt = max(0, abs_tick - offset)
                    events.append((gt, midi_note, max(20, midi_vel // 2), True))
                    events.append((gt + 20, midi_note, 0, False))

            roll = int(n.get("roll") or 0)
            if roll > 0:
                reps = min(8, 2 ** roll)
                step = max(20, (ppq // 2) // reps)
                for r in range(reps):
                    rt = abs_tick + r * step
                    events.append((rt, midi_note, max(30, int(midi_vel * (0.85 if r > 0 else 1.0))), True))
                    events.append((rt + step - 4, midi_note, 0, False))
            else:
                events.append((abs_tick, midi_note, midi_vel, True))
                events.append((abs_tick + 60, midi_note, 0, False))

        measure_offset_ticks += bpb * tpb

    events.sort(key=lambda e: (e[0], 0 if not e[3] else 1))
    last_tick = 0
    for tick, note_num, vel, is_on in events:
        delta = max(0, tick - last_tick)
        msg_type = "note_on" if is_on else "note_off"
        track.append(mido.Message(msg_type, channel=9, note=note_num, velocity=vel, time=delta))
        last_tick = tick

    buf = io.BytesIO()
    mid.save(file=buf)
    return buf.getvalue()
