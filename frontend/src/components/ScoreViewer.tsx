import { useEffect, useMemo, useRef, useState } from 'react';
import { OpenSheetMusicDisplay } from 'opensheetmusicdisplay';
import type { LoopRange, SyncMap } from '../types';

interface CursorStep {
  timeMs: number;
  x: number;
  width: number;
}

interface MeasureBox {
  measureIndex: number;
  endMeasureIndex: number;
  startMs: number;
  endMs: number;
  x: number;
  y: number;
  width: number;
  height: number;
  noteStartX: number;
  noteEndX: number;
  isMultiRest: boolean;
  steps: CursorStep[];
}

interface Props {
  musicXml: string;
  syncMap: SyncMap;
  currentTimeS: number;
  playing: boolean;
  syncOffsetMs: number;
  selectedMeasure: number | null;
  selectedRange: [number, number] | null;
  editorOpen: boolean;
  abMode: 'idle' | 'pick_start' | 'pick_end';
  abStartMeasure: number | null;
  loopRange: LoopRange | null;
  zoom: number;
  measuresPerLine: number;
  theme: 'dark' | 'light';
  onSelectMeasure: (measureIndex: number, seek: boolean, shiftKey?: boolean) => void;
  onLongPressMeasure?: (measureIndex: number) => void;
}

function clamp01(v: number): number {
  return Math.max(0, Math.min(1, v));
}

/**
 * Clean light-paper OpenSheetMusicDisplay + VexFlow drum notation viewer:
 * - Accurate multi-measure rest (<multiple-rest>) mapping by MeasureNumber (never skips indices)
 * - MuseScore-style translucent blue tracking box stepping over active notes/beats
 *   and gliding smoothly across multi-measure rests
 * - Click to seek/edit, two-click A-B loop selection, Shift+Click / mobile long-press multi-measure selection
 */
export function ScoreViewer({
  musicXml,
  syncMap,
  currentTimeS,
  playing,
  syncOffsetMs,
  selectedMeasure,
  selectedRange,
  editorOpen,
  abMode,
  abStartMeasure,
  loopRange,
  zoom,
  measuresPerLine,
  theme,
  onSelectMeasure,
  onLongPressMeasure,
}: Props) {
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const lastScrolledYRef = useRef<number>(-1);
  const longPressTimerRef = useRef<number | null>(null);
  const longPressFiredRef = useRef<boolean>(false);
  const [measureBoxes, setMeasureBoxes] = useState<MeasureBox[]>([]);

  const visibleMeasures = useMemo(
    () => syncMap.measures.filter((m) => !m.hidden),
    [syncMap],
  );

  // Apply Bluetooth / audio-visual sync offset
  const visualMs = Math.max(0, currentTimeS * 1000 + syncOffsetMs);
  const activeMeasureObj =
    visibleMeasures.find((m) => visualMs >= m.start_ms && visualMs < m.end_ms) ??
    visibleMeasures[0];
  const activeMeasure = activeMeasureObj?.measure_index ?? 1;

  // Render MusicXML with OpenSheetMusicDisplay and capture exact measure & staff-entry boxes
  useEffect(() => {
    const el = containerRef.current;
    if (!el || !musicXml) return;
    let cancelled = false;

    const extractBoxes = (osmd: OpenSheetMusicDisplay) => {
      if (!el) return;
      const hostRect = el.getBoundingClientRect();
      const boxes: MeasureBox[] = [];

      const visibleIndexByNumber = new Map<number, number>();
      visibleMeasures.forEach((m, idx) => {
        visibleIndexByNumber.set(m.measure_index, idx);
      });

      const gSheet = osmd.GraphicSheet as unknown as {
        MeasureList?: Array<
          Array<{
            MeasureNumber?: number;
            IsExtraGraphicalMeasure?: boolean;
            beginInstructionsWidth?: number;
            endInstructionsWidth?: number;
            multiRestElement?: unknown;
            parentSourceMeasure?: {
              MeasureNumber?: number;
              multipleRestMeasures?: number;
              Duration?: { RealValue?: number };
            };
            staffEntries?: Array<{
              relInMeasureTimestamp?: { RealValue?: number };
              PositionAndShape?: {
                AbsolutePosition?: { x: number; y: number };
              };
            }>;
            PositionAndShape?: {
              AbsolutePosition?: { x: number; y: number };
              Size?: { width: number; height: number };
              BorderTop?: number;
              BorderBottom?: number;
            };
          }>
        >;
      };

      const unitPx = 10 * zoom;
      const seenKeys = new Set<string>();

      if (gSheet?.MeasureList?.length) {
        for (const row of gSheet.MeasureList) {
          const gm = row?.[0];
          const ps = gm?.PositionAndShape;
          if (!gm || gm.IsExtraGraphicalMeasure || !ps?.AbsolutePosition || !ps?.Size || ps.Size.width <= 0.1) {
            continue;
          }

          const mNum = gm.MeasureNumber ?? gm.parentSourceMeasure?.MeasureNumber ?? -1;
          const startIdx = visibleIndexByNumber.get(mNum);
          if (startIdx === undefined) continue;

          const mData = visibleMeasures[startIdx];
          if (!mData) continue;

          const mrCount = Math.max(1, gm.parentSourceMeasure?.multipleRestMeasures || 1);
          const endIdx = Math.min(visibleMeasures.length - 1, startIdx + mrCount - 1);
          const endData = visibleMeasures[endIdx] ?? mData;

          const x = ps.AbsolutePosition.x * unitPx;
          const staffTop = ps.AbsolutePosition.y * unitPx;
          const y = staffTop - 1.5 * unitPx;
          const width = Math.max(26, ps.Size.width * unitPx);
          const height = Math.max(48, 7.2 * unitPx);

          const beginW = (gm.beginInstructionsWidth || 0) * unitPx;
          const endW = (gm.endInstructionsWidth || 0) * unitPx;
          const noteStartX = x + beginW;
          const noteEndX = x + Math.max(beginW + 20, width - endW);

          const dedupeKey = `${Math.round(x)}:${Math.round(y)}:${Math.round(width)}`;
          if (seenKeys.has(dedupeKey)) continue;
          seenKeys.add(dedupeKey);

          const isMultiRest = mrCount > 1 || Boolean(gm.multiRestElement);
          const steps: CursorStep[] = [];

          if (!isMultiRest && gm.staffEntries?.length) {
            const bpb = mData.beats_per_bar || syncMap.beats_per_bar || 4;
            const beatDenom = [6, 7, 12].includes(bpb) ? 8 : 4;
            const measureDurReal = gm.parentSourceMeasure?.Duration?.RealValue || bpb / beatDenom;

            const dedupMap = new Map<number, { rel: number; x: number }>();
            for (const entry of gm.staffEntries) {
              const rel = entry.relInMeasureTimestamp?.RealValue;
              const rawX = entry.PositionAndShape?.AbsolutePosition?.x;
              if (rel === undefined || !Number.isFinite(rel) || rawX === undefined || !Number.isFinite(rawX)) {
                continue;
              }
              const entryX = rawX * unitPx;
              if (entryX < noteStartX - 8) continue;
              const key = Math.round(rel * 96);
              const existing = dedupMap.get(key);
              if (!existing || entryX < existing.x) {
                dedupMap.set(key, { rel, x: entryX });
              }
            }

            const sortedEntries = Array.from(dedupMap.values()).sort((a, b) => a.rel - b.rel);
            const barDurMs = Math.max(50, endData.end_ms - mData.start_ms);

            if (sortedEntries.length <= 1) {
              // Single-measure whole rest: step evenly beat-by-beat across the measure
              const spanStart = noteStartX + 4;
              const spanEnd = Math.max(spanStart + 20, noteEndX - 4);
              const beatW = (spanEnd - spanStart) / Math.max(1, bpb);
              const boxW = Math.max(18, Math.min(30, beatW * 0.78));
              for (let b = 0; b < bpb; b++) {
                steps.push({
                  timeMs: mData.start_ms + (b / Math.max(1, bpb)) * barDurMs,
                  x: spanStart + (b + 0.5) * beatW,
                  width: boxW,
                });
              }
            } else {
              for (let idx = 0; idx < sortedEntries.length; idx++) {
                const cur = sortedEntries[idx];
                const nextX =
                  idx + 1 < sortedEntries.length
                    ? sortedEntries[idx + 1].x
                    : Math.max(cur.x + 24, noteEndX);
                const prevX = idx > 0 ? sortedEntries[idx - 1].x : noteStartX;
                const gap = Math.min(
                  idx + 1 < sortedEntries.length ? nextX - cur.x : Math.max(20, (nextX - cur.x) * 0.9),
                  idx > 0 ? cur.x - prevX : Math.max(20, nextX - cur.x),
                );
                const boxW = Math.max(18, Math.min(30, Number.isFinite(gap) && gap > 0 ? gap * 0.85 : 22));
                steps.push({
                  timeMs: mData.start_ms + clamp01(cur.rel / measureDurReal) * barDurMs,
                  x: cur.x,
                  width: boxW,
                });
              }
            }
          }

          boxes.push({
            measureIndex: mData.measure_index,
            endMeasureIndex: endData.measure_index,
            startMs: mData.start_ms,
            endMs: endData.end_ms,
            x,
            y,
            width,
            height,
            noteStartX,
            noteEndX,
            isMultiRest,
            steps,
          });
        }
      }

      // Fallback Strategy 2: VexFlow SVG stave group rects
      if (boxes.length === 0) {
        const staves = Array.from(el.querySelectorAll('g.vf-stave'));
        staves.forEach((stave, idx) => {
          const mData = visibleMeasures[idx];
          if (!mData) return;
          const r = stave.getBoundingClientRect();
          if (r.width > 5) {
            const x = r.left - hostRect.left;
            const y = r.top - hostRect.top - 16;
            boxes.push({
              measureIndex: mData.measure_index,
              endMeasureIndex: mData.measure_index,
              startMs: mData.start_ms,
              endMs: mData.end_ms,
              x,
              y,
              width: r.width,
              height: Math.max(60, r.height + 32),
              noteStartX: x + 12,
              noteEndX: x + Math.max(32, r.width - 12),
              isMultiRest: false,
              steps: [],
            });
          }
        });
      }

      setMeasureBoxes(boxes);
    };

    const findScrollParent = (node: HTMLElement | null): HTMLElement | null => {
      let cur = node?.parentElement ?? null;
      while (cur) {
        const style = window.getComputedStyle(cur);
        if (/(auto|scroll)/.test(style.overflowY) && cur.scrollHeight > cur.clientHeight + 2) {
          return cur;
        }
        cur = cur.parentElement;
      }
      return null;
    };

    let lastRenderedWidth = Math.round(el.clientWidth);

    const renderScore = async () => {
      try {
        const scrollParent = findScrollParent(wrapRef.current);
        const savedScrollTop = scrollParent ? scrollParent.scrollTop : window.scrollY;
        const prevH = el.offsetHeight;
        if (prevH > 120) {
          el.style.minHeight = `${prevH}px`;
        }

        el.innerHTML = '';
        const osmd = new OpenSheetMusicDisplay(el, {
          autoResize: false,
          backend: 'svg',
          drawingParameters: 'compacttight',
          drawTitle: true,
          drawSubtitle: false,
          drawComposer: false,
          drawPartNames: false,
          drawMeasureNumbers: true,
        });
        osmd.Zoom = zoom;
        osmd.EngravingRules.RenderXMeasuresPerLineAkaSystem = measuresPerLine;
        osmd.EngravingRules.NewSystemAtXMLNewSystemAttribute = true;
        osmd.EngravingRules.RenderMeasureNumbersOnlyAtSystemStart = true;
        osmd.EngravingRules.AutoGenerateMultipleRestMeasuresFromRestMeasures = false;
        osmd.EngravingRules.SheetTitleHeight = Math.min(3.2, Math.max(1.75, el.clientWidth / 300));
        osmd.EngravingRules.DefaultColorMusic = '#14171c';
        osmd.EngravingRules.DefaultColorLabel = '#14171c';

        await osmd.load(musicXml);
        if (cancelled) return;
        osmd.render();
        lastRenderedWidth = Math.round(el.clientWidth);
        extractBoxes(osmd);

        window.requestAnimationFrame(() => {
          if (cancelled) return;
          el.style.minHeight = '';
          if (scrollParent) {
            scrollParent.scrollTop = savedScrollTop;
          } else if (Math.abs(window.scrollY - savedScrollTop) > 4) {
            window.scrollTo({ top: savedScrollTop, behavior: 'auto' });
          }
        });
      } catch (err) {
        el.style.minHeight = '';
        console.error('OSMD render error:', err);
      }
    };

    void renderScore();

    let resizeTimer = 0;
    const scheduleRerender = () => {
      window.clearTimeout(resizeTimer);
      resizeTimer = window.setTimeout(() => {
        if (cancelled) return;
        const nextW = Math.round(el.clientWidth);
        if (nextW > 100 && Math.abs(nextW - lastRenderedWidth) >= 8) {
          void renderScore();
        }
      }, 140);
    };

    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(() => scheduleRerender());
      ro.observe(el);
    }
    window.addEventListener('resize', scheduleRerender);
    return () => {
      cancelled = true;
      window.clearTimeout(resizeTimer);
      ro?.disconnect();
      window.removeEventListener('resize', scheduleRerender);
    };
  }, [musicXml, zoom, measuresPerLine, visibleMeasures, syncMap.beats_per_bar]);

  const activeBox = useMemo(() => {
    if (!measureBoxes.length) return null;
    const found = measureBoxes.find((b) => visualMs >= b.startMs && visualMs < b.endMs);
    if (found) return found;
    if (visualMs < measureBoxes[0].startMs) return measureBoxes[0];
    return measureBoxes[measureBoxes.length - 1];
  }, [measureBoxes, visualMs]);

  const cursorRect = useMemo(() => {
    if (!activeBox) return null;
    if (activeBox.isMultiRest) {
      const boxW = 24;
      const startL = activeBox.noteStartX + 6;
      const endL = Math.max(startL, activeBox.noteEndX - boxW - 6);
      const progress = clamp01((visualMs - activeBox.startMs) / Math.max(50, activeBox.endMs - activeBox.startMs));
      return {
        left: startL + (endL - startL) * progress,
        top: activeBox.y,
        width: boxW,
        height: activeBox.height,
        isGliding: true,
      };
    }

    if (activeBox.steps.length > 0) {
      let chosen = activeBox.steps[0];
      const lookaheadMs = visualMs + 12;
      for (const s of activeBox.steps) {
        if (s.timeMs <= lookaheadMs) {
          chosen = s;
        } else {
          break;
        }
      }
      return {
        left: chosen.x - chosen.width / 2,
        top: activeBox.y,
        width: chosen.width,
        height: activeBox.height,
        isGliding: false,
      };
    }

    const boxW = 24;
    const startL = activeBox.noteStartX;
    const endL = Math.max(startL, activeBox.noteEndX - boxW);
    const progress = clamp01((visualMs - activeBox.startMs) / Math.max(50, activeBox.endMs - activeBox.startMs));
    return {
      left: startL + (endL - startL) * progress,
      top: activeBox.y,
      width: boxW,
      height: activeBox.height,
      isGliding: true,
    };
  }, [activeBox, visualMs]);

  // Smooth auto-scroll whenever playback moves to a different staff system (supports split-pane container)
  useEffect(() => {
    if (!playing || !activeBox || !wrapRef.current) return;
    const systemKey = Math.round(activeBox.y);
    if (lastScrolledYRef.current === systemKey) return;
    lastScrolledYRef.current = systemKey;

    let scrollParent: HTMLElement | null = wrapRef.current.parentElement;
    while (scrollParent) {
      const style = window.getComputedStyle(scrollParent);
      if (/(auto|scroll)/.test(style.overflowY) && scrollParent.scrollHeight > scrollParent.clientHeight + 2) {
        break;
      }
      scrollParent = scrollParent.parentElement;
    }

    const wrapRect = wrapRef.current.getBoundingClientRect();
    if (scrollParent) {
      const parentRect = scrollParent.getBoundingClientRect();
      const boxInPaneY = scrollParent.scrollTop + (wrapRect.top - parentRect.top) + activeBox.y;
      const viewTop = scrollParent.scrollTop;
      const viewBottom = viewTop + scrollParent.clientHeight - 140;
      if (boxInPaneY < viewTop + 48 || boxInPaneY > viewBottom) {
        scrollParent.scrollTo({ top: Math.max(0, boxInPaneY - 96), behavior: 'smooth' });
      }
    } else {
      const boxAbsY = window.scrollY + wrapRect.top + activeBox.y;
      const viewTop = window.scrollY;
      const viewBottom = viewTop + window.innerHeight - 220;
      if (boxAbsY < viewTop + 70 || boxAbsY > viewBottom) {
        window.scrollTo({ top: Math.max(0, boxAbsY - 140), behavior: 'smooth' });
      }
    }
  }, [playing, activeBox]);

  const clearLongPress = () => {
    if (longPressTimerRef.current !== null) {
      window.clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
  };

  return (
    <div className="score-viewer">
      {abMode !== 'idle' && (
        <div className="ab-guide-pill no-print">
          {abMode === 'pick_start'
            ? 'A-B 循環：請在譜面上點選起始小節'
            : `A-B 循環：已選起始第 ${abStartMeasure} 小節，請再點選結束小節`}
        </div>
      )}

      <div ref={wrapRef} className={`osmd-paper ${theme}`}>
        <div className="osmd-stage">
          <div ref={containerRef} className="osmd-inner" />

          <div className="score-overlay no-print">
            {measureBoxes.map((box) => {
              const isSelected =
                editorOpen &&
                selectedMeasure !== null &&
                selectedMeasure >= box.measureIndex &&
                selectedMeasure <= box.endMeasureIndex;
              const isInSelectedRange =
                editorOpen &&
                selectedRange !== null &&
                box.endMeasureIndex >= selectedRange[0] &&
                box.measureIndex <= selectedRange[1];
              const isActive =
                activeMeasure >= box.measureIndex && activeMeasure <= box.endMeasureIndex;
              const inLoop =
                loopRange !== null &&
                box.endMeasureIndex >= loopRange.startMeasure &&
                box.measureIndex <= loopRange.endMeasure;
              const isAbStart =
                abMode === 'pick_end' &&
                abStartMeasure !== null &&
                abStartMeasure >= box.measureIndex &&
                abStartMeasure <= box.endMeasureIndex;

              return (
                <button
                  key={`${box.measureIndex}-${box.endMeasureIndex}`}
                  type="button"
                  className={[
                    'measure-hitbox',
                    isActive ? 'is-active' : '',
                    isSelected ? 'is-selected' : '',
                    isInSelectedRange ? 'in-select-range' : '',
                    inLoop ? 'in-loop' : '',
                    isAbStart ? 'is-ab-start' : '',
                  ]
                    .filter(Boolean)
                    .join(' ')}
                  style={{
                    left: `${box.x}px`,
                    top: `${box.y}px`,
                    width: `${box.width}px`,
                    height: `${box.height}px`,
                  }}
                  onPointerDown={() => {
                    longPressFiredRef.current = false;
                    if (!editorOpen || !onLongPressMeasure) return;
                    clearLongPress();
                    longPressTimerRef.current = window.setTimeout(() => {
                      longPressFiredRef.current = true;
                      onLongPressMeasure(box.measureIndex);
                    }, 480);
                  }}
                  onPointerUp={clearLongPress}
                  onPointerLeave={clearLongPress}
                  onPointerCancel={clearLongPress}
                  onClick={(e) => {
                    if (longPressFiredRef.current) {
                      longPressFiredRef.current = false;
                      return;
                    }
                    onSelectMeasure(box.measureIndex, true, e.shiftKey);
                  }}
                  title={
                    box.endMeasureIndex > box.measureIndex
                      ? `第 ${box.measureIndex}–${box.endMeasureIndex} 小節（多小節休止）`
                      : `第 ${box.measureIndex} 小節`
                  }
                />
              );
            })}

            {cursorRect && (
              <div
                className={[
                  'playhead-cursor',
                  playing ? 'playing' : '',
                  cursorRect.isGliding ? 'is-gliding' : '',
                ]
                  .filter(Boolean)
                  .join(' ')}
                style={{
                  left: `${cursorRect.left}px`,
                  top: `${cursorRect.top}px`,
                  width: `${cursorRect.width}px`,
                  height: `${cursorRect.height}px`,
                }}
              />
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
