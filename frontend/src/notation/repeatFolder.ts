import type { ExportFoldOptions } from '../types';

/**
 * Client-side MusicXML repeat / 1st-2nd ending (volta) / 1-bar simile (%) folder.
 * Mirrors DrumSync's export folding optimizer so exported PDF & MusicXML charts are compact and gig-ready.
 */

interface MeasureSummary {
  el: Element;
  key: string;
  meter: string;
  annotated: boolean;
  sounding: boolean;
}

function measureSignature(el: Element): { key: string; sounding: boolean; annotated: boolean; meter: string } {
  const notes = Array.from(el.querySelectorAll('note'));
  const parts: string[] = [];
  let sounding = false;
  for (const n of notes) {
    if (n.querySelector('rest')) {
      parts.push(`R:${n.querySelector('duration')?.textContent ?? ''}:${n.querySelector('voice')?.textContent ?? ''}`);
    } else {
      sounding = true;
      const step = n.querySelector('unpitched > display-step')?.textContent ?? '';
      const oct = n.querySelector('unpitched > display-octave')?.textContent ?? '';
      const dur = n.querySelector('duration')?.textContent ?? '';
      const head = n.querySelector('notehead')?.textContent ?? '';
      const paren = n.querySelector('notehead')?.getAttribute('parentheses') ?? '';
      const chord = n.querySelector('chord') ? 'C' : '';
      const grace = n.querySelector('grace') ? 'G' : '';
      parts.push(`${chord}${grace}${step}${oct}:${dur}:${head}:${paren}`);
    }
  }
  const annotated = Boolean(el.querySelector('direction rehearsal, direction words'));
  const beats = el.querySelector('attributes time beats')?.textContent ?? '';
  const btype = el.querySelector('attributes time beat-type')?.textContent ?? '';
  return {
    key: parts.join('|'),
    sounding,
    annotated,
    meter: beats && btype ? `${beats}/${btype}` : '',
  };
}

export function foldMusicXml(
  xmlText: string,
  opts: ExportFoldOptions,
): { xml: string; before: number; after: number } {
  if (!opts.repeats && !opts.simile) {
    return { xml: xmlText, before: 0, after: 0 };
  }

  const parser = new DOMParser();
  const doc = parser.parseFromString(xmlText, 'application/xml');
  const part = doc.querySelector('part');
  if (!part) return { xml: xmlText, before: 0, after: 0 };

  const rawMeasures = Array.from(part.querySelectorAll(':scope > measure'));
  const before = rawMeasures.length;
  if (before < 2) return { xml: xmlText, before, after: before };

  let currentMeter = '4/4';
  const list: MeasureSummary[] = rawMeasures.map((el) => {
    const sig = measureSignature(el);
    if (sig.meter) currentMeter = sig.meter;
    return { el, key: sig.key, meter: currentMeter, annotated: sig.annotated, sounding: sig.sounding };
  });

  const sameSpan = (a: number, b: number, len: number) => {
    for (let i = 0; i < len; i++) {
      if (!list[a + i] || !list[b + i] || list[a + i].key !== list[b + i].key) return false;
      if (list[a + i].meter !== list[b + i].meter) return false;
    }
    return true;
  };
  const anyAnnotated = (start: number, len: number) => {
    for (let i = 0; i < len; i++) if (list[start + i]?.annotated) return true;
    return false;
  };

  const outMeasures: Element[] = [];
  let i = 0;

  while (i < list.length) {
    // 1. Try multi-bar repeat section (2..8 bars)
    let matchedRepeat = false;
    if (opts.repeats) {
      let best: { len: number; copies: number; ending: number; saving: number } | null = null;
      for (let len = 2; len <= 8 && i + 2 * len <= list.length; len++) {
        if (anyAnnotated(i + 1, len - 1)) continue;
        // Exact consecutive copies
        let copies = 1;
        while (i + (copies + 1) * len <= list.length && sameSpan(i, i + copies * len, len) && !anyAnnotated(i + copies * len, len)) {
          copies++;
        }
        if (copies >= 2) {
          const saving = (copies - 1) * len;
          if (!best || saving > best.saving) best = { len, copies, ending: 0, saving };
        }
        // 1st / 2nd endings (volta): prefix matches, last 1 bar differs
        if (opts.endings && len >= 2 && i + 2 * len <= list.length) {
          const prefixLen = len - 1;
          if (
            sameSpan(i, i + len, prefixLen) &&
            !sameSpan(i + prefixLen, i + len + prefixLen, 1) &&
            !anyAnnotated(i + len, prefixLen)
          ) {
            const saving = prefixLen;
            if (saving >= 2 && (!best || saving > best.saving)) {
              best = { len, copies: 2, ending: 1, saving };
            }
          }
        }
      }

      if (best) {
        matchedRepeat = true;
        if (best.ending === 0) {
          for (let k = 0; k < best.len; k++) {
            const clone = list[i + k].el.cloneNode(true) as Element;
            if (k === 0) addBarline(doc, clone, 'left', 'heavy-light', 'forward');
            if (k === best.len - 1) {
              addBarline(doc, clone, 'right', 'light-heavy', 'backward', best.copies > 2 ? String(best.copies) : undefined);
            }
            outMeasures.push(clone);
          }
          i += best.len * best.copies;
        } else {
          // 1st / 2nd ending volta
          const prefixLen = best.len - 1;
          for (let k = 0; k < prefixLen; k++) {
            const clone = list[i + k].el.cloneNode(true) as Element;
            if (k === 0) addBarline(doc, clone, 'left', 'heavy-light', 'forward');
            outMeasures.push(clone);
          }
          const end1 = list[i + prefixLen].el.cloneNode(true) as Element;
          addEnding(doc, end1, 'left', '1', 'start');
          addBarline(doc, end1, 'right', 'light-heavy', 'backward', undefined, '1', 'stop');
          outMeasures.push(end1);

          const end2 = list[i + best.len + prefixLen].el.cloneNode(true) as Element;
          addEnding(doc, end2, 'left', '2', 'start');
          addEnding(doc, end2, 'right', '2', 'discontinue');
          outMeasures.push(end2);
          i += best.len * 2;
        }
      }
    }

    if (matchedRepeat) continue;

    // 2. Simile 1-bar repeat (%) for consecutive identical single measures
    const currentClone = list[i].el.cloneNode(true) as Element;
    outMeasures.push(currentClone);
    if (opts.simile && list[i].sounding) {
      let j = i + 1;
      while (j < list.length && list[j].key === list[i].key && list[j].meter === list[i].meter && !list[j].annotated) {
        const simClone = list[j].el.cloneNode(true) as Element;
        // Replace notes with single whole-bar measure-repeat simile
        const attrs = simClone.querySelector('attributes') ?? doc.createElement('attributes');
        if (!attrs.parentElement) simClone.insertBefore(attrs, simClone.firstChild);
        const ms = doc.createElement('measure-style');
        const mr = doc.createElement('measure-repeat');
        mr.setAttribute('type', 'start');
        mr.textContent = '1';
        ms.appendChild(mr);
        attrs.appendChild(ms);
        outMeasures.push(simClone);
        j++;
      }
      i = j;
    } else {
      i++;
    }
  }

  // Replace measures in DOM with clean sequential numbering
  for (const m of rawMeasures) part.removeChild(m);
  outMeasures.forEach((m, idx) => {
    m.setAttribute('number', String(idx + 1));
    part.appendChild(m);
  });

  const serializer = new XMLSerializer();
  return {
    xml: serializer.serializeToString(doc),
    before,
    after: outMeasures.length,
  };
}

function addBarline(
  doc: Document,
  measure: Element,
  location: 'left' | 'right',
  style: string,
  direction: 'forward' | 'backward',
  times?: string,
  endingNum?: string,
  endingType?: string,
) {
  const bl = doc.createElement('barline');
  bl.setAttribute('location', location);
  const bs = doc.createElement('bar-style');
  bs.textContent = style;
  bl.appendChild(bs);
  if (endingNum && endingType) {
    const en = doc.createElement('ending');
    en.setAttribute('number', endingNum);
    en.setAttribute('type', endingType);
    bl.appendChild(en);
  }
  const rep = doc.createElement('repeat');
  rep.setAttribute('direction', direction);
  if (times) rep.setAttribute('times', times);
  bl.appendChild(rep);
  if (location === 'left') measure.insertBefore(bl, measure.firstChild);
  else measure.appendChild(bl);
}

function addEnding(doc: Document, measure: Element, location: 'left' | 'right', num: string, type: string) {
  const bl = doc.createElement('barline');
  bl.setAttribute('location', location);
  const en = doc.createElement('ending');
  en.setAttribute('number', num);
  en.setAttribute('type', type);
  bl.appendChild(en);
  if (location === 'left') measure.insertBefore(bl, measure.firstChild);
  else measure.appendChild(bl);
}
