from __future__ import annotations

from collections import Counter
from typing import TYPE_CHECKING

import numpy as np

from .base import SUBDIVISION_DENOM

if TYPE_CHECKING:
    from .drum_stem_sep import DrumSubStems

HH_CLASSES = {"hihat", "hihat_open"}
RIDE_CLASSES = {"ride", "ride_bell"}
CRASH_CLASSES = {"cymbal", "crash2", "china", "splash"}
TOM_CLASSES = {"tom", "tom2", "floor_tom"}
SNARE_CLASSES = {"snare", "snare_rim"}
FOOT_CLASSES = {"kick", "hihat_pedal"}

TOM_RANK = {"tom": 0, "tom2": 1, "floor_tom": 2}
RANK_TO_TOM = {0: "tom", 1: "tom2", 2: "floor_tom"}

HAND_PRIORITY = {
    "cymbal": 100,
    "crash2": 98,
    "china": 96,
    "splash": 94,
    "snare": 90,
    "snare_rim": 88,
    "tom": 82,
    "tom2": 80,
    "floor_tom": 78,
    "ride": 70,
    "ride_bell": 68,
    "hihat_open": 64,
    "hihat": 60,
}


def _slot_time_ms(measure: dict, beat: int, sub: int, sub_type: str = "straight") -> float:
    bpb = max(1, int(measure.get("beats_per_bar") or 4))
    span = max(100.0, float(measure["end_ms"]) - float(measure["start_ms"]))
    denom = float(SUBDIVISION_DENOM.get(sub_type, 4))
    return float(measure["start_ms"]) + ((beat - 1 + sub / denom) / float(bpb)) * span


def _note_sort_key(n: dict) -> tuple:
    qp = n["quantized_position"]
    denom = float(SUBDIVISION_DENOM.get(qp.get("subdivision_type", "straight"), 4))
    return (int(qp["beat"]), float(qp["subdivision"]) / denom, str(n["drum_class"]))


def _max_adtof(adtof_pred: np.ndarray | None, ch: int, t_ms: float, fps: int = 100, tol_frames: int = 4) -> float:
    if adtof_pred is None or adtof_pred.ndim != 2 or adtof_pred.shape[0] == 0 or ch >= adtof_pred.shape[1]:
        return 0.0
    fr = int(round((t_ms / 1000.0) * fps))
    lo = max(0, fr - tol_frames)
    hi = min(adtof_pred.shape[0], fr + tol_frames + 1)
    return float(np.max(adtof_pred[lo:hi, ch])) if hi > lo else 0.0


def _split_active_sections(measures: list[dict]) -> list[tuple[int, int]]:
    """Split measure indices into active sections on >= 2 consecutive rest bars or meter change."""
    sections: list[tuple[int, int]] = []
    n = len(measures)
    i = 0
    while i < n:
        if not (measures[i].get("notes") or []):
            i += 1
            continue
        start = i
        cur_bpb = int(measures[i].get("beats_per_bar") or 4)
        empty_run = 0
        j = i
        while j < n:
            m_bpb = int(measures[j].get("beats_per_bar") or 4)
            has_notes = bool(measures[j].get("notes") or [])
            if m_bpb != cur_bpb:
                break
            if not has_notes:
                empty_run += 1
                if empty_run >= 2:
                    j -= empty_run - 1
                    break
            else:
                empty_run = 0
            j += 1
        end = max(start, j - 1)
        while end > start and not (measures[end].get("notes") or []):
            end -= 1
        sections.append((start, end))
        i = end + 1
    return sections


def _classify_bar_ostinatos(measures: list[dict], sections: list[tuple[int, int]]) -> list[str]:
    """Stage 1: Determine per-bar right-hand ostinato using section-level neighborhood smoothing."""
    n = len(measures)
    raw_labels: list[str] = ["rest"] * n

    for i, m in enumerate(measures):
        notes = m.get("notes") or []
        if not notes:
            raw_labels[i] = "rest"
            continue
        bpb = max(1, int(m.get("beats_per_bar") or 4))

        hh_8th: set[tuple[int, int]] = set()
        hh_16th: set[tuple[int, int]] = set()
        hh_q: set[int] = set()
        hh_off8: int = 0
        ride_8th: set[tuple[int, int]] = set()

        for nt in notes:
            cls = nt["drum_class"]
            qp = nt["quantized_position"]
            beat = int(qp["beat"])
            sub = int(qp["subdivision"])
            st = qp.get("subdivision_type", "straight")
            if st != "straight":
                continue
            if cls in HH_CLASSES:
                if sub in (0, 2):
                    hh_8th.add((beat, sub))
                    if sub == 0:
                        hh_q.add(beat)
                    else:
                        hh_off8 += 1
                elif sub in (1, 3):
                    hh_16th.add((beat, sub))
            elif cls in RIDE_CLASSES:
                if sub in (0, 2):
                    ride_8th.add((beat, sub))

        if len(ride_8th) >= max(3, bpb - 1) and len(ride_8th) > len(hh_8th):
            raw_labels[i] = "8th_ride"
        elif len(hh_16th) >= 4 and len(hh_8th) >= max(4, bpb):
            raw_labels[i] = "16th_hihat"
        elif len(hh_8th) >= max(3, bpb - 1) and (len(hh_8th) > len(hh_q) or hh_off8 > 0):
            raw_labels[i] = "8th_hihat"
        elif len(hh_q) >= max(3, bpb - 1) and len(hh_8th) == len(hh_q):
            raw_labels[i] = "quarter_hihat"
        else:
            raw_labels[i] = "sparse"

    # Section-level neighborhood & section-wide groove inheritance
    labels = list(raw_labels)
    for sec_s, sec_e in sections:
        sec_bars = [k for k in range(sec_s, sec_e + 1) if raw_labels[k] != "rest"]
        sec_groove_counts = Counter(
            raw_labels[k] for k in sec_bars if raw_labels[k] in ("8th_hihat", "16th_hihat", "8th_ride")
        )
        sec_dom_lbl, sec_dom_cnt = sec_groove_counts.most_common(1)[0] if sec_groove_counts else ("", 0)
        sec_has_strong_8th = (
            bool(sec_bars)
            and sec_dom_lbl in ("8th_hihat", "16th_hihat", "8th_ride")
            and (sec_dom_cnt >= 2 and (sec_dom_cnt / float(len(sec_bars))) >= 0.40)
        )

        for i in range(sec_s, sec_e + 1):
            if raw_labels[i] != "sparse":
                continue
            notes = measures[i].get("notes") or []
            has_backbone = any(n["drum_class"] in (FOOT_CLASSES | SNARE_CLASSES) for n in notes)
            has_cymbal_ref = any(n["drum_class"] in (HH_CLASSES | RIDE_CLASSES | CRASH_CLASSES) for n in notes)
            snare_or_kick_cnt = sum(
                1 for n in notes if n["drum_class"] in (FOOT_CLASSES | SNARE_CLASSES) and not n.get("ghost")
            )
            if not has_backbone:
                continue

            neigh_votes: Counter[str] = Counter()
            for k in range(max(sec_s, i - 2), min(sec_e, i + 2) + 1):
                if k == i:
                    continue
                if raw_labels[k] in ("8th_hihat", "16th_hihat", "8th_ride", "quarter_hihat"):
                    neigh_votes[raw_labels[k]] += 1

            if neigh_votes:
                best_lbl, count = neigh_votes.most_common(1)[0]
                if count >= 2 and best_lbl in ("8th_hihat", "16th_hihat", "8th_ride") and (has_cymbal_ref or snare_or_kick_cnt >= 2):
                    labels[i] = best_lbl
                    continue

            # In an established 8th-note section, inherit even heavily masked bars that keep a groove backbeat
            if sec_has_strong_8th and snare_or_kick_cnt >= 2 and (
                has_cymbal_ref or (i > sec_s and raw_labels[i - 1] == sec_dom_lbl)
            ):
                labels[i] = sec_dom_lbl
    return labels


def _detect_and_refine_fills(
    measures: list[dict],
    sections: list[tuple[int, int]],
    adtof_pred: np.ndarray | None,
    sub_stems: DrumSubStems | None,
    fps: int = 100,
) -> list[set[int]]:
    """Stage 2: Detect drum fill zones, clear stray hi-hats inside fills, smooth tom contour,
    and reinforce Beat-1 Crash right after a fill."""
    n = len(measures)
    fill_beats: list[set[int]] = [set() for _ in range(n)]

    sec_pos_map: dict[int, int] = {}
    for sec_s, sec_e in sections:
        for idx in range(sec_s, sec_e + 1):
            sec_pos_map[idx] = idx - sec_s

    for i, m in enumerate(measures):
        notes = m.get("notes") or []
        if not notes:
            continue
        bpb = max(1, int(m.get("beats_per_bar") or 4))
        sec_pos = sec_pos_map.get(i, 0)

        next_has_crash_b1 = False
        if i + 1 < n:
            next_has_crash_b1 = any(
                nt["drum_class"] in CRASH_CLASSES
                and int(nt["quantized_position"]["beat"]) == 1
                and int(nt["quantized_position"]["subdivision"]) == 0
                for nt in (measures[i + 1].get("notes") or [])
            )
        phrase_end_bonus = ((sec_pos + 1) % 4 == 0) or next_has_crash_b1

        # Evaluate candidate fill windows from widest to narrowest
        candidates = [
            (1, bpb),
            (max(1, bpb - 1), bpb),
            (bpb, bpb),
        ]
        chosen_window: tuple[int, int] | None = None
        for w_start, w_end in candidates:
            win_notes = [
                nt for nt in notes if w_start <= int(nt["quantized_position"]["beat"]) <= w_end
            ]
            n_toms = sum(1 for nt in win_notes if nt["drum_class"] in TOM_CLASSES)
            n_snare_tom = sum(
                1 for nt in win_notes if nt["drum_class"] in (SNARE_CLASSES | TOM_CLASSES) and not nt.get("ghost")
            )
            n_fast_st = sum(
                1
                for nt in win_notes
                if nt["drum_class"] in (SNARE_CLASSES | TOM_CLASSES)
                and not nt.get("ghost")
                and (
                    nt["quantized_position"].get("subdivision_type", "straight") != "straight"
                    or int(nt["quantized_position"]["subdivision"]) in (1, 3)
                )
            )
            tom_stem_active = False
            if sub_stems is not None:
                t0 = _slot_time_ms(m, w_start, 0) / 1000.0
                t1 = _slot_time_ms(m, w_end + 1, 0) / 1000.0
                tom_stem_active = sub_stems.window_rms("toms", t0, t1) > 0.035

            w_len = w_end - w_start + 1
            is_fill = False
            if w_len == bpb:
                # Full-bar fill needs strong density across the whole bar
                is_fill = (n_toms >= 4) or (n_toms >= 2 and n_fast_st >= 4) or (n_fast_st >= 6)
            else:
                is_fill = (
                    (n_toms >= 2)
                    or (n_toms >= 1 and (n_snare_tom >= 3 or n_fast_st >= 2 or phrase_end_bonus))
                    or (n_fast_st >= 3)
                    or (w_len == 2 and n_snare_tom >= 4)
                    or (w_len == 1 and n_snare_tom >= 3)
                    or (phrase_end_bonus and tom_stem_active and n_snare_tom >= 2)
                )
            if is_fill:
                chosen_window = (w_start, w_end)
                break

        if chosen_window is None:
            continue

        w_start, w_end = chosen_window
        fbeats = set(range(w_start, w_end + 1))
        fill_beats[i] = fbeats

        # 1) Remove weak stray closed hi-hats inside beats occupied by tom hits or busy snare/tom fill
        busy_beats: set[int] = set()
        for b in fbeats:
            b_notes = [nt for nt in notes if int(nt["quantized_position"]["beat"]) == b]
            b_toms = sum(1 for nt in b_notes if nt["drum_class"] in TOM_CLASSES)
            b_st = sum(
                1 for nt in b_notes if nt["drum_class"] in (SNARE_CLASSES | TOM_CLASSES) and not nt.get("ghost")
            )
            if b_toms >= 1 or b_st >= 2:
                busy_beats.add(b)

        if busy_beats:
            m["notes"] = [
                nt
                for nt in notes
                if not (
                    nt["drum_class"] == "hihat"
                    and int(nt["quantized_position"]["beat"]) in busy_beats
                    and float(nt.get("velocity", 0.0)) < 0.72
                )
            ]
            notes = m["notes"]

        # 2) Descending Tom Contour Smoothing (fixes isolated tom -> floor_tom -> tom2 glitch)
        tom_hits = sorted(
            [
                nt
                for nt in notes
                if nt["drum_class"] in TOM_CLASSES and int(nt["quantized_position"]["beat"]) in fbeats
            ],
            key=_note_sort_key,
        )
        if len(tom_hits) >= 3:
            ranks = [TOM_RANK[nt["drum_class"]] for nt in tom_hits]
            # Preserve genuine monotonically ascending fills (e.g., floor_tom -> tom2 -> tom)
            is_ascending = all(ranks[k] >= ranks[k + 1] for k in range(len(ranks) - 1))
            if not is_ascending:
                for k in range(1, len(tom_hits) - 1):
                    prev_r, cur_r, next_r = ranks[k - 1], ranks[k], ranks[k + 1]
                    if prev_r == 0 and cur_r == 2 and next_r == 1:
                        ranks[k] = 1
                        ranks[k + 1] = 2
                        tom_hits[k]["drum_class"] = RANK_TO_TOM[1]
                        tom_hits[k + 1]["drum_class"] = RANK_TO_TOM[2]
                    elif prev_r == 1 and cur_r == 0 and next_r == 2:
                        ranks[k] = 1
                        tom_hits[k]["drum_class"] = RANK_TO_TOM[1]

        # 3) Post-Fill Beat-1 Crash reinforcement
        if bpb in fbeats and i + 1 < n:
            nm = measures[i + 1]
            nnotes = nm.get("notes") or []
            has_b1_crash = any(
                nt["drum_class"] in CRASH_CLASSES
                and int(nt["quantized_position"]["beat"]) == 1
                and int(nt["quantized_position"]["subdivision"]) == 0
                for nt in nnotes
            )
            has_b1_anchor = bool(nnotes) and any(
                int(nt["quantized_position"]["beat"]) == 1 and nt["drum_class"] in (FOOT_CLASSES | HH_CLASSES | RIDE_CLASSES)
                for nt in nnotes
            )
            if not has_b1_crash and (has_b1_anchor or bool(nnotes)):
                t_ms = _slot_time_ms(nm, 1, 0)
                crash_rms = sub_stems.attack_rms("crash", t_ms / 1000.0) if sub_stems is not None else 0.0
                cym_act = _max_adtof(adtof_pred, 4, t_ms, fps=fps, tol_frames=4)
                if crash_rms >= 0.022 or cym_act >= 0.14:
                    nm["notes"] = [
                        nt
                        for nt in nnotes
                        if not (
                            nt["drum_class"] == "hihat"
                            and int(nt["quantized_position"]["beat"]) == 1
                            and int(nt["quantized_position"]["subdivision"]) == 0
                        )
                    ]
                    vel = float(np.clip(0.65 + crash_rms * 2.5, 0.75, 0.96))
                    nm["notes"].append(
                        {
                            "drum_class": "cymbal",
                            "original_time_ms": round(t_ms, 1),
                            "velocity": round(vel, 3),
                            "flam": False,
                            "ghost": False,
                            "accent": False,
                            "roll": 0,
                            "drag": False,
                            "quantized_position": {
                                "beat": 1,
                                "subdivision": 0,
                                "subdivision_type": "straight",
                            },
                        }
                    )
                    nm["notes"].sort(key=_note_sort_key)

    return fill_beats


def _has_slot_class(notes: list[dict], beat: int, sub: int, classes: set[str]) -> bool:
    return any(
        int(nt["quantized_position"]["beat"]) == beat
        and int(nt["quantized_position"]["subdivision"]) == sub
        and nt["quantized_position"].get("subdivision_type", "straight") == "straight"
        and nt["drum_class"] in classes
        for nt in notes
    )


def _complete_ostinato_slots(
    measures: list[dict],
    ostinato_labels: list[str],
    fill_beats: list[set[int]],
    adtof_pred: np.ndarray | None,
    sub_stems: DrumSubStems | None,
    fps: int = 100,
    proactive_ostinato: bool = True,
) -> None:
    """Stage 3: Proactive or evidence-guided completion of continuous 8th-note Hi-Hat/Ride grooves.

    Every note synthesized by this stage is tagged with `auto_filled: True` so the right-side editor
    can visually distinguish AI-filled hits with a soft dashed outline for one-click user confirmation.
    """
    for i, m in enumerate(measures):
        lbl = ostinato_labels[i]
        if lbl not in ("8th_hihat", "16th_hihat", "8th_ride"):
            continue

        notes = m.get("notes") or []
        bpb = max(1, int(m.get("beats_per_bar") or 4))
        target_cls = "ride" if lbl == "8th_ride" else "hihat"
        target_stem = "ride" if lbl == "8th_ride" else "hh"
        target_classes = RIDE_CLASSES if lbl == "8th_ride" else HH_CLASSES
        adtof_ch = 4 if lbl == "8th_ride" else 3

        existing_slots = {
            (int(nt["quantized_position"]["beat"]), int(nt["quantized_position"]["subdivision"]))
            for nt in notes
            if nt["drum_class"] in target_classes
            and nt["quantized_position"].get("subdivision_type", "straight") == "straight"
            and int(nt["quantized_position"]["subdivision"]) in (0, 2)
        }

        # Check half-bar silence so true stop-time rests are never filled with fake hi-hats
        half_split = max(1, bpb // 2)
        silent_halves: set[int] = set()
        for h_idx, (hb0, hb1) in enumerate(((1, half_split), (half_split + 1, bpb))):
            if hb0 > hb1:
                continue
            has_any_hit = any(hb0 <= int(nt["quantized_position"]["beat"]) <= hb1 for nt in notes)
            stem_quiet = True
            if sub_stems is not None:
                t0 = _slot_time_ms(m, hb0, 0) / 1000.0
                t1 = _slot_time_ms(m, hb1 + 1, 0) / 1000.0
                stem_quiet = sub_stems.window_rms(target_stem, t0, t1) < 0.008
            if not has_any_hit and stem_quiet:
                silent_halves.add(h_idx)

        all_slots = [(b, s) for b in range(1, bpb + 1) for s in (0, 2)]
        prev_bar_last_ok = False
        if i > 0:
            pm = measures[i - 1]
            pbpb = max(1, int(pm.get("beats_per_bar") or 4))
            pnotes = pm.get("notes") or []
            prev_bar_last_ok = _has_slot_class(pnotes, pbpb, 2, target_classes)

        next_bar_first_ok = False
        if i + 1 < len(measures):
            nnotes = measures[i + 1].get("notes") or []
            next_bar_first_ok = _has_slot_class(nnotes, 1, 0, target_classes | CRASH_CLASSES)

        added_any = False
        occupied_right = set(existing_slots)

        for pos, (beat, sub) in enumerate(all_slots):
            if (beat, sub) in occupied_right:
                continue
            if beat in fill_beats[i]:
                continue
            h_idx = 0 if beat <= half_split else 1
            if h_idx in silent_halves:
                continue
            # Hard exclusion: slot already has Crash, Ride, Hi-Hat (incl. Open), or Tom
            if _has_slot_class(notes, beat, sub, HH_CLASSES | RIDE_CLASSES | CRASH_CLASSES | TOM_CLASSES):
                continue

            # Let previous open hi-hat ring when current slot is empty space with low hh onset
            if pos > 0:
                pb, ps = all_slots[pos - 1]
                prev_was_open = _has_slot_class(notes, pb, ps, {"hihat_open"})
            elif i > 0:
                pm = measures[i - 1]
                pbpb = max(1, int(pm.get("beats_per_bar") or 4))
                prev_was_open = _has_slot_class(pm.get("notes") or [], pbpb, 2, {"hihat_open"})
            else:
                prev_was_open = False

            t_ms = _slot_time_ms(m, beat, sub)
            stem_e = sub_stems.attack_rms(target_stem, t_ms / 1000.0) if sub_stems is not None else 0.0
            stem_ons = sub_stems.local_onset(target_stem, t_ms / 1000.0) if sub_stems is not None else 0.0
            adtof_act = _max_adtof(adtof_pred, adtof_ch, t_ms, fps=fps, tol_frames=4)
            has_snare_here = _has_slot_class(notes, beat, sub, SNARE_CLASSES)
            has_kick_here = _has_slot_class(notes, beat, sub, FOOT_CLASSES)

            if prev_was_open and not has_snare_here and not has_kick_here and stem_ons < 0.10:
                continue

            if proactive_ostinato:
                should_fill = True
            else:
                if pos > 0:
                    lb, ls = all_slots[pos - 1]
                    prev_ok = (lb, ls) in occupied_right or _has_slot_class(notes, lb, ls, CRASH_CLASSES | target_classes)
                else:
                    prev_ok = prev_bar_last_ok

                if pos + 1 < len(all_slots):
                    rb, rs = all_slots[pos + 1]
                    next_ok = (rb, rs) in occupied_right or _has_slot_class(notes, rb, rs, CRASH_CLASSES | target_classes)
                else:
                    next_ok = next_bar_first_ok

                score = 0.0
                if stem_e >= 0.014:
                    score += 0.45
                elif stem_e >= 0.006:
                    score += 0.25

                if stem_ons >= 0.12:
                    score += 0.30
                elif stem_ons >= 0.05:
                    score += 0.15

                if adtof_act >= 0.08:
                    score += 0.45
                elif adtof_act >= 0.035:
                    score += 0.28
                elif adtof_act >= 0.015:
                    score += 0.14

                if has_snare_here:
                    score += 0.35
                if has_kick_here:
                    score += 0.15

                if prev_ok and next_ok:
                    score += 0.30
                elif prev_ok or next_ok:
                    score += 0.15

                if len(existing_slots) >= bpb:
                    score += 0.12

                has_anchor = (
                    stem_e >= 0.006
                    or stem_ons >= 0.05
                    or adtof_act >= 0.015
                    or has_snare_here
                    or (prev_ok and next_ok and len(existing_slots) >= 4)
                )
                should_fill = score >= 0.55 and has_anchor

            if should_fill:
                notes.append(
                    {
                        "drum_class": target_cls,
                        "original_time_ms": round(t_ms, 1),
                        "velocity": 0.66 if sub == 0 else 0.56,
                        "flam": False,
                        "ghost": False,
                        "accent": False,
                        "roll": 0,
                        "drag": False,
                        "auto_filled": True,
                        "quantized_position": {
                            "beat": beat,
                            "subdivision": sub,
                            "subdivision_type": "straight",
                        },
                    }
                )
                occupied_right.add((beat, sub))
                added_any = True

        if added_any:
            notes.sort(key=_note_sort_key)


def _enforce_physical_constraints(
    measures: list[dict],
    ostinato_labels: list[str],
    sub_stems: DrumSubStems | None = None,
) -> None:
    """Stage 4: Enforce two-hand playability and suppress false open hi-hat triggers from Crash wash."""
    last_crash_ms = -1e9

    for i, m in enumerate(measures):
        notes = sorted(m.get("notes") or [], key=_note_sort_key)
        if not notes:
            continue
        lbl = ostinato_labels[i] if i < len(ostinato_labels) else "sparse"

        # First pass: Crash-wash guard on open hi-hat within 300ms after a Crash hit
        for nt in notes:
            t_ms = float(nt.get("original_time_ms") or _slot_time_ms(
                m,
                int(nt["quantized_position"]["beat"]),
                int(nt["quantized_position"]["subdivision"]),
                nt["quantized_position"].get("subdivision_type", "straight"),
            ))
            cls = nt["drum_class"]
            if cls in CRASH_CLASSES:
                last_crash_ms = t_ms
            elif cls == "hihat_open" and 0.0 < (t_ms - last_crash_ms) <= 300.0:
                keep_open = False
                if sub_stems is not None:
                    hh_atk = sub_stems.attack_rms("hh", t_ms / 1000.0)
                    hh_tail = sub_stems.tail_rms("hh", t_ms / 1000.0)
                    keep_open = hh_atk > 0.025 and (hh_tail / (hh_atk + 1e-9)) > 0.48
                if not keep_open:
                    nt["drum_class"] = "hihat"

        # Second pass: Group by exact quantized time slot and enforce max 2 hand voices
        grouped: dict[tuple[int, int, str], list[dict]] = {}
        for nt in notes:
            qp = nt["quantized_position"]
            key = (int(qp["beat"]), int(qp["subdivision"]), qp.get("subdivision_type", "straight"))
            grouped.setdefault(key, []).append(nt)

        final_notes: list[dict] = []
        for _slot, group in grouped.items():
            feet = [nt for nt in group if nt["drum_class"] in FOOT_CLASSES]
            hands = [nt for nt in group if nt["drum_class"] not in FOOT_CLASSES]

            has_crash = any(nt["drum_class"] in CRASH_CLASSES for nt in hands)
            has_ride = any(nt["drum_class"] in RIDE_CLASSES for nt in hands)
            has_hh = any(nt["drum_class"] in HH_CLASSES for nt in hands)
            tom_count = sum(1 for nt in hands if nt["drum_class"] in TOM_CLASSES)

            # Drop redundant closed hi-hat struck simultaneously with a Crash
            if has_crash and has_hh:
                hands = [nt for nt in hands if nt["drum_class"] != "hihat"]
                has_hh = any(nt["drum_class"] in HH_CLASSES for nt in hands)

            # Drop hi-hat when both hands are playing two or more toms
            if has_hh and tom_count >= 2:
                hands = [nt for nt in hands if nt["drum_class"] not in HH_CLASSES]
                has_hh = False

            # Resolve impossible Ride + Hi-Hat collision using section ostinato / velocity
            if has_ride and has_hh:
                rides = [nt for nt in hands if nt["drum_class"] in RIDE_CLASSES]
                hhs = [nt for nt in hands if nt["drum_class"] in HH_CLASSES]
                if lbl == "8th_ride":
                    hands = [nt for nt in hands if nt["drum_class"] not in HH_CLASSES]
                elif lbl in ("8th_hihat", "16th_hihat", "quarter_hihat"):
                    hands = [nt for nt in hands if nt["drum_class"] not in RIDE_CLASSES]
                else:
                    max_r = max(float(nt.get("velocity", 0.0)) for nt in rides)
                    max_h = max(float(nt.get("velocity", 0.0)) for nt in hhs)
                    if max_r >= max_h:
                        hands = [nt for nt in hands if nt["drum_class"] not in HH_CLASSES]
                    else:
                        hands = [nt for nt in hands if nt["drum_class"] not in RIDE_CLASSES]

            # Final hard cap: human drummer has at most two hands
            if len(hands) > 2:
                hands.sort(
                    key=lambda nt: (HAND_PRIORITY.get(nt["drum_class"], 50), float(nt.get("velocity", 0.0))),
                    reverse=True,
                )
                hands = hands[:2]

            final_notes.extend(feet)
            final_notes.extend(hands)

        final_notes.sort(key=_note_sort_key)
        m["notes"] = final_notes


def apply_drummer_groove_and_fill_grammar(
    measures: list[dict],
    adtof_pred: np.ndarray | None = None,
    sub_stems: DrumSubStems | None = None,
    fps: int = 100,
    proactive_ostinato: bool = True,
) -> list[dict]:
    """Run all 4 drummer groove & fill grammar stages on quantized measures."""
    if not measures:
        return measures

    sections = _split_active_sections(measures)
    ostinato_labels = _classify_bar_ostinatos(measures, sections)
    fill_beats = _detect_and_refine_fills(measures, sections, adtof_pred, sub_stems, fps=fps)
    _complete_ostinato_slots(
        measures,
        ostinato_labels,
        fill_beats,
        adtof_pred,
        sub_stems,
        fps=fps,
        proactive_ostinato=proactive_ostinato,
    )
    _enforce_physical_constraints(measures, ostinato_labels, sub_stems=sub_stems)
    return measures
