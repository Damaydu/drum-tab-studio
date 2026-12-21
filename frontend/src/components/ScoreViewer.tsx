import { useEffect, useMemo, useRef, useState } from 'react';
import { OpenSheetMusicDisplay } from 'opensheetmusicdisplay';
import type { LoopRange, SyncMap } from '../types';

interface MeasureBox {
  measureIndex: number;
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
  loopRange: LoopRange | null;
  zoom: number;
  measuresPerLine: number;
  theme: 'dark' | 'light';
  onSelectMeasure: (measureIndex: number, seek: boolean, shiftKey?: boolean) => void;
}

/**
 * OpenSheetMusicDisplay + VexFlow drum notation viewer with:
 * - Real-time moving SVG playhead cursor & active measure highlight
 * - Smooth auto-scroll following playback across systems
 * - Direct click on any measure in the rendered sheet music to seek/edit (Shift+Click for A-B loop!)
 */
export function ScoreViewer({
  musicXml,
  syncMap,
  currentTimeS,
  playing,
  syncOffsetMs,
  selectedMeasure,
  loopRange,
  zoom,
  measuresPerLine,
  theme,
  onSelectMeasure,
}: Props) {
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const lastScrolledMeasureRef = useRef<number>(-1);
  const [measureBoxes, setMeasureBoxes] = useState<MeasureBox[]>([]);

  const visibleMeasures = useMemo(
    () => syncMap.measures.filter((m) => !m.hidden),
    [syncMap],
  );

  // Apply user Bluetooth / audio-visual offset
  const visualMs = Math.max(0, currentTimeS * 1000 + syncOffsetMs);
  const activeMeasureObj =
    visibleMeasures.find((m) => visualMs >= m.start_ms && visualMs < m.end_ms) ??
    visibleMeasures[0];
  const activeMeasure = activeMeasureObj?.measure_index ?? 1;

  // Fractional progress [0..1] inside active measure for smooth playhead line
  const progressInMeasure = useMemo(() => {
    if (!activeMeasureObj) return 0;
    const span = Math.max(50, activeMeasureObj.end_ms - activeMeasureObj.start_ms);
    return Math.max(0, Math.min(1, (visualMs - activeMeasureObj.start_ms) / span));
  }, [activeMeasureObj, visualMs]);

  // Render MusicXML with OpenSheetMusicDisplay and capture exact measure bounding boxes
  useEffect(() => {
    const el = containerRef.current;
    if (!el || !musicXml) return;
    let cancelled = false;

    const extractBoxes = (osmd: OpenSheetMusicDisplay) => {
      if (!el) return;
      const hostRect = el.getBoundingClientRect();
      const boxes: MeasureBox[] = [];

      // Strategy 1: OSMD GraphicSheet MeasureList (exact unit -> pixel coordinates)
      const gSheet = osmd.GraphicSheet as unknown as {
        MeasureList?: Array<Array<{
          MeasureNumber?: number;
          PositionAndShape?: {
            AbsolutePosition?: { x: number; y: number };
            Size?: { width: number; height: number };
            BorderTop?: number;
            BorderBottom?: number;
          };
        }>>;
      };
      const unitPx = 10 * zoom;

      if (gSheet?.MeasureList?.length) {
        gSheet.MeasureList.forEach((row, idx) => {
          const gm = row?.[0];
          const ps = gm?.PositionAndShape;
          const mData = visibleMeasures[idx];
          if (!ps?.AbsolutePosition || !ps?.Size || !mData) return;
          const x = ps.AbsolutePosition.x * unitPx;
          const topOffset = (ps.BorderTop ?? -1) * unitPx;
          const y = ps.AbsolutePosition.y * unitPx + topOffset;
          const width = Math.max(24, ps.Size.width * unitPx);
          const height = Math.max(48, ((ps.BorderBottom ?? 5) - (ps.BorderTop ?? -1)) * unitPx);
          boxes.push({ measureIndex: mData.measure_index, x, y, width, height });
        });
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
          drawTitle: false,
          drawSubtitle: false,
          drawComposer: false,
          drawPartNames: false,
          drawMeasureNumbers: true,
        });
        osmd.Zoom = zoom;
        osmd.EngravingRules.RenderXMeasuresPerLineAkaSystem = measuresPerLine;
        osmd.EngravingRules.NewSystemAtXMLNewSystemAttribute = true;
        osmd.EngravingRules.RenderMeasureNumbersOnlyAtSystemStart = false;
        osmd.EngravingRules.DefaultColorMusic = '#111318';
        osmd.EngravingRules.DefaultColorLabel = '#111318';

        await osmd.load(musicXml);
        if (cancelled) return;
        osmd.render();
        extractBoxes(osmd);
      } catch (err) {
        console.error('OSMD render error:', err);
      }
    };

    void renderScore();

    const onResize = () => {
      if (!cancelled) void renderScore();
    };
    window.addEventListener('resize', onResize);
    return () => {
      cancelled = true;
      window.removeEventListener('resize', onResize);
    };
  }, [musicXml, zoom, measuresPerLine, visibleMeasures]);

  const activeBox = useMemo(
    () => measureBoxes.find((b) => b.measureIndex === activeMeasure) ?? null,
    [measureBoxes, activeMeasure],
  );

  // Auto-scroll smoothly when playhead advances to a new system during playback
  useEffect(() => {
    if (!playing || !activeBox || !wrapRef.current) return;
    if (lastScrolledMeasureRef.current === activeMeasure) return;
    lastScrolledMeasureRef.current = activeMeasure;
    const rect = wrapRef.current.getBoundingClientRect();
    const targetTop = window.scrollY + rect.top + activeBox.y - 160;
    const viewTop = window.scrollY;
    const viewBottom = viewTop + window.innerHeight - 240;
    const boxAbsY = window.scrollY + rect.top + activeBox.y;
    if (boxAbsY < viewTop + 80 || boxAbsY > viewBottom) {
      window.scrollTo({ top: Math.max(0, targetTop), behavior: 'smooth' });
    }
  }, [playing, activeBox, activeMeasure]);

  return (
    <div className="score-viewer">
      {/* Interactive Measure Navigation Strip (synced to playhead + Shift-click A-B loop) */}
      <div className="measure-strip no-print" role="navigation" aria-label="小節導覽列">
        {visibleMeasures.map((m) => {
          const isActive = m.measure_index === activeMeasure;
          const isSelected = m.measure_index === selectedMeasure;
          const inLoop =
            loopRange !== null &&
            m.measure_index >= loopRange.startMeasure &&
            m.measure_index <= loopRange.endMeasure;
          return (
            <button
              key={m.measure_index}
              type="button"
              className={[
                'measure-chip',
                isActive ? 'active' : '',
                isSelected ? 'selected' : '',
                inLoop ? 'in-loop' : '',
              ]
                .filter(Boolean)
                .join(' ')}
              onClick={(e) => onSelectMeasure(m.measure_index, true, e.shiftKey)}
              title={`第 ${m.measure_index} 小節 (${(m.start_ms / 1000).toFixed(1)}s) — 點擊跳轉／Shift+點擊設循環區間`}
            >
              <span className="m-num">{m.measure_index}</span>
              <span className="m-count">{m.notes.length}</span>
            </button>
          );
        })}
      </div>

      {/* Rendered OSMD SVG Sheet Music + Interactive Overlay & Live Playhead */}
      <div ref={wrapRef} className={`osmd-canvas ${theme}`}>
        <div className="osmd-stage">
          <div ref={containerRef} className="osmd-inner" />

          {/* Clickable measure hit targets + A-B loop bands + active measure highlight */}
          <div className="score-overlay no-print">
            {measureBoxes.map((box) => {
              const isSelected = box.measureIndex === selectedMeasure;
              const isActive = box.measureIndex === activeMeasure;
              const inLoop =
                loopRange !== null &&
                box.measureIndex >= loopRange.startMeasure &&
                box.measureIndex <= loopRange.endMeasure;
              return (
                <button
                  key={box.measureIndex}
                  type="button"
                  className={[
                    'measure-hitbox',
                    isActive ? 'is-active' : '',
                    isSelected ? 'is-selected' : '',
                    inLoop ? 'in-loop' : '',
                  ]
                    .filter(Boolean)
                    .join(' ')}
                  style={{
                    left: `${box.x}px`,
                    top: `${box.y}px`,
                    width: `${box.width}px`,
                    height: `${box.height}px`,
                  }}
                  onClick={(e) => onSelectMeasure(box.measureIndex, true, e.shiftKey)}
                  title={`第 ${box.measureIndex} 小節（點擊跳轉，Shift+點擊設循環）`}
                />
              );
            })}

            {/* Moving Live Playhead Line */}
            {activeBox && (
              <div
                className={`playhead-line ${playing ? 'playing' : ''}`}
                style={{
                  left: `${activeBox.x + activeBox.width * progressInMeasure}px`,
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
