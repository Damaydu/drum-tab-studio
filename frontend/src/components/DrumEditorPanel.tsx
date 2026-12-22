import { useEffect, useMemo, useState } from 'react';
import {
  Check,
  Copy,
  ClipboardPaste,
  CornerDownLeft,
  Eye,
  EyeOff,
  Plus,
  Redo2,
  Trash2,
  Undo2,
} from 'lucide-react';
import {
  CORE_DRUM_ROWS,
  DRUM_VOICE_LABELS,
  EXTRA_DRUM_ROWS,
  SUBDIVISION_DENOM,
  baseVoice,
  type DrumClass,
  type DrumNote,
  type DrumRowConfig,
  type DynamicKind,
  type DynamicMark,
  type MeasureData,
  type SubdivisionType,
  type SwingMode,
  type SyncMap,
} from '../types';

interface Props {
  syncMap: SyncMap;
  measureIndex: number;
  selectedRange: [number, number] | null;
  annotations: Record<string, string>;
  dynamics: DynamicMark[];
  lineBreaks: number[];
  swing: SwingMode;
  canUndo: boolean;
  canRedo: boolean;
  onUndo: () => Promise<void>;
  onRedo: () => Promise<void>;
  onDone: () => void;
  onSelectMeasure: (m: number) => void;
  onAudition: (cls: DrumClass, velocity?: number) => void;
  onEditOps: (ops: Record<string, unknown>[]) => Promise<void>;
  onSetMeter: (bpb: number, measureIdx?: number) => Promise<void>;
  onSetAnnotation: (measureIdx: number, text: string) => Promise<void>;
  onSetDynamics: (dynamics: DynamicMark[]) => Promise<void>;
  onSetSwing: (swing: SwingMode) => Promise<void>;
  onSetLineBreaks: (breaks: number[]) => Promise<void>;
  simpleMode?: boolean;
  onResetSimple?: () => Promise<void>;
}

type ToolMode = 'normal' | 'accent' | 'ghost' | 'flam' | 'roll1' | 'roll2' | 'drag';
type GridChoice = 'auto' | SubdivisionType;

const GRID_CYCLE: GridChoice[] = ['auto', 'triplet', 'sextuplet', 'thirtysecond'];
const GRID_LABEL: Record<GridChoice, string> = {
  auto: '16分',
  straight: '16分',
  triplet: '三連音',
  sextuplet: '六連音',
  thirtysecond: '32分',
};
const METERS = [2, 3, 4, 5, 6, 7, 12];
const POINT_DYNAMICS: DynamicKind[] = ['pp', 'p', 'mp', 'mf', 'f', 'ff'];

const VOICE_SWAP_GROUPS: Record<DrumClass, DrumClass[]> = {
  cymbal: ['cymbal', 'crash2', 'china', 'splash'],
  crash2: ['crash2', 'cymbal', 'china', 'splash'],
  china: ['china', 'cymbal', 'crash2', 'splash'],
  splash: ['splash', 'cymbal', 'crash2', 'china'],
  ride: ['ride', 'ride_bell'],
  ride_bell: ['ride_bell', 'ride'],
  hihat: ['hihat', 'hihat_open'],
  hihat_open: ['hihat_open', 'hihat'],
  hihat_pedal: ['hihat_pedal', 'kick'],
  tom: ['tom', 'tom2', 'floor_tom'],
  tom2: ['tom2', 'tom', 'floor_tom'],
  floor_tom: ['floor_tom', 'tom2', 'tom'],
  snare: ['snare', 'snare_rim'],
  snare_rim: ['snare_rim', 'snare'],
  kick: ['kick', 'hihat_pedal'],
};

const SIMPLE_VOICE_SWAP_GROUPS: Partial<Record<DrumClass, DrumClass[]>> = {
  hihat: ['hihat', 'hihat_open'],
  hihat_open: ['hihat_open', 'hihat'],
};

export function DrumEditorPanel({
  syncMap,
  measureIndex,
  selectedRange,
  annotations,
  dynamics,
  lineBreaks,
  swing,
  canUndo,
  canRedo,
  onUndo,
  onRedo,
  onDone,
  onSelectMeasure,
  onAudition,
  onEditOps,
  onSetMeter,
  onSetAnnotation,
  onSetDynamics,
  onSetSwing,
  onSetLineBreaks,
  simpleMode = false,
  onResetSimple,
}: Props) {
  const [tool, setTool] = useState<ToolMode>('normal');
  const [beatGridOverrides, setBeatGridOverrides] = useState<Record<string, GridChoice>>({});
  const [annInput, setAnnInput] = useState<string>(annotations[String(measureIndex)] || '');
  const [copiedNotes, setCopiedNotes] = useState<DrumNote[] | null>(null);
  const [busy, setBusy] = useState(false);

  // Per-row active drum class override (user clicks left drum name to switch voice)
  const [rowVoiceMap, setRowVoiceMap] = useState<Partial<Record<DrumClass, DrumClass>>>({});
  const [voiceMenuRow, setVoiceMenuRow] = useState<DrumClass | null>(null);

  // Extra drum rows toggled via "+ 鼓件" below the grid
  const [enabledExtras, setEnabledExtras] = useState<DrumClass[]>([]);
  const [extraPickerOpen, setExtraPickerOpen] = useState(false);

  // Top "力度" beat picker + cross-measure crescendo/diminuendo endpoint state
  const [dynPickerBeat, setDynPickerBeat] = useState<number | null>(null);
  const [pendingWedge, setPendingWedge] = useState<{
    kind: 'crescendo' | 'diminuendo';
    startMeasure: number;
    startBeat: number;
  } | null>(null);

  const measure: MeasureData | undefined = useMemo(
    () => syncMap.measures.find((m) => m.measure_index === measureIndex),
    [syncMap, measureIndex],
  );

  const hiddenCount = useMemo(
    () => syncMap.measures.filter((m) => m.hidden).length,
    [syncMap],
  );

  useEffect(() => {
    setAnnInput(annotations[String(measureIndex)] || '');
    setDynPickerBeat(null);
    setVoiceMenuRow(null);
  }, [annotations, measureIndex]);

  useEffect(() => {
    if (simpleMode) {
      setTool('normal');
      setExtraPickerOpen(false);
      setVoiceMenuRow(null);
      setRowVoiceMap((prev) => {
        const next: Partial<Record<DrumClass, DrumClass>> = {};
        if (prev.hihat === 'hihat' || prev.hihat === 'hihat_open') {
          next.hihat = prev.hihat;
        }
        return next;
      });
    }
  }, [simpleMode]);

  // Automatically reveal any extra row that already has notes in the current measure
  const visibleRows: DrumRowConfig[] = useMemo(() => {
    if (simpleMode) {
      return CORE_DRUM_ROWS;
    }
    const presentExtras = new Set<DrumClass>(enabledExtras);
    if (measure) {
      for (const n of measure.notes) {
        if (EXTRA_DRUM_ROWS.some((r) => r.row === n.drum_class)) {
          presentExtras.add(n.drum_class);
        }
      }
    }
    return [
      ...CORE_DRUM_ROWS,
      ...EXTRA_DRUM_ROWS.filter((r) => presentExtras.has(r.row)),
    ];
  }, [simpleMode, enabledExtras, measure]);

  if (!measure) return null;

  const bpb = simpleMode ? 4 : measure.beats_per_bar || syncMap.beats_per_bar || 4;
  const hasBreak = lineBreaks.includes(measureIndex);

  const getBeatSubType = (beat: number): { grid: GridChoice; subType: SubdivisionType } => {
    if (simpleMode) {
      return { grid: 'straight', subType: 'straight' };
    }
    const key = `${measureIndex}:${beat}`;
    const ov = beatGridOverrides[key];
    if (ov && ov !== 'auto') {
      return { grid: ov, subType: ov };
    }
    const nonStraight = measure.notes.find(
      (n) =>
        n.quantized_position.beat === beat &&
        n.quantized_position.subdivision_type !== 'straight',
    );
    if (nonStraight) {
      return {
        grid: 'auto',
        subType: nonStraight.quantized_position.subdivision_type,
      };
    }
    return { grid: 'auto', subType: 'straight' };
  };

  const cycleBeatGrid = (beat: number) => {
    if (simpleMode) return;
    const key = `${measureIndex}:${beat}`;
    const cur = beatGridOverrides[key] ?? 'auto';
    const next = GRID_CYCLE[(GRID_CYCLE.indexOf(cur) + 1) % GRID_CYCLE.length];
    setBeatGridOverrides((prev) => ({ ...prev, [key]: next }));
  };

  const findNote = (
    row: DrumClass,
    beat: number,
    sub: number,
    subType: SubdivisionType,
  ): DrumNote | undefined =>
    measure.notes.find(
      (n) =>
        baseVoice(n.drum_class) === row &&
        n.quantized_position.beat === beat &&
        n.quantized_position.subdivision === sub &&
        n.quantized_position.subdivision_type === subType,
    );

  const runBusy = async (fn: () => Promise<void>) => {
    setBusy(true);
    try {
      await fn();
    } finally {
      setBusy(false);
    }
  };

  const handleCellClick = (
    rowCfg: DrumRowConfig,
    beat: number,
    sub: number,
    subType: SubdivisionType,
  ) => {
    const existing = findNote(rowCfg.row, beat, sub, subType);
    const activeCls = rowVoiceMap[rowCfg.row] ?? rowCfg.row;

    // Accent / Ghost / Flam / Roll / Drag tool mode: click note to toggle articulation
    if (tool !== 'normal') {
      const cls = existing?.drum_class ?? activeCls;
      onAudition(cls, tool === 'ghost' ? 0.24 : tool === 'accent' ? 1.05 : 0.8);
      const next: Record<string, unknown> = {
        op: 'set',
        measure_index: measureIndex,
        beat,
        subdivision: sub,
        subdivision_type: subType,
        drum_class: cls,
        accent: tool === 'accent' ? !existing?.accent : Boolean(existing?.accent),
        ghost: tool === 'ghost' ? !existing?.ghost : Boolean(existing?.ghost),
        flam: tool === 'flam' ? !existing?.flam : Boolean(existing?.flam),
        roll:
          tool === 'roll1'
            ? existing?.roll === 1
              ? 0
              : 1
            : tool === 'roll2'
              ? existing?.roll === 2
                ? 0
                : 2
              : (existing?.roll ?? 0),
        drag: tool === 'drag' ? !existing?.drag : Boolean(existing?.drag),
      };
      void runBusy(() => onEditOps([next]));
      return;
    }

    // Standard mode: click empty cell to add, click filled cell to remove (matching help doc)
    if (!existing) {
      onAudition(activeCls, 0.82);
      void runBusy(() =>
        onEditOps([
          {
            op: 'set',
            measure_index: measureIndex,
            beat,
            subdivision: sub,
            subdivision_type: subType,
            drum_class: activeCls,
          },
        ]),
      );
      return;
    }

    void runBusy(() =>
      onEditOps([
        {
          op: 'delete',
          measure_index: measureIndex,
          beat,
          subdivision: sub,
          subdivision_type: subType,
          drum_class: existing.drum_class,
        },
      ]),
    );
  };

  // Dynamics beat bar helpers (supports pp..ff and cross-measure crescendo/diminuendo)
  const dynamicAtBeat = (beat: number): DynamicMark | undefined =>
    dynamics.find(
      (d) => d.measure_index === measureIndex && (d.beat ?? 1) === beat,
    );

  const isBeatInsideWedge = (beat: number): 'crescendo' | 'diminuendo' | null => {
    for (const d of dynamics) {
      if (d.kind !== 'crescendo' && d.kind !== 'diminuendo') continue;
      const sM = d.measure_index;
      const sB = d.beat ?? 1;
      const eM = d.end_measure_index ?? sM;
      const eB = d.end_beat ?? bpb;
      const curKey = measureIndex * 100 + beat;
      if (curKey >= sM * 100 + sB && curKey <= eM * 100 + eB) {
        return d.kind;
      }
    }
    return null;
  };

  const handleBeatDynamicButtonClick = (beat: number) => {
    // If user is picking endpoint for crescendo / diminuendo
    if (pendingWedge) {
      const startPos = pendingWedge.startMeasure * 100 + pendingWedge.startBeat;
      const endPos = measureIndex * 100 + beat;
      const sM = endPos >= startPos ? pendingWedge.startMeasure : measureIndex;
      const sB = endPos >= startPos ? pendingWedge.startBeat : beat;
      const eM = endPos >= startPos ? measureIndex : pendingWedge.startMeasure;
      const eB = endPos >= startPos ? beat : pendingWedge.startBeat;
      const filtered = dynamics.filter(
        (d) =>
          !(
            (d.kind === 'crescendo' || d.kind === 'diminuendo') &&
            d.measure_index === sM &&
            (d.beat ?? 1) === sB
          ),
      );
      const next: DynamicMark[] = [
        ...filtered,
        {
          measure_index: sM,
          beat: sB,
          end_measure_index: eM,
          end_beat: eB,
          kind: pendingWedge.kind,
        },
      ];
      setPendingWedge(null);
      setDynPickerBeat(null);
      void runBusy(() => onSetDynamics(next));
      return;
    }

    setDynPickerBeat((prev) => (prev === beat ? null : beat));
  };

  const applyBeatDynamic = (beat: number, kind: DynamicKind | 'clear') => {
    if (kind === 'crescendo' || kind === 'diminuendo') {
      setPendingWedge({ kind, startMeasure: measureIndex, startBeat: beat });
      setDynPickerBeat(null);
      return;
    }
    const others = dynamics.filter(
      (d) => !(d.measure_index === measureIndex && (d.beat ?? 1) === beat),
    );
    const next =
      kind === 'clear'
        ? others
        : [...others, { measure_index: measureIndex, beat, kind }];
    setDynPickerBeat(null);
    void runBusy(() => onSetDynamics(next));
  };

  const toggleLineBreak = () => {
    const next = hasBreak
      ? lineBreaks.filter((x) => x !== measureIndex)
      : [...lineBreaks, measureIndex].sort((a, b) => a - b);
    void runBusy(() => onSetLineBreaks(next));
  };

  const handlePasteMeasure = () => {
    if (!copiedNotes) return;
    const span = measure.end_ms - measure.start_ms;
    const remapped = copiedNotes.map((n) => {
      const denom = SUBDIVISION_DENOM[n.quantized_position.subdivision_type] || 4;
      const frac =
        (n.quantized_position.beat - 1 + n.quantized_position.subdivision / denom) /
        Math.max(bpb, 1);
      return {
        ...n,
        original_time_ms: Math.round((measure.start_ms + frac * span) * 10) / 10,
      };
    });
    void runBusy(() =>
      onEditOps([{ op: 'replace_measure', measure_index: measureIndex, notes: remapped }]),
    );
  };

  const hideTargetIndices = useMemo(() => {
    if (selectedRange) {
      const out: number[] = [];
      for (let i = selectedRange[0]; i <= selectedRange[1]; i++) out.push(i);
      return out;
    }
    return [measureIndex];
  }, [selectedRange, measureIndex]);

  const toggleExtraVoice = (cls: DrumClass) => {
    setEnabledExtras((prev) =>
      prev.includes(cls) ? prev.filter((x) => x !== cls) : [...prev, cls],
    );
    onAudition(cls, 0.85);
  };

  return (
    <section className="editor-panel no-print" aria-label="鼓譜編輯面板">
      {/* Top Toolbar: Measure Meter (top-left), Nav, Undo/Redo, Copy/Paste, Accent/Ghost, Hide/Restore */}
      <div className="editor-topbar">
        <div className="editor-topbar-left">
          {simpleMode ? (
            <span className="meter-pill-static" title="簡化版固定為 4/4 拍">
              4/4（簡化）
            </span>
          ) : (
            <select
              className="meter-pill-select"
              value={bpb}
              onChange={(e) => void runBusy(() => onSetMeter(Number(e.target.value), measureIndex))}
              title="修改此小節拍號"
              aria-label="此小節拍號"
            >
              {METERS.map((m) => (
                <option key={m} value={m}>
                  {m}/{[6, 7, 12].includes(m) ? 8 : 4}
                </option>
              ))}
            </select>
          )}

          <div className="editor-measure-nav">
            <button
              type="button"
              className="ed-icon-btn"
              disabled={measureIndex <= 1}
              onClick={() => onSelectMeasure(Math.max(1, measureIndex - 1))}
              title="上一小節"
            >
              ‹
            </button>
            <span className="ed-measure-label">
              第 <strong className="mono">{measureIndex}</strong> / {syncMap.measures.length} 小節
              {selectedRange && selectedRange[1] > selectedRange[0] && (
                <em className="ed-range-tag">（已多選 {selectedRange[0]}–{selectedRange[1]}）</em>
              )}
              {measure.hidden && <em className="ed-hidden-tag">已隱藏</em>}
            </span>
            <button
              type="button"
              className="ed-icon-btn"
              disabled={measureIndex >= syncMap.measures.length}
              onClick={() => onSelectMeasure(Math.min(syncMap.measures.length, measureIndex + 1))}
              title="下一小節"
            >
              ›
            </button>
          </div>
        </div>

        <div className="editor-topbar-tools">
          <button
            type="button"
            className="ed-tool-btn"
            disabled={!canUndo || busy}
            onClick={() => void runBusy(onUndo)}
            title="上一步 (Ctrl/Cmd+Z)"
          >
            <Undo2 size={14} />
          </button>
          <button
            type="button"
            className="ed-tool-btn"
            disabled={!canRedo || busy}
            onClick={() => void runBusy(onRedo)}
            title="下一步 (Ctrl/Cmd+Shift+Z)"
          >
            <Redo2 size={14} />
          </button>

          <span className="ed-divider" />

          <button
            type="button"
            className="ed-tool-btn"
            onClick={() =>
              setCopiedNotes(
                measure.notes.map((n) => ({
                  ...n,
                  quantized_position: { ...n.quantized_position },
                })),
              )
            }
            title="複製此小節"
          >
            <Copy size={14} />
            <span>複製</span>
          </button>
          <button
            type="button"
            className={`ed-tool-btn ${copiedNotes ? 'ready' : ''}`}
            disabled={!copiedNotes || busy}
            onClick={handlePasteMeasure}
            title="貼上到此小節"
          >
            <ClipboardPaste size={14} />
            <span>貼上</span>
          </button>

          {!simpleMode && (
            <>
              <span className="ed-divider" />

              <button
                type="button"
                className={`ed-tool-btn ${tool === 'accent' ? 'active' : ''}`}
                onClick={() => setTool((t) => (t === 'accent' ? 'normal' : 'accent'))}
                title="重音記號：啟用後點選音符加上或取消 >"
              >
                <strong>&gt;</strong>
                <span>重音</span>
              </button>
              <button
                type="button"
                className={`ed-tool-btn ${tool === 'ghost' ? 'active' : ''}`}
                onClick={() => setTool((t) => (t === 'ghost' ? 'normal' : 'ghost'))}
                title="鬼音記號：啟用後點選音符加上或取消括號"
              >
                <strong>( )</strong>
                <span>鬼音</span>
              </button>
              <button
                type="button"
                className={`ed-tool-btn ${tool === 'flam' ? 'active' : ''}`}
                onClick={() => setTool((t) => (t === 'flam' ? 'normal' : 'flam'))}
                title="Flam 裝飾音"
              >
                <span>Flam</span>
              </button>
              <button
                type="button"
                className={`ed-tool-btn ${tool === 'roll1' ? 'active' : ''}`}
                onClick={() => setTool((t) => (t === 'roll1' ? 'normal' : 'roll1'))}
                title="Roll 震音"
              >
                <span>Roll</span>
              </button>
            </>
          )}

          <span className="ed-divider" />

          <button
            type="button"
            className="ed-tool-btn"
            onClick={() =>
              void runBusy(() =>
                onEditOps([
                  {
                    op: measure.hidden ? 'unhide_measures' : 'hide_measures',
                    measure_indices: hideTargetIndices,
                  },
                ]),
              )
            }
            title="隱藏選取的空白小節（電腦按住 Shift 點選、手機長按可多選）"
          >
            {measure.hidden ? <Eye size={14} /> : <EyeOff size={14} />}
            <span>
              {measure.hidden
                ? '還原'
                : hideTargetIndices.length > 1
                  ? `隱藏 (${hideTargetIndices.length})`
                  : '隱藏'}
            </span>
          </button>
          {hiddenCount > 0 && (
            <button
              type="button"
              className="ed-tool-btn"
              onClick={() => void runBusy(() => onEditOps([{ op: 'unhide_measures' }]))}
              title="還原全部已隱藏的小節"
            >
              <Eye size={14} />
              <span>還原 ({hiddenCount})</span>
            </button>
          )}
          <button
            type="button"
            className="ed-tool-btn danger"
            onClick={() =>
              void runBusy(() => onEditOps([{ op: 'clear_measure', measure_index: measureIndex }]))
            }
            title="清空此小節音符"
          >
            <Trash2 size={14} />
          </button>

          <button type="button" className="btn-teal-sm" onClick={onDone}>
            <Check size={14} />
            完成
          </button>
        </div>
      </div>

      {/* Pending cross-measure crescendo/diminuendo prompt */}
      {pendingWedge && (
        <div className="wedge-banner">
          <span>
            已設定<strong>{pendingWedge.kind === 'crescendo' ? '漸強' : '漸弱'}</strong>起點（第{' '}
            {pendingWedge.startMeasure} 小節 第 {pendingWedge.startBeat} 拍）— 請點選終點那一拍（可先切換至後面小節）
          </span>
          <button
            type="button"
            className="ed-tool-btn"
            onClick={() => setPendingWedge(null)}
          >
            取消
          </button>
        </div>
      )}

      {/* Main Step Grid */}
      <div className={`step-grid-wrap ${busy ? 'is-busy' : ''}`}>
        {/* 1. Top-most "力度" Row (per beat) */}
        <div className="grid-meta-row dynamics-meta-row">
          <div className="row-head-label">力度</div>
          <div className="row-cells">
            {Array.from({ length: bpb }, (_, bi) => {
              const beat = bi + 1;
              const { subType } = getBeatSubType(beat);
              const dyn = dynamicAtBeat(beat);
              const insideWedge = isBeatInsideWedge(beat);
              return (
                <div
                  key={beat}
                  className="beat-meta-cell"
                  style={{ flex: SUBDIVISION_DENOM[subType] }}
                >
                  <button
                    type="button"
                    className={[
                      'meta-pill-btn',
                      dyn || insideWedge ? 'has-val' : '',
                      pendingWedge ? 'picking-end' : '',
                    ]
                      .filter(Boolean)
                      .join(' ')}
                    onClick={() => handleBeatDynamicButtonClick(beat)}
                    title={`設定第 ${beat} 拍力度或漸強／漸弱`}
                  >
                    {dyn
                      ? dyn.kind === 'crescendo'
                        ? '漸強 <'
                        : dyn.kind === 'diminuendo'
                          ? '漸弱 >'
                          : dyn.kind
                      : insideWedge
                        ? insideWedge === 'crescendo'
                          ? '…<'
                          : '…>'
                        : pendingWedge
                          ? `設終點 (${beat})`
                          : `第 ${beat} 拍`}
                  </button>

                  {dynPickerBeat === beat && (
                    <div className="inline-popover dyn-popover">
                      <div className="popover-row">
                        {POINT_DYNAMICS.map((k) => (
                          <button
                            key={k}
                            type="button"
                            className={`pop-opt ${dyn?.kind === k ? 'active' : ''}`}
                            onClick={() => applyBeatDynamic(beat, k)}
                          >
                            {k}
                          </button>
                        ))}
                      </div>
                      <div className="popover-row">
                        <button
                          type="button"
                          className="pop-opt wide"
                          onClick={() => applyBeatDynamic(beat, 'crescendo')}
                        >
                          漸強 &lt;
                        </button>
                        <button
                          type="button"
                          className="pop-opt wide"
                          onClick={() => applyBeatDynamic(beat, 'diminuendo')}
                        >
                          漸弱 &gt;
                        </button>
                        {dyn && (
                          <button
                            type="button"
                            className="pop-opt danger"
                            onClick={() => applyBeatDynamic(beat, 'clear')}
                          >
                            清除
                          </button>
                        )}
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>

        {/* 2. "格線" Row (per beat: locked to 8分 in simpleMode) */}
        <div className="grid-meta-row subdivision-meta-row">
          <div className="row-head-label">格線</div>
          <div className="row-cells">
            {Array.from({ length: bpb }, (_, bi) => {
              const beat = bi + 1;
              const { grid, subType } = getBeatSubType(beat);
              return (
                <div
                  key={beat}
                  className="beat-meta-cell"
                  style={{ flex: simpleMode ? 2 : SUBDIVISION_DENOM[subType] }}
                >
                  {simpleMode ? (
                    <span
                      className="meta-pill-static"
                      title="簡化版固定為四分／八分音符（每拍 2 格）"
                    >
                      8分
                    </span>
                  ) : (
                    <button
                      type="button"
                      className={`meta-pill-btn ${grid !== 'auto' ? 'has-val' : ''}`}
                      onClick={() => cycleBeatGrid(beat)}
                      title="點擊依序切換：16分 → 三連音 → 六連音 → 32分 → 自動"
                    >
                      {grid === 'auto' ? GRID_LABEL[subType] : GRID_LABEL[grid]}
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        </div>

        {/* 3. Drum Rows (Core 8 + enabled extra rows) */}
        {visibleRows.map((rowCfg) => {
          const activeCls = rowVoiceMap[rowCfg.row] ?? rowCfg.row;
          const swapChoices = simpleMode
            ? (SIMPLE_VOICE_SWAP_GROUPS[rowCfg.row] ?? [rowCfg.row])
            : (VOICE_SWAP_GROUPS[rowCfg.row] ?? [rowCfg.row]);
          return (
            <div key={rowCfg.row} className={`grid-row group-${rowCfg.group}`}>
              <div className="row-head-cell">
                <button
                  type="button"
                  className="voice-name-btn"
                  onClick={() => {
                    onAudition(activeCls, 0.85);
                    if (swapChoices.length > 1) {
                      setVoiceMenuRow((prev) => (prev === rowCfg.row ? null : rowCfg.row));
                    }
                  }}
                  title={
                    swapChoices.length > 1
                      ? '點選左側鼓件名稱可試聽並切換鼓件'
                      : '點選左側鼓件名稱可試聽'
                  }
                >
                  <span className="voice-short">{rowCfg.short}</span>
                  <span className="voice-label">{DRUM_VOICE_LABELS[activeCls]}</span>
                  {swapChoices.length > 1 && <span className="voice-caret">▾</span>}
                </button>

                {voiceMenuRow === rowCfg.row && (
                  <div className="inline-popover voice-popover">
                    {swapChoices.map((cls) => (
                      <button
                        key={cls}
                        type="button"
                        className={`pop-opt ${activeCls === cls ? 'active' : ''}`}
                        onClick={() => {
                          setRowVoiceMap((prev) => ({ ...prev, [rowCfg.row]: cls }));
                          onAudition(cls, 0.85);
                          setVoiceMenuRow(null);
                        }}
                      >
                        {DRUM_VOICE_LABELS[cls]}
                      </button>
                    ))}
                  </div>
                )}
              </div>

              <div className="row-cells">
                {Array.from({ length: bpb }, (_, bi) => {
                  const beat = bi + 1;
                  const { subType } = getBeatSubType(beat);
                  const subs = simpleMode
                    ? [0, 2]
                    : Array.from({ length: SUBDIVISION_DENOM[subType] }, (_, i) => i);
                  const count = subs.length;
                  return (
                    <div key={beat} className="beat-cells" style={{ flex: count }}>
                      {subs.map((sub, posIdx) => {
                        const note = findNote(rowCfg.row, beat, sub, subType);
                        let badge = '';
                        if (note) {
                          if (note.drum_class === 'hihat_open') badge = 'O';
                          else if (note.drum_class === 'ride_bell') badge = 'B';
                          else if (note.drum_class === 'snare_rim') badge = '×';
                          else if (note.flam) badge = 'F';
                          else if (note.drag) badge = 'D';
                          else if (note.roll > 0) badge = '/'.repeat(note.roll);
                          else if (note.ghost) badge = '(●)';
                          else if (note.accent) badge = '>';
                          else badge = '●';
                        }
                        return (
                          <button
                            key={sub}
                            type="button"
                            className={[
                              'step-cell',
                              sub === 0 ? 'downbeat' : '',
                              note ? 'on' : '',
                              note?.accent ? 'accent' : '',
                              note?.ghost ? 'ghost' : '',
                            ]
                              .filter(Boolean)
                              .join(' ')}
                            onClick={() => handleCellClick(rowCfg, beat, sub, subType)}
                            title={
                              simpleMode
                                ? `${DRUM_VOICE_LABELS[note?.drum_class ?? activeCls]} · 第${beat}拍${sub === 0 ? '正拍' : '反拍（&）'}`
                                : `${DRUM_VOICE_LABELS[note?.drum_class ?? activeCls]} · 第${beat}拍 ${posIdx + 1}/${count}`
                            }
                          >
                            {badge}
                          </button>
                        );
                      })}
                    </div>
                  );
                })}
              </div>
            </div>
          );
        })}
      </div>

      {/* Bottom Footer: "+ 鼓件" extra rows, "段落標記", Line Break icon, Swing / Reset Simple */}
      <div className="editor-footer">
        <div className="editor-footer-left">
          {!simpleMode && (
            <div className="extra-voice-wrap">
              <button
                type="button"
                className={`ed-tool-btn ${extraPickerOpen ? 'active' : ''}`}
                onClick={() => setExtraPickerOpen((v) => !v)}
              >
                <Plus size={14} />
                <span>鼓件</span>
              </button>
              {extraPickerOpen && (
                <div className="inline-popover extra-popover">
                  {EXTRA_DRUM_ROWS.map((er) => {
                    const active = visibleRows.some((r) => r.row === er.row);
                    return (
                      <button
                        key={er.row}
                        type="button"
                        className={`pop-opt ${active ? 'active' : ''}`}
                        onClick={() => toggleExtraVoice(er.row)}
                      >
                        {active ? '✓ ' : '+ '}
                        {er.label}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          <label className="section-label-box">
            <span>段落標記</span>
            <input
              type="text"
              className="section-input"
              placeholder="例如：前奏、主歌、副歌"
              value={annInput}
              onChange={(e) => setAnnInput(e.target.value)}
              onBlur={() => void runBusy(() => onSetAnnotation(measureIndex, annInput))}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  void runBusy(() => onSetAnnotation(measureIndex, annInput));
                  (e.target as HTMLInputElement).blur();
                }
              }}
            />
          </label>
        </div>

        <div className="editor-footer-right">
          {simpleMode && onResetSimple && (
            <button
              type="button"
              className="ed-tool-btn danger"
              disabled={busy}
              onClick={() => void runBusy(onResetSimple)}
              title="從正常版重新產生簡化版，清除目前對簡化版的所有修改"
            >
              <span>重設簡化版</span>
            </button>
          )}

          {!simpleMode && (
            <label className="swing-select-wrap">
              <span>Swing</span>
              <select
                className="meter-pill-select"
                value={swing}
                onChange={(e) => void runBusy(() => onSetSwing(e.target.value as SwingMode))}
              >
                <option value="off">直拍</option>
                <option value="8th">8分</option>
                <option value="16th">16分</option>
              </select>
            </label>
          )}

          <button
            type="button"
            className={`ed-tool-btn ${hasBreak ? 'active' : ''}`}
            onClick={toggleLineBreak}
            title="從此小節開始強制換行"
          >
            <CornerDownLeft size={14} />
            <span>換行</span>
          </button>
        </div>
      </div>
    </section>
  );
}
