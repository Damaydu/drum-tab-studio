from __future__ import annotations

import io
from collections import defaultdict
from dataclasses import dataclass
from xml.etree import ElementTree as ET

import mido

from .base import DRUM_SPEC, SUBDIVISION_DENOM

# Divisions per quarter note = 24 (exact LCM of 4, 3, 6, 8 -> straight 16th, triplets, sextuplets, 32nd)
DIVISIONS = 24

COMPOUND_METERS = {6, 7, 12}

BEAM_LEVELS = {
    "eighth": 1,
    "16th": 2,
    "32nd": 3,
    "64th": 4,
}


def _beat_type_for_bpb(bpb: int) -> int:
    return 8 if bpb in COMPOUND_METERS else 4


def _ticks_per_beat(bpb: int) -> int:
    return 12 if bpb in COMPOUND_METERS else DIVISIONS


def _beam_group_ticks(bpb: int) -> int:
    """MuseScore-standard beam grouping span in ticks."""
    if bpb in (6, 12):
        return 36  # 3 eighth notes per dotted-quarter group
    return 24  # 1 quarter note beat


def _note_tick_in_measure(note: dict, bpb: int) -> int:
    qp = note["quantized_position"]
    beat = max(1, int(qp["beat"]))
    sub = max(0, int(qp["subdivision"]))
    sub_type = qp.get("subdivision_type", "straight")
    denom = SUBDIVISION_DENOM.get(sub_type, 4)
    tpb = _ticks_per_beat(bpb)
    return (beat - 1) * tpb + int(round(sub * tpb / denom))


def _split_duration_to_segments(dur: int) -> list[tuple[int, str, int, tuple[int, int] | None]]:
    """Decompose an integer tick duration into valid MusicXML note/rest durations."""
    out: list[tuple[int, str, int, tuple[int, int] | None]] = []
    rem = max(1, dur)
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


def _split_rest_at_beats(
    start_tick: int,
    end_tick: int,
    group_ticks: int,
) -> list[tuple[int, int, str, int, tuple[int, int] | None]]:
    """Split rests strictly at beat boundaries (MuseScore / DrumSync drumset standard).

    Never emits floating half-rests inside active drum bars (which collide with kicks/snares);
    instead emits crisp quarter rests per empty beat, and splits 18-tick sub-beat rests cleanly
    into eighth + 16th rests (matching target notation like `𝄾 𝄿 𝅘𝅥𝅮`).
    """
    out: list[tuple[int, int, str, int, tuple[int, int] | None]] = []
    cur = start_tick
    while cur < end_tick:
        next_boundary = ((cur // group_ticks) + 1) * group_ticks
        seg_end = min(end_tick, next_boundary)
        span = seg_end - cur
        if span == 18:
            # Clean drummer sight-reading: 8th rest + 16th rest rather than dotted-8th rest
            out.append((cur, 12, "eighth", 0, None))
            out.append((cur + 12, 6, "16th", 0, None))
            cur = seg_end
            continue
        for t_seg, ntype, dots, tmod in _split_duration_to_segments(span):
            out.append((cur, t_seg, ntype, dots, tmod))
            cur += t_seg
    return out


@dataclass
class _VoiceEvent:
    kind: str  # "note" | "rest"
    start_tick: int
    ticks: int
    ntype: str
    dots: int
    tmod: tuple[int, int] | None
    notes: list[dict]
    beams: dict[int, str]
    tuplet_mark: str | None = None  # "start" | "stop" | None


def _compute_beams_and_tuplets(events: list[_VoiceEvent], group_ticks: int) -> None:
    """Assign MuseScore-style beat-grouped <beam> states and <tuplet> brackets."""
    n = len(events)
    i = 0
    while i < n:
        ev = events[i]
        if ev.kind != "note" or BEAM_LEVELS.get(ev.ntype, 0) == 0:
            i += 1
            continue
        grp = ev.start_tick // group_ticks
        j = i + 1
        while j < n:
            nxt = events[j]
            if nxt.kind != "note" or BEAM_LEVELS.get(nxt.ntype, 0) == 0:
                break
            if nxt.start_tick // group_ticks != grp:
                break
            j += 1

        run = events[i:j]
        if len(run) >= 2:
            max_lvl = max(BEAM_LEVELS.get(e.ntype, 0) for e in run)
            for lvl in range(1, max_lvl + 1):
                for k, item in enumerate(run):
                    lv = BEAM_LEVELS.get(item.ntype, 0)
                    if lv < lvl:
                        continue
                    has_prev = k > 0 and BEAM_LEVELS.get(run[k - 1].ntype, 0) >= lvl
                    has_next = k + 1 < len(run) and BEAM_LEVELS.get(run[k + 1].ntype, 0) >= lvl
                    if has_prev and has_next:
                        item.beams[lvl] = "continue"
                    elif has_next:
                        item.beams[lvl] = "begin"
                    elif has_prev:
                        item.beams[lvl] = "end"
                    else:
                        item.beams[lvl] = "backward hook" if k > 0 else "forward hook"
        i = j

    # Assign tuplet start/stop brackets on contiguous time-modified notes within the same beat
    i = 0
    while i < n:
        ev = events[i]
        if ev.tmod is None:
            i += 1
            continue
        grp = ev.start_tick // group_ticks
        j = i + 1
        while j < n and events[j].tmod == ev.tmod and events[j].start_tick // group_ticks == grp:
            j += 1
        if j - i >= 2:
            events[i].tuplet_mark = "start"
            events[j - 1].tuplet_mark = "stop"
        i = j


def _collect_measure_directions(
    dynamics: list[dict],
    measures_by_num: dict[int, dict],
    default_bpb: int,
) -> tuple[dict[int, list[tuple[int, str, str]]], set[int]]:
    """Map dynamics & cross-measure wedges to (tick, dir_kind, value) per measure.

    Returns (events_by_measure, measures_with_dynamics_set).
    """
    events: dict[int, list[tuple[int, str, str]]] = defaultdict(list)
    touched: set[int] = set()

    for d in dynamics:
        m_start = int(d.get("measure_index", 0))
        kind = str(d.get("kind", "")).strip()
        if m_start <= 0 or not kind:
            continue
        m_obj = measures_by_num.get(m_start)
        bpb = int(m_obj.get("beats_per_bar") or default_bpb) if m_obj else default_bpb
        tpb = _ticks_per_beat(bpb)
        beat = max(1, min(bpb, int(d.get("beat") or 1)))
        start_tick = (beat - 1) * tpb
        touched.add(m_start)

        if kind in ("pp", "p", "mp", "mf", "f", "ff"):
            events[m_start].append((start_tick, "dynamics", kind))
        elif kind in ("crescendo", "diminuendo"):
            events[m_start].append((start_tick, "wedge", kind))
            m_end = int(d.get("end_measure_index") or 0)
            if m_end >= m_start:
                end_obj = measures_by_num.get(m_end)
                end_bpb = int(end_obj.get("beats_per_bar") or default_bpb) if end_obj else default_bpb
                end_tpb = _ticks_per_beat(end_bpb)
                end_beat = max(1, min(end_bpb, int(d.get("end_beat") or end_bpb)))
                end_tick = end_beat * end_tpb  # End of target beat
                events[m_end].append((end_tick, "wedge", "stop"))
                for mid in range(m_start, m_end + 1):
                    touched.add(mid)
        elif kind == "stop":
            events[m_start].append((start_tick, "wedge", "stop"))

    for m_num in events:
        events[m_num].sort(key=lambda x: x[0])
    return events, touched


def _append_direction_event(m_el: ET.Element, dir_kind: str, val: str) -> None:
    d_el = ET.SubElement(m_el, "direction", placement="below")
    dt = ET.SubElement(d_el, "direction-type")
    if dir_kind == "dynamics":
        dyn_tag = ET.SubElement(dt, "dynamics")
        ET.SubElement(dyn_tag, val)
    elif dir_kind == "wedge":
        ET.SubElement(dt, "wedge", type=val)


def generate_musicxml(
    sync_map: dict,
    title: str = "DrumSync Score",
    annotations: dict[str, str] | None = None,
    dynamics: list[dict] | None = None,
    line_breaks: list[int] | None = None,
) -> str:
    """Generate a MuseScore 4 / OSMD / GuitarPro-compatible MusicXML 4.0 15-voice percussion score."""
    annotations = annotations or {}
    dynamics = dynamics or []
    line_break_set = set(line_breaks or [])

    score = ET.Element("score-partwise", version="4.0")
    work = ET.SubElement(score, "work")
    ET.SubElement(work, "work-title").text = title

    ident = ET.SubElement(score, "identification")
    enc = ET.SubElement(ident, "encoding")
    ET.SubElement(enc, "software").text = "DrumSync Studio Local Engine v2"

    part_list = ET.SubElement(score, "part-list")
    score_part = ET.SubElement(part_list, "score-part", id="P1")
    ET.SubElement(score_part, "part-name").text = "Drumset"
    ET.SubElement(score_part, "part-abbreviation").text = "Dr."

    for _cls, spec in DRUM_SPEC.items():
        si = ET.SubElement(score_part, "score-instrument", id=spec["id"])
        ET.SubElement(si, "instrument-name").text = spec["name"]
    for _cls, spec in DRUM_SPEC.items():
        mi = ET.SubElement(score_part, "midi-instrument", id=spec["id"])
        ET.SubElement(mi, "midi-channel").text = "10"
        ET.SubElement(mi, "midi-program").text = "1"
        ET.SubElement(mi, "midi-unpitched").text = str(spec["midi"] + 1)

    part = ET.SubElement(score, "part", id="P1")
    bpm = int(round(float(sync_map.get("bpm", 120))))
    default_bpb = int(sync_map.get("beats_per_bar", 4))
    swing = sync_map.get("swing", "off")

    measures = sync_map.get("measures") or []
    visible_measures = [m for m in measures if not m.get("hidden", False)]
    if not visible_measures:
        visible_measures = [{"measure_index": 1, "beats_per_bar": default_bpb, "notes": []}]

    measures_by_num = {int(m["measure_index"]): m for m in visible_measures}
    dir_by_measure, dyn_touched = _collect_measure_directions(dynamics, measures_by_num, default_bpb)

    # Identify contiguous empty-measure runs eligible for <multiple-rest> consolidation
    multi_rest_starts: dict[int, int] = {}  # idx_pos -> count
    multi_rest_member: set[int] = set()
    i = 0
    while i < len(visible_measures):
        m = visible_measures[i]
        m_num = int(m["measure_index"])
        bpb_i = int(m.get("beats_per_bar") or default_bpb)
        if not (m.get("notes") or []) and not m.get("pickup", False) and m_num not in dyn_touched:
            j = i + 1
            while j < len(visible_measures):
                mj = visible_measures[j]
                mj_num = int(mj["measure_index"])
                bpb_j = int(mj.get("beats_per_bar") or default_bpb)
                if (
                    (mj.get("notes") or [])
                    or mj.get("pickup", False)
                    or bpb_j != bpb_i
                    or mj_num in line_break_set
                    or str(mj_num) in annotations
                    or mj_num in dyn_touched
                ):
                    break
                j += 1
            run_len = j - i
            if run_len >= 2:
                multi_rest_starts[i] = run_len
                for k in range(i, j):
                    multi_rest_member.add(k)
            i = j
        else:
            i += 1

    prev_bpb: int | None = None

    for idx_pos, m in enumerate(visible_measures):
        m_num = int(m["measure_index"])
        bpb = int(m.get("beats_per_bar") or default_bpb)
        beat_type = _beat_type_for_bpb(bpb)
        tpb = _ticks_per_beat(bpb)
        bar_ticks = bpb * tpb
        group_ticks = _beam_group_ticks(bpb)

        m_el = ET.SubElement(part, "measure", number=str(m_num))

        if m_num in line_break_set and idx_pos > 0:
            ET.SubElement(m_el, "print", {"new-system": "yes"})

        need_attrs = idx_pos == 0 or bpb != prev_bpb or idx_pos in multi_rest_starts
        if need_attrs:
            attrs = ET.SubElement(m_el, "attributes")
            if idx_pos == 0:
                ET.SubElement(attrs, "divisions").text = str(DIVISIONS)
                key = ET.SubElement(attrs, "key")
                ET.SubElement(key, "fifths").text = "0"
            if idx_pos == 0 or bpb != prev_bpb:
                time_el = ET.SubElement(attrs, "time")
                ET.SubElement(time_el, "beats").text = str(bpb)
                ET.SubElement(time_el, "beat-type").text = str(beat_type)
                prev_bpb = bpb
            if idx_pos == 0:
                clef = ET.SubElement(attrs, "clef")
                ET.SubElement(clef, "sign").text = "percussion"
                ET.SubElement(clef, "line").text = "2"
            if idx_pos in multi_rest_starts:
                ms = ET.SubElement(attrs, "measure-style")
                ET.SubElement(ms, "multiple-rest").text = str(multi_rest_starts[idx_pos])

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

        # Section annotation (Intro, Verse, Chorus, etc.)
        ann = annotations.get(str(m_num))
        if ann:
            d_el = ET.SubElement(m_el, "direction", placement="above")
            dt = ET.SubElement(d_el, "direction-type")
            ET.SubElement(dt, "rehearsal", enclosure="rectangle").text = ann

        # Whole-measure rest for multi-rest members or completely empty bars
        if idx_pos in multi_rest_member or not (m.get("notes") or []):
            for _tk, dk, dv in dir_by_measure.get(m_num, []):
                _append_direction_event(m_el, dk, dv)
            rest_note = ET.SubElement(m_el, "note")
            ET.SubElement(rest_note, "rest", measure="yes")
            ET.SubElement(rest_note, "duration").text = str(bar_ticks)
            ET.SubElement(rest_note, "voice").text = "1"
            continue

        # Separate notes into voice 1 (hands: stems up) and voice 2 (feet: kick & hihat_pedal, stems down)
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

        has_both_voices = bool(v1_by_tick and v2_by_tick)
        _write_voice_to_measure(
            m_el,
            v1_by_tick,
            bar_ticks=bar_ticks,
            group_ticks=group_ticks,
            voice_id="1",
            stem="up",
            directions=dir_by_measure.get(m_num, []),
            dual_voice=has_both_voices,
        )
        if v2_by_tick:
            backup = ET.SubElement(m_el, "backup")
            ET.SubElement(backup, "duration").text = str(bar_ticks)
            _write_voice_to_measure(
                m_el,
                v2_by_tick,
                bar_ticks=bar_ticks,
                group_ticks=group_ticks,
                voice_id="2",
                stem="down",
                directions=[],
                dual_voice=has_both_voices,
            )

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
    group_ticks: int,
    voice_id: str,
    stem: str,
    directions: list[tuple[int, str, str]],
    dual_voice: bool = False,
) -> None:
    events: list[_VoiceEvent] = []

    if not notes_by_tick:
        if voice_id == "1":
            for start_t, t_seg, ntype, dots, tmod in _split_rest_at_beats(0, bar_ticks, group_ticks):
                events.append(_VoiceEvent("rest", start_t, t_seg, ntype, dots, tmod, [], {}))
    else:
        ticks_sorted = sorted(notes_by_tick.keys())
        cursor = 0
        for idx, tick in enumerate(ticks_sorted):
            if tick > cursor:
                for start_t, t_seg, ntype, dots, tmod in _split_rest_at_beats(cursor, tick, group_ticks):
                    events.append(_VoiceEvent("rest", start_t, t_seg, ntype, dots, tmod, [], {}))
                cursor = tick

            next_tick = ticks_sorted[idx + 1] if idx + 1 < len(ticks_sorted) else bar_ticks
            beat_end = ((tick // group_ticks) + 1) * group_ticks
            avail = max(1, next_tick - tick)
            if tick % group_ticks == 0:
                note_dur = min(avail, group_ticks)
            else:
                note_dur = min(avail, max(1, beat_end - tick))

            segs = _split_duration_to_segments(note_dur)
            primary_ticks, ntype, dots, tmod = segs[0]
            events.append(
                _VoiceEvent(
                    kind="note",
                    start_tick=tick,
                    ticks=primary_ticks,
                    ntype=ntype,
                    dots=dots,
                    tmod=tmod,
                    notes=notes_by_tick[tick],
                    beams={},
                )
            )
            cursor += primary_ticks
            if cursor < next_tick:
                for start_t, t_seg, rtype, rdots, rtmod in _split_rest_at_beats(cursor, next_tick, group_ticks):
                    events.append(_VoiceEvent("rest", start_t, t_seg, rtype, rdots, rtmod, [], {}))
                cursor = next_tick

        if cursor < bar_ticks:
            for start_t, t_seg, rtype, rdots, rtmod in _split_rest_at_beats(cursor, bar_ticks, group_ticks):
                events.append(_VoiceEvent("rest", start_t, t_seg, rtype, rdots, rtmod, [], {}))

    _compute_beams_and_tuplets(events, group_ticks)

    pending_dirs = list(directions)
    for ev in events:
        while pending_dirs and pending_dirs[0][0] <= ev.start_tick:
            _tk, dk, dv = pending_dirs.pop(0)
            _append_direction_event(m_el, dk, dv)

        if ev.kind == "rest":
            _append_rest(m_el, ev.ticks, ev.ntype, ev.dots, ev.tmod, voice_id, dual_voice=dual_voice)
        else:
            for n in ev.notes:
                if n.get("flam"):
                    _append_grace_note(m_el, n, voice_id, stem)
                elif n.get("drag"):
                    _append_grace_note(m_el, n, voice_id, stem)
                    _append_grace_note(m_el, n, voice_id, stem)
            for ci, n in enumerate(ev.notes):
                _append_percussion_note(
                    m_el,
                    n,
                    ticks=ev.ticks,
                    ntype=ev.ntype,
                    dots=ev.dots,
                    tmod=ev.tmod,
                    voice_id=voice_id,
                    stem=stem,
                    is_chord=ci > 0,
                    beams=ev.beams if ci == 0 else {},
                    tuplet_mark=ev.tuplet_mark if ci == 0 else None,
                )

    for _tk, dk, dv in pending_dirs:
        _append_direction_event(m_el, dk, dv)


def _append_rest(
    m_el: ET.Element,
    ticks: int,
    ntype: str,
    dots: int,
    tmod: tuple[int, int] | None,
    voice_id: str,
    dual_voice: bool = False,
) -> None:
    note_el = ET.SubElement(m_el, "note")
    rest_el = ET.SubElement(note_el, "rest")
    if dual_voice:
        if voice_id == "1":
            ET.SubElement(rest_el, "display-step").text = "E"
            ET.SubElement(rest_el, "display-octave").text = "5"
        else:
            ET.SubElement(rest_el, "display-step").text = "D"
            ET.SubElement(rest_el, "display-octave").text = "4"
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
    beams: dict[int, str],
    tuplet_mark: str | None = None,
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

    for lvl in sorted(beams.keys()):
        b_el = ET.SubElement(n_el, "beam", number=str(lvl))
        b_el.text = beams[lvl]

    roll = int(note.get("roll") or 0)
    has_accent = bool(note.get("accent"))
    if has_accent or roll > 0 or tuplet_mark:
        notations = ET.SubElement(n_el, "notations")
        if tuplet_mark:
            ET.SubElement(notations, "tuplet", type=tuplet_mark)
        if has_accent:
            art = ET.SubElement(notations, "articulations")
            ET.SubElement(art, "accent")
        if roll > 0:
            orn = ET.SubElement(notations, "ornaments")
            ET.SubElement(orn, "tremolo", type="single").text = str(min(3, roll))


def generate_midi_bytes(sync_map: dict, title: str = "DrumSync Score") -> bytes:
    """Export General MIDI Channel 10 percussion track (.mid) from sync_map."""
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
    events: list[tuple[int, int, int, bool]] = []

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
                reps = min(8, 2**roll)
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
