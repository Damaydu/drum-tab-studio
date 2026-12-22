import { useEffect, useMemo, useState } from 'react';
import {
  Check,
  ChevronLeft,
  ChevronRight,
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
  onCancel?: () => Promise<void>;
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
  onConfirmAutoFilled?: (measureIdx?: number) => Promise<void>;
  onClearAutoFilled?: (measureIdx: number) => Promise<void>;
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

const CYMBAL_BADGE_CLASSES = new Set<DrumClass>([
  'cymbal',
  'crash2',
  'china',
  'splash',
  'hihat',
  'hihat_pedal',
  'ride',
  'snare_rim',
]);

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

function subBeatLabels(beat: number, subType: SubdivisionType, simpleMode: boolean): string[] {
  if (simpleMode) return [String(beat), '&'];
  if (subType === 'straight') return [String(beat), 'e', '&', 'a'];
  if (subType === 'triplet') return [String(beat), '·', '·'];
  if (subType === 'sextuplet') return [String(beat), '·', '·', '&', '·', '·'];
  return [String(beat), '·', 'e', '·', '&', '·', 'a', '·'];
}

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
  onCancel,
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
  onConfirmAutoFilled,
  onClearAutoFilled,
}: Props) {
  const [tool, setTool] = useState<ToolMode>('normal');
  const [beatGridOverrides, setBeatGridOverrides] = useState<Record<string, GridChoice>>({});
  const [annInput, setAnnInput] = useState<string>(annotations[String(measureIndex)] || '');
  const [copiedNotes, setCopiedNotes] = useState<DrumNote[] | null>(null);
  const [busy, setBusy] = useState(false);

  const [rowVoiceMap, setRowVoiceMap] = useState<Partial<Record<DrumClass, DrumClass>>>({});
  const [voiceMenuRow, setVoiceMenuRow] = useState<DrumClass | null>(null);

  const [enabledExtras, setEnabledExtras] = useState<DrumClass[]>([]);
  const [extraPickerOpen, setExtraPickerOpen] = useState(false);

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

  const autoFilledInMeasure = useMemo(
    () => (measure ? measure.notes.filter((n) => Boolean(n.auto_filled)).length : 0),
    [measure],
  );

  const autoFilledTotal = useMemo(
    () =>
      syncMap.measures.reduce(
        (acc, m) => acc + m.notes.filter((n) => Boolean(n.auto_filled)).length,
        0,
      ),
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
        auto_filled: false,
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
    <section className="editor-panel editor-side-panel no-print" aria-label="鼓譜編輯面板">
      {/* Row 0: Top-right Collapse Link (matching screenshot "收起 >") */}
      <div className="editor-collapse-row">
        <button
          type="button"
          className="editor-collapse-btn"
          onClick={onDone}
          title="收起編輯面板 (E)"
        >
          <span>收起</span>
          <ChevronRight size={13} />
        </button>
      </div>

      {/* Row 1: < 小節 N > | 4/4 | ↶ ↷ 取消 完成 */}
      <div className="editor-header-row">
        <div className="editor-header-left">
          <div className="editor-measure-nav">
            <button
              type="button"
              className="ed-nav-arrow"
              disabled={measureIndex <= 1}
              onClick={() => onSelectMeasure(Math.max(1, measureIndex - 1))}
              title="上一小節 (←)"
              aria-label="上一小節"
            >
              <ChevronLeft size={14} />
            </button>
            <span className="ed-measure-label">
              小節 <strong className="mono">{measureIndex}</strong>
              {selectedRange && selectedRange[1] > selectedRange[0] && (
                <em className="ed-range-tag">（{selectedRange[0]}–{selectedRange[1]}）</em>
              )}
              {measure.hidden && <em className="ed-hidden-tag">隱藏</em>}
            </span>
            <button
              type="button"
              className="ed-nav-arrow"
              disabled={measureIndex >= syncMap.measures.length}
              onClick={() => onSelectMeasure(Math.min(syncMap.measures.length, measureIndex + 1))}
              title="下一小節 (→)"
              aria-label="下一小節"
            >
              <ChevronRight size={14} />
            </button>
          </div>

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
        </div>

        <div className="editor-header-right">
          <button
            type="button"
            className="ed-icon-plain"
            disabled={!canUndo || busy}
            onClick={() => void runBusy(onUndo)}
            title="上一步 (Ctrl/Cmd+Z)"
            aria-label="上一步"
          >
            <Undo2 size={14} />
          </button>
          <button
            type="button"
            className="ed-icon-plain"
            disabled={!canRedo || busy}
            onClick={() => void runBusy(onRedo)}
            title="下一步 (Ctrl/Cmd+Shift+Z)"
            aria-label="下一步"
          >
            <Redo2 size={14} />
          </button>
          {onCancel && (
            <button
              type="button"
              className="ed-text-btn"
              disabled={busy}
              onClick={() => void runBusy(onCancel)}
              title="還原此小節本次的修改並關閉編輯"
            >
              取消
            </button>
          )}
          <button type="button" className="btn-teal-sm" onClick={onDone}>
            <Check size={13} />
            完成
          </button>
        </div>
      </div>

      {/* Row 2: Compact Action Toolbar (複製 | 貼上 | > 重音 | () 鬼音 | ♪ 倚音 | || 隱藏) */}
      <div className="editor-action-bar">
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
          <Copy size={12} />
          <span>複製</span>
        </button>
        <button
          type="button"
          className={`ed-tool-btn ${copiedNotes ? 'ready' : ''}`}
          disabled={!copiedNotes || busy}
          onClick={handlePasteMeasure}
          title="貼上到此小節"
        >
          <ClipboardPaste size={12} />
          <span>貼上</span>
        </button>

        {!simpleMode && (
          <>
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
              <strong>(·)</strong>
              <span>鬼音</span>
            </button>
            <button
              type="button"
              className={`ed-tool-btn ${tool === 'flam' ? 'active' : ''}`}
              onClick={() => setTool((t) => (t === 'flam' ? 'normal' : 'flam'))}
              title="倚音（Flam）裝飾音"
            >
              <strong>♪</strong>
              <span>倚音</span>
            </button>
          </>
        )}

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
          title="隱藏選取的空白小節（按住 Shift 點選可多選）"
        >
          {measure.hidden ? <Eye size={12} /> : <EyeOff size={12} />}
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
            <Eye size={12} />
            <span>還原({hiddenCount})</span>
          </button>
        )}
        <button
          type="button"
          className="ed-tool-btn danger ed-trash-btn"
          onClick={() =>
            void runBusy(() => onEditOps([{ op: 'clear_measure', measure_index: measureIndex }]))
          }
          title="清空此小節音符"
          aria-label="清空此小節音符"
        >
          <Trash2 size={12} />
        </button>
      </div>

      {/* Optional compact AI Auto-Fill Confirmation Strip (only shown when unconfirmed auto_filled notes exist) */}
      {!simpleMode && autoFilledTotal > 0 && onConfirmAutoFilled && (
        <div className="autofill-confirm-bar">
          <span className="autofill-label">
            <span className="autofill-swatch" aria-hidden="true" />
            AI 補齊：本小節 <strong>{autoFilledInMeasure}</strong> 顆（全曲 {autoFilledTotal}）
          </span>
          <div className="autofill-actions">
            {autoFilledInMeasure > 0 && (
              <button
                type="button"
                className="af-btn primary"
                disabled={busy}
                onClick={() => void runBusy(() => onConfirmAutoFilled(measureIndex))}
              >
                確認本小節
              </button>
            )}
            <button
              type="button"
              className="af-btn"
              disabled={busy}
              onClick={() => void runBusy(() => onConfirmAutoFilled(undefined))}
            >
              全部確認
            </button>
            {autoFilledInMeasure > 0 && onClearAutoFilled && (
              <button
                type="button"
                className="af-btn danger"
                disabled={busy}
                onClick={() => void runBusy(() => onClearAutoFilled(measureIndex))}
              >
                清除補齊
              </button>
            )}
          </div>
        </div>
      )}

      {/* Pending cross-measure crescendo/diminuendo prompt */}
      {pendingWedge && (
        <div className="wedge-banner">
          <span>
            已設<strong>{pendingWedge.kind === 'crescendo' ? '漸強' : '漸弱'}</strong>起點（第{' '}
            {pendingWedge.startMeasure} 小節第 {pendingWedge.startBeat} 拍）— 請點選終點拍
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

      {/* Compact Right-Pane Step Grid */}
      <div className={`step-grid-wrap side-grid ${busy ? 'is-busy' : ''}`}>
        {/* 1. 力度 Row */}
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
                  style={{ flex: simpleMode ? 2 : SUBDIVISION_DENOM[subType] }}
                >
                  <button
                    type="button"
                    className={[
                      'meta-pill-btn',
                      'compact-meta',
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
                        ? '漸強<'
                        : dyn.kind === 'diminuendo'
                          ? '漸弱>'
                          : dyn.kind
                      : insideWedge
                        ? insideWedge === 'crescendo'
                          ? '…<'
                          : '…>'
                        : pendingWedge
                          ? `終點${beat}`
                          : '·'}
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

        {/* 2. 格線 Row */}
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
                      className={`meta-pill-btn compact-meta ${grid !== 'auto' ? 'has-val' : ''}`}
                      onClick={() => cycleBeatGrid(beat)}
                      title="點擊切換：16分 → 三連音 → 六連音 → 32分 → 自動"
                    >
                      {grid === 'auto' ? `${GRID_LABEL[subType]} ▾` : `${GRID_LABEL[grid]} ▾`}
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        </div>

        {/* 3. Sub-beat Ruler Row (1 e & a | 2 e & a | 3 e & a | 4 e & a) */}
        <div className="grid-meta-row subbeat-ruler-row" aria-hidden="true">
          <div className="row-head-label" />
          <div className="row-cells">
            {Array.from({ length: bpb }, (_, bi) => {
              const beat = bi + 1;
              const { subType } = getBeatSubType(beat);
              const labels = subBeatLabels(beat, subType, simpleMode);
              return (
                <div key={beat} className="beat-cells" style={{ flex: labels.length }}>
                  {labels.map((lbl, idx) => (
                    <span
                      key={idx}
                      className={`subbeat-tick ${idx === 0 ? 'is-beat-num' : ''}`}
                    >
                      {lbl}
                    </span>
                  ))}
                </div>
              );
            })}
          </div>
        </div>

        {/* 4. Drum Rows (Screenshot order: Crash, Hi-hat, Ride, Tom 1, Tom 2, 小鼓, 落地鼓, 大鼓) */}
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
                  className="voice-name-btn compact-voice"
                  onClick={() => {
                    onAudition(activeCls, 0.85);
                    if (swapChoices.length > 1) {
                      setVoiceMenuRow((prev) => (prev === rowCfg.row ? null : rowCfg.row));
                    }
                  }}
                  title={
                    swapChoices.length > 1
                      ? '點選鼓件名稱可試聽並切換其他鼓件'
                      : '點選鼓件名稱可試聽'
                  }
                >
                  <span className="voice-label">{DRUM_VOICE_LABELS[activeCls]}</span>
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
                          if (note.drum_class === 'hihat_open') badge = '⊗';
                          else if (note.drum_class === 'ride_bell') badge = '◆';
                          else if (note.flam) badge = 'f';
                          else if (note.drag) badge = 'd';
                          else if (note.roll > 0) badge = '/'.repeat(note.roll);
                          else if (note.ghost) badge = '◦';
                          else if (CYMBAL_BADGE_CLASSES.has(note.drum_class)) badge = '×';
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
                              note?.auto_filled ? 'auto-filled' : '',
                              note?.accent ? 'accent' : '',
                              note?.ghost ? 'ghost' : '',
                            ]
                              .filter(Boolean)
                              .join(' ')}
                            onClick={() => handleCellClick(rowCfg, beat, sub, subType)}
                            title={
                              note?.auto_filled
                                ? `${DRUM_VOICE_LABELS[note.drum_class]}（AI 補齊，尚未確認）· 第${beat}拍`
                                : simpleMode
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

        {/* Directly beneath grid: "+ 鼓件 (含踏鈸) ▾" matching screenshot */}
        {!simpleMode && (
          <div className="extra-voice-row">
            <div className="extra-voice-wrap">
              <button
                type="button"
                className={`extra-voice-link ${extraPickerOpen ? 'active' : ''}`}
                onClick={() => setExtraPickerOpen((v) => !v)}
              >
                <Plus size={12} />
                <span>鼓件（含踏鈸）▾</span>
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
          </div>
        )}
      </div>

      {/* Bottom Footer: 段落標記 | ↵ 換行 | 搖擺 / 重設簡化版 */}
      <div className="editor-footer side-footer">
        <input
          type="text"
          className="section-input"
          placeholder="段落標記"
          aria-label="段落標記"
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

        <button
          type="button"
          className={`ed-tool-btn ${hasBreak ? 'active' : ''}`}
          onClick={toggleLineBreak}
          title="從此小節開始強制換行"
        >
          <CornerDownLeft size={12} />
          <span>換行</span>
        </button>

        {simpleMode && onResetSimple ? (
          <button
            type="button"
            className="ed-tool-btn danger"
            disabled={busy}
            onClick={() => void runBusy(onResetSimple)}
            title="從正常版重新產生簡化版，清除目前對簡化版的所有修改"
          >
            <span>重設簡化版</span>
          </button>
        ) : (
          <label className="swing-select-wrap">
            <span>搖擺</span>
            <select
              className="meter-pill-select"
              value={swing}
              onChange={(e) => void runBusy(() => onSetSwing(e.target.value as SwingMode))}
            >
              <option value="off">自動 (無)</option>
              <option value="8th">8分</option>
              <option value="16th">16分</option>
            </select>
          </label>
        )}
      </div>
    </section>
  );
}
