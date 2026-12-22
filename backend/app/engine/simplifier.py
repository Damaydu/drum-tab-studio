from __future__ import annotations

import math
from typing import Any

from .base import base_voice

# Strict Beginner Drumkit Folding:
# Drops pedal hi-hat (so Voice 2 stays strictly pure Kick) and folds advanced cymbals/rimshots into core voices.
BEGINNER_CLASS_MAP: dict[str, str | None] = {
    "kick": "kick",
    "snare": "snare",
    "snare_rim": "snare",
    "hihat": "hihat",
    "hihat_open": "hihat_open",
    "hihat_pedal": None,
    "ride": "ride",
    "ride_bell": "ride",
    "cymbal": "cymbal",
    "crash2": "cymbal",
    "china": "cymbal",
    "splash": "cymbal",
    "tom": "tom",
    "tom2": "tom2",
    "floor_tom": "floor_tom",
}


def _extract_beat_timestamps(sync_map: dict, grid_end_ms: float) -> tuple[list[float], float]:
    """Collect ordered beat timestamps (ms) and median quarter-note beat duration (ms)."""
    bpm = max(40.0, float(sync_map.get("bpm") or 120.0))
    fallback_beat_ms = 60000.0 / bpm

    raw_curve = sync_map.get("bpm_curve") or []
    beats: list[float] = []
    for pt in raw_curve:
        t = pt.get("time_ms")
        if t is None:
            continue
        tf = float(t)
        if not math.isfinite(tf) or tf < 0:
            continue
        if not beats or tf - beats[-1] >= 120.0:
            beats.append(tf)

    if len(beats) < 4:
        # Reconstruct beat timestamps cleanly from measures if bpm_curve is sparse/missing
        beats = []
        default_bpb = max(1, int(sync_map.get("beats_per_bar") or 4))
        for m in sync_map.get("measures") or []:
            m_start = float(m.get("start_ms", 0.0))
            m_end = float(m.get("end_ms", m_start + fallback_beat_ms * default_bpb))
            bpb = max(1, int(m.get("beats_per_bar") or default_bpb))
            span = max(100.0, m_end - m_start)
            step = span / float(bpb)
            for b in range(bpb):
                beats.append(m_start + b * step)

    if len(beats) >= 2:
        diffs = sorted(b - a for a, b in zip(beats, beats[1:]) if 150.0 <= (b - a) <= 2000.0)
        med_beat_ms = diffs[len(diffs) // 2] if diffs else fallback_beat_ms
    else:
        med_beat_ms = fallback_beat_ms

    # Ensure beat grid covers [0..grid_end_ms] smoothly without extending into trailing audio decay
    if not beats:
        beats = [0.0]
    while beats[0] > med_beat_ms * 1.15:
        beats.insert(0, max(0.0, beats[0] - med_beat_ms))
    while beats[-1] + med_beat_ms < grid_end_ms:
        beats.append(beats[-1] + med_beat_ms)

    return beats, med_beat_ms


def _find_measure_index(measures: list[dict], t_ms: float) -> int | None:
    if not measures:
        return None
    for i, m in enumerate(measures):
        if m["start_ms"] - 35.0 <= t_ms < m["end_ms"]:
            return i
    if t_ms < measures[0]["start_ms"]:
        return 0
    if abs(t_ms - measures[-1]["end_ms"]) <= max(120.0, (measures[-1]["end_ms"] - measures[-1]["start_ms"]) * 0.5):
        return len(measures) - 1
    return None


def simplify_sync_map_to_44_eighth(
    sync_map: dict,
    annotations: dict[str, str] | None = None,
    dynamics: list[dict] | None = None,
    line_breaks: list[int] | None = None,
) -> dict[str, Any]:
    """Derive a completely independent beginner 4/4, quarter & eighth-note-only sync_map.

    Guarantees:
    - Every measure has beats_per_bar == 4 and pickup == False (no 2/4, 3/4, 6/8, or pickup bars).
    - Every note has quantized_position.subdivision_type == "straight" and subdivision in (0, 2).
    - Pure quarter-note bars naturally contain only subdivision == 0 hits (rendered as quarter notes).
    - All advanced drum voices are folded to core beginner kit (hihat_pedal dropped).
    - All ornaments (flam, ghost, accent, roll, drag) are stripped.
    """
    orig_measures = sync_map.get("measures") or []
    last_orig_end = max((float(m.get("end_ms", 0.0)) for m in orig_measures), default=0.0)
    duration_ms = int(max(float(sync_map.get("duration_ms") or 0), last_orig_end))
    bpm = round(float(sync_map.get("bpm") or 120.0), 2)

    grid_end_ms = last_orig_end if last_orig_end > 0 else float(duration_ms)
    beat_times, med_beat_ms = _extract_beat_timestamps(sync_map, grid_end_ms)

    # If the song is already uniform non-pickup 4/4, preserve exact measure boundaries.
    all_uniform_44 = bool(orig_measures) and all(
        int(m.get("beats_per_bar") or 0) == 4 and not m.get("pickup")
        for m in orig_measures
    )

    new_measures: list[dict] = []
    if all_uniform_44:
        for i, om in enumerate(orig_measures, start=1):
            start_ms = round(float(om.get("start_ms", 0.0)), 1)
            end_ms = round(float(om.get("end_ms", start_ms + 4.0 * med_beat_ms)), 1)
            new_measures.append(
                {
                    "measure_index": int(om.get("measure_index") or i),
                    "start_ms": start_ms,
                    "end_ms": max(start_ms + 100.0, end_ms),
                    "beats_per_bar": 4,
                    "pickup": False,
                    "hidden": bool(om.get("hidden")),
                    "notes": [],
                }
            )
    else:
        # Build strict uniform 4/4 measures (always 4 beats, pickup=False)
        idx = 0
        m_num = 1
        while idx < len(beat_times):
            chunk = beat_times[idx : idx + 4]
            if not chunk:
                break
            start_ms = round(chunk[0], 1)
            if idx + 4 < len(beat_times):
                end_ms = round(beat_times[idx + 4], 1)
            else:
                # Extend final 4/4 bar cleanly to cover grid_end_ms & full 4 beats
                min_end = chunk[0] + 4.0 * med_beat_ms
                end_ms = round(max(grid_end_ms, min_end), 1)
            new_measures.append(
                {
                    "measure_index": m_num,
                    "start_ms": start_ms,
                    "end_ms": max(start_ms + 100.0, end_ms),
                    "beats_per_bar": 4,
                    "pickup": False,
                    "hidden": False,
                    "notes": [],
                }
            )
            idx += 4
            m_num += 1

        if not new_measures:
            new_measures = [
                {
                    "measure_index": 1,
                    "start_ms": 0.0,
                    "end_ms": round(max(grid_end_ms, 4.0 * med_beat_ms), 1),
                    "beats_per_bar": 4,
                    "pickup": False,
                    "hidden": False,
                    "notes": [],
                }
            ]

        # Approximate hidden flags only if an entire new 4/4 bar falls inside hidden original bars
        hidden_spans = [
            (float(m["start_ms"]), float(m["end_ms"]))
            for m in orig_measures
            if m.get("hidden")
        ]
        if hidden_spans:
            for nm in new_measures:
                ns, ne = nm["start_ms"], nm["end_ms"]
                covered = 0.0
                for hs, he in hidden_spans:
                    ov = min(ne, he) - max(ns, hs)
                    if ov > 0:
                        covered += ov
                if covered >= (ne - ns) * 0.95:
                    nm["hidden"] = True

    # Collect & filter notes strictly to core beginner voices and quarter/eighth-note grid
    seen: dict[tuple[int, int, int, str], dict] = {}
    for om in orig_measures:
        om_start = float(om.get("start_ms", 0.0))
        om_end = float(om.get("end_ms", om_start + 4.0 * med_beat_ms))
        om_bpb = max(1, int(om.get("beats_per_bar") or sync_map.get("beats_per_bar") or 4))

        for n in om.get("notes") or []:
            if n.get("ghost"):
                continue

            raw_cls = str(n.get("drum_class") or "snare")
            mapped_cls = BEGINNER_CLASS_MAP.get(raw_cls)
            if mapped_cls is None:
                continue

            qp = n.get("quantized_position") or {}
            orig_sub_type = str(qp.get("subdivision_type") or "straight")
            orig_sub = int(qp.get("subdivision") or 0)
            vel = float(n.get("velocity", 0.72))

            # Skip soft off-16th/32nd/triplet embellishments so grooves stay clean
            if (orig_sub_type != "straight" or orig_sub in (1, 3)) and vel < 0.34:
                continue

            # Determine hit timestamp (fall back to quantized position if original_time_ms missing)
            if n.get("original_time_ms") is not None:
                t_ms = float(n["original_time_ms"])
            else:
                denom_map = {"straight": 4.0, "triplet": 3.0, "sextuplet": 6.0, "thirtysecond": 8.0}
                denom = denom_map.get(orig_sub_type, 4.0)
                beat_f = max(1, int(qp.get("beat") or 1)) - 1 + orig_sub / denom
                t_ms = om_start + (beat_f / float(om_bpb)) * max(100.0, om_end - om_start)

            m_idx = _find_measure_index(new_measures, t_ms)
            if m_idx is None:
                continue
            tm = new_measures[m_idx]
            span = max(100.0, tm["end_ms"] - tm["start_ms"])
            beat_pos = max(0.0, min(3.999, ((t_ms - tm["start_ms"]) / span) * 4.0))

            # Strictly 8 eighth-note slots per 4/4 measure (0..7).
            # Use floor(x + 0.499) so 16th 'e' (0.25) stays on downbeat and 'a' (0.75) snaps to '&' of its own beat.
            slot = int(math.floor(beat_pos * 2.0 + 0.499))
            target_m_idx = m_idx
            if slot >= 8:
                if m_idx + 1 < len(new_measures):
                    target_m_idx = m_idx + 1
                    beat = 1
                    sub = 0
                else:
                    beat = 4
                    sub = 2
            else:
                beat = (slot // 2) + 1
                sub = 0 if (slot % 2 == 0) else 2

            target_m = new_measures[target_m_idx]
            target_span = max(100.0, target_m["end_ms"] - target_m["start_ms"])
            snapped_ms = round(target_m["start_ms"] + ((beat - 1 + sub / 4.0) / 4.0) * target_span, 1)

            bv = base_voice(mapped_cls)
            key = (target_m_idx, beat, sub, bv)
            cand_note = {
                "drum_class": mapped_cls,
                "original_time_ms": snapped_ms,
                "velocity": round(max(0.45, min(1.0, vel)), 3),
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
            if key not in seen or cand_note["velocity"] > seen[key]["velocity"]:
                seen[key] = cand_note

    for (m_idx, _beat, _sub, _bv), note_obj in seen.items():
        new_measures[m_idx]["notes"].append(note_obj)

    for nm in new_measures:
        nm["notes"].sort(
            key=lambda x: (
                x["quantized_position"]["beat"],
                x["quantized_position"]["subdivision"],
                x["drum_class"],
            )
        )

    # Remap section annotations by original measure start_ms onto the new 4/4 measure index
    remapped_annotations: dict[str, str] = {}
    orig_by_num = {int(m["measure_index"]): m for m in orig_measures}
    for key_str, text in (annotations or {}).items():
        if not str(text).strip():
            continue
        try:
            om_num = int(key_str)
        except ValueError:
            continue
        om = orig_by_num.get(om_num)
        if not om:
            continue
        nm_idx = _find_measure_index(new_measures, float(om.get("start_ms", 0.0)))
        if nm_idx is not None:
            new_m_num = str(new_measures[nm_idx]["measure_index"])
            remapped_annotations[new_m_num] = str(text).strip()

    new_bpm_curve = []
    for nm in new_measures:
        span = max(100.0, nm["end_ms"] - nm["start_ms"])
        beat_dur_ms = span / 4.0
        local_bpm = round(60000.0 / max(200.0, beat_dur_ms), 2)
        for b in range(4):
            new_bpm_curve.append({"time_ms": round(nm["start_ms"] + b * beat_dur_ms, 1), "bpm": local_bpm})

    return {
        "version": 2,
        "variant": "simple",
        "transcriber_version": sync_map.get("transcriber_version", "v2.1-ballad-musescore"),
        "engine": f"{sync_map.get('engine', 'neural')}+simple44-8th",
        "separator_engine": sync_map.get("separator_engine", ""),
        "title": sync_map.get("title", ""),
        "bpm": bpm,
        "beats_per_bar": 4,
        "duration_ms": duration_ms,
        "swing": "off",
        "bpm_curve": new_bpm_curve,
        "measures": new_measures,
        "annotations": remapped_annotations,
        "dynamics": [],
        "line_breaks": [],
    }
