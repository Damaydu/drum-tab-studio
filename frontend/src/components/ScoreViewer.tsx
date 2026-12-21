import { useEffect, useMemo, useRef, useState } from 'react';
import { OpenSheetMusicDisplay } from 'opensheetmusicdisplay';
import type { LoopRange, SyncMap } from '../types';

interface MeasureBox {
  measureIndex: number;
  endMeasureIndex: number;
  startMs: number;
  endMs: number;
  x: number;
  y: number;
  width: number;
  height: number;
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

/**
 * Clean light-paper OpenSheetMusicDisplay + VexFlow drum notation viewer:
 * - No cluttered measure-chip bar above the sheet (1:1 with reference screenshot)
 * - Accurate multi-measure rest (<multiple-rest>) coordinate & playhead span mapping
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
  const lastScrolledMeasureRef = useRef<number>(-1);
  const longPressTimerRef = useRef<number | null>(null);
  const longPressFiredRef = useRef<boolean>(false);
  const [measureBoxes, setMeasureBoxes] = useState<MeasureBox[]>([]);

  const visibleMeasures = useMemo(
    () => syncMap.measures.filter((m) => !m.hidden),
    [syncMap],
  );

  const visibleByNumber = useMemo(() => {
    const map = new Map<number, (typeof visibleMeasures)[number]>();
    visibleMeasures.forEach((m) => map.set(m.measure_index, m));
    return map;
  }, [visibleMeasures]);

  // Apply Bluetooth / audio-visual sync offset
  const visualMs = Math.max(0, currentTimeS * 1000 + syncOffsetMs);
  const activeMeasureObj =
    visibleMeasures.find((m) => visualMs >= m.start_ms && visualMs < m.end_ms) ??
    visibleMeasures[0];
  const activeMeasure = activeMeasureObj?.measure_index ?? 1;

  // Render MusicXML with OpenSheetMusicDisplay and capture exact measure boxes (handling multi-rests)
  useEffect(() => {
    const el = containerRef.current;
    if (!el || !musicXml) return;
    let cancelled = false;

    const extractBoxes = (osmd: OpenSheetMusicDisplay) => {
      if (!el) return;
      const hostRect = el.getBoundingClientRect();
      const boxes: MeasureBox[] = [];

      const gSheet = osmd.GraphicSheet as unknown as {
        MeasureList?: Array<
          Array<{
            MeasureNumber?: number;
            IsExtraGraphicalMeasure?: boolean;
            parentSourceMeasure?: {
              MeasureNumber?: number;
              multipleRestMeasures?: number;
            };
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
        let i = 0;
        while (i < gSheet.MeasureList.length) {
          const gm = gSheet.MeasureList[i]?.[0];
          const ps = gm?.PositionAndShape;
          const mData = visibleMeasures[i];
          if (!ps?.AbsolutePosition || !ps?.Size || !mData || ps.Size.width <= 0.1) {
            i += 1;
            continue;
          }

          // Check if this measure starts a multi-measure rest
          const mrCount = Math.max(1, gm?.parentSourceMeasure?.multipleRestMeasures || 1);
          const endIdx = Math.min(visibleMeasures.length - 1, i + mrCount - 1);
          const endData = visibleMeasures[endIdx] ?? mData;

          const x = ps.AbsolutePosition.x * unitPx;
          const topOffset = (ps.BorderTop ?? -1.2) * unitPx;
          const y = ps.AbsolutePosition.y * unitPx + topOffset;
          const width = Math.max(26, ps.Size.width * unitPx);
          const height = Math.max(52, ((ps.BorderBottom ?? 5.2) - (ps.BorderTop ?? -1.2)) * unitPx);

          const dedupeKey = `${Math.round(x)}:${Math.round(y)}:${Math.round(width)}`;
          if (!seenKeys.has(dedupeKey)) {
            seenKeys.add(dedupeKey);
            boxes.push({
              measureIndex: mData.measure_index,
              endMeasureIndex: endData.measure_index,
              startMs: mData.start_ms,
              endMs: endData.end_ms,
              x,
              y,
              width,
              height,
            });
          }
          i += mrCount;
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
            boxes.push({
              measureIndex: mData.measure_index,
              endMeasureIndex: mData.measure_index,
              startMs: mData.start_ms,
              endMs: mData.end_ms,
              x: r.left - hostRect.left,
              y: r.top - hostRect.top - 16,
              width: r.width,
              height: Math.max(60, r.height + 32),
            });
          }
        });
      }

      setMeasureBoxes(boxes);
    };

    const renderScore = async () => {
      try {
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
        extractBoxes(osmd);
      } catch (err) {
        console.error('OSMD render error:', err);
      }
    };

    void renderScore();

    let resizeTimer = 0;
    const onResize = () => {
      window.clearTimeout(resizeTimer);
      resizeTimer = window.setTimeout(() => {
        if (!cancelled) void renderScore();
      }, 150);
    };
    window.addEventListener('resize', onResize);
    return () => {
      cancelled = true;
      window.clearTimeout(resizeTimer);
      window.removeEventListener('resize', onResize);
    };
  }, [musicXml, zoom, measuresPerLine, visibleMeasures, visibleByNumber]);

  const activeBox = useMemo(
    () =>
      measureBoxes.find(
        (b) => activeMeasure >= b.measureIndex && activeMeasure <= b.endMeasureIndex,
      ) ?? null,
    [measureBoxes, activeMeasure],
  );

  const progressInActiveBox = useMemo(() => {
    if (!activeBox) return 0;
    const span = Math.max(50, activeBox.endMs - activeBox.startMs);
    return Math.max(0, Math.min(1, (visualMs - activeBox.startMs) / span));
  }, [activeBox, visualMs]);

  // Smooth auto-scroll when playhead advances across systems
  useEffect(() => {
    if (!playing || !activeBox || !wrapRef.current) return;
    if (lastScrolledMeasureRef.current === activeBox.measureIndex) return;
    lastScrolledMeasureRef.current = activeBox.measureIndex;
    const rect = wrapRef.current.getBoundingClientRect();
    const boxAbsY = window.scrollY + rect.top + activeBox.y;
    const viewTop = window.scrollY;
    const viewBottom = viewTop + window.innerHeight - 220;
    if (boxAbsY < viewTop + 70 || boxAbsY > viewBottom) {
      window.scrollTo({ top: Math.max(0, boxAbsY - 140), behavior: 'smooth' });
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

            {activeBox && (
              <div
                className={`playhead-line ${playing ? 'playing' : ''}`}
                style={{
                  left: `${activeBox.x + activeBox.width * progressInActiveBox}px`,
                  top: `${activeBox.y}px`,
                  height: `${activeBox.height}px`,
                }}
              />
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
