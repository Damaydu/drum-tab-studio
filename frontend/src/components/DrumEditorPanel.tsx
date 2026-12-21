import { useMemo, useState } from 'react';
import {
  DRUM_ROWS,
  SUBDIVISION_DENOM,
  type DrumClass,
  type DrumNote,
  type DynamicMark,
  type MeasureData,
  type SubdivisionType,
  type SwingMode,
  type SyncMap,
} from '../types';

interface Props {
  syncMap: SyncMap;
  measureIndex: number;
  annotations: Record<string, string>;
  dynamics: DynamicMark[];
  lineBreaks: number[];
  swing: SwingMode;
  canUndo: boolean;
  canRedo: boolean;
  onUndo: () => Promise<void>;
  onRedo: () => Promise<void>;
  onSelectMeasure: (m: number) => void;
  onAudition: (cls: DrumClass, velocity?: number) => void;
  onEditOps: (ops: Record<string, unknown>[]) => Promise<void>;
  onSetMeter: (bpb: number, measureIdx?: number) => Promise<void>;
  onSetAnnotation: (measureIdx: number, text: string) => Promise<void>;
  onSetDynamics: (dynamics: DynamicMark[]) => Promise<void>;
  onSetSwing: (swing: SwingMode) => Promise<void>;
  onSetLineBreaks: (breaks: number[]) => Promise<void>;
}

type ToolMode = 'normal' | 'accent' | 'ghost' | 'flam' | 'roll1' | 'roll2' | 'roll3' | 'drag';

const SUB_CYCLE: SubdivisionType[] = ['straight', 'triplet', 'sextuplet', 'thirtysecond'];
const SUB_LABEL: Record<SubdivisionType, string> = {
  straight: '16分',
  triplet: '三連音',
  sextuplet: '六連音',
  thirtysecond: '32分',
};
const METERS = [2, 3, 4, 5, 6, 7, 12];
const DYNAMICS_KINDS: Array<DynamicMark['kind']> = [
  'pp',
  'p',
  'mp',
  'mf',
  'f',
  'ff',
  'crescendo',
  'diminuendo',
  'stop',
];

function baseVoice(cls: DrumClass): DrumClass {
  if (cls === 'hihat_open') return 'hihat';
  if (cls === 'ride_bell') return 'ride';
  if (cls === 'snare_rim') return 'snare';
  return cls;
}

export function DrumEditorPanel({
  syncMap,
  measureIndex,
  annotations,
  dynamics,
  lineBreaks,
  swing,
  canUndo,
  canRedo,
  onUndo,
  onRedo,
  onSelectMeasure,
  onAudition,
  onEditOps,
  onSetMeter,
  onSetAnnotation,
  onSetDynamics,
  onSetSwing,
  onSetLineBreaks,
}: Props) {
  const [tool, setTool] = useState<ToolMode>('normal');
  const [beatSubOverrides, setBeatSubOverrides] = useState<Record<string, SubdivisionType>>({});
  const [annInput, setAnnInput] = useState<string>(annotations[String(measureIndex)] || '');
  const [copiedNotes, setCopiedNotes] = useState<DrumNote[] | null>(null);
  const [busy, setBusy] = useState(false);

  const measure: MeasureData | undefined = useMemo(
    () => syncMap.measures.find((m) => m.measure_index === measureIndex),
    [syncMap, measureIndex],
  );

  const hiddenCount = useMemo(
    () => syncMap.measures.filter((m) => m.hidden).length,
    [syncMap],
  );

  // Sync annotation input when measure changes
  useMemo(() => {
    setAnnInput(annotations[String(measureIndex)] || '');
  }, [annotations, measureIndex]);

  if (!measure) return null;

  const bpb = measure.beats_per_bar || syncMap.beats_per_bar || 4;
  const hasBreak = lineBreaks.includes(measureIndex);
  const currentDyn = dynamics.find((d) => d.measure_index === measureIndex)?.kind ?? '';

  const getBeatSubType = (beat: number): SubdivisionType => {
    const key = `${measureIndex}:${beat}`;
    if (beatSubOverrides[key]) return beatSubOverrides[key];
    const noteInBeat = measure.notes.find(
      (n) => n.quantized_position.beat === beat && n.quantized_position.subdivision_type !== 'straight',
    );
    return noteInBeat?.quantized_position.subdivision_type ?? 'straight';
  };

  const findNote = (row: DrumClass, beat: number, sub: number, subType: SubdivisionType): DrumNote | undefined =>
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

  const handleCellClick = (rowCfg: (typeof DRUM_ROWS)[number], beat: number, sub: number, subType: SubdivisionType) => {
    const existing = findNote(rowCfg.row, beat, sub, subType);

    if (tool !== 'normal') {
      const cls = existing?.drum_class ?? rowCfg.row;
      onAudition(cls, tool === 'ghost' ? 0.25 : tool === 'accent' ? 1.0 : 0.78);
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
            ? existing?.roll === 1 ? 0 : 1
            : tool === 'roll2'
              ? existing?.roll === 2 ? 0 : 2
              : tool === 'roll3'
                ? existing?.roll === 3 ? 0 : 3
                : existing?.roll ?? 0,
        drag: tool === 'drag' ? !existing?.drag : Boolean(existing?.drag),
      };
      void runBusy(() => onEditOps([next]));
      return;
    }

    if (!existing) {
      onAudition(rowCfg.row, 0.8);
      void runBusy(() =>
        onEditOps([
          {
            op: 'set',
            measure_index: measureIndex,
            beat,
            subdivision: sub,
            subdivision_type: subType,
            drum_class: rowCfg.row,
          },
        ]),
      );
      return;
    }

    if (rowCfg.variants && rowCfg.variants.length > 1) {
      const idx = rowCfg.variants.findIndex(
        (v) => v.cls === existing.drum_class && Boolean(v.flam) === Boolean(existing.flam),
      );
      if (idx >= 0 && idx + 1 < rowCfg.variants.length) {
        const nextV = rowCfg.variants[idx + 1];
        onAudition(nextV.cls, 0.82);
        void runBusy(() =>
          onEditOps([
            {
              op: 'set',
              measure_index: measureIndex,
              beat,
              subdivision: sub,
              subdivision_type: subType,
              drum_class: nextV.cls,
              flam: Boolean(nextV.flam),
              ghost: existing.ghost,
              accent: existing.accent,
            },
          ]),
        );
        return;
      }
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

  const handleRowPattern = (row: DrumClass, pattern: 'all' | 'eighths' | 'downbeats' | 'upbeats' | 'clear') => {
    const ops: Record<string, unknown>[] = [];
    for (let beat = 1; beat <= bpb; beat++) {
      const st = getBeatSubType(beat);
      const count = SUBDIVISION_DENOM[st];
      for (let sub = 0; sub < count; sub++) {
        let on = false;
        if (pattern === 'all') on = true;
        else if (pattern === 'downbeats') on = sub === 0;
        else if (pattern === 'upbeats') on = count % 2 === 0 && sub === count / 2;
        else if (pattern === 'eighths') on = sub === 0 || (count % 2 === 0 && sub === count / 2);
        ops.push({
          op: on ? 'set' : 'delete',
          measure_index: measureIndex,
          beat,
          subdivision: sub,
          subdivision_type: st,
          drum_class: row,
        });
      }
    }
    if (pattern !== 'clear') onAudition(row, 0.78);
    void runBusy(() => onEditOps(ops));
  };

  const cycleBeatSub = (beat: number) => {
    const cur = getBeatSubType(beat);
    const next = SUB_CYCLE[(SUB_CYCLE.indexOf(cur) + 1) % SUB_CYCLE.length];
    setBeatSubOverrides((prev) => ({ ...prev, [`${measureIndex}:${beat}`]: next }));
  };

  const handleDynamicClick = (kind: DynamicMark['kind']) => {
    const others = dynamics.filter((d) => d.measure_index !== measureIndex);
    const next = currentDyn === kind ? others : [...others, { measure_index: measureIndex, kind }];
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
      const frac = (n.quantized_position.beat - 1 + n.quantized_position.subdivision / denom) / Math.max(bpb, 1);
      return {
        ...n,
        original_time_ms: Math.round((measure.start_ms + frac * span) * 10) / 10,
      };
    });
    void runBusy(() =>
      onEditOps([{ op: 'replace_measure', measure_index: measureIndex, notes: remapped }]),
    );
  };

  return (
    <section className="editor-panel no-print" aria-label="鼓譜編輯器">
      <div className="editor-header">
        <div className="editor-nav">
          <button
            type="button"
            className="btn-ghost"
            disabled={measureIndex <= 1}
            onClick={() => onSelectMeasure(Math.max(1, measureIndex - 1))}
          >
            ← 上一小節
          </button>
          <h3>
            編輯第 <span className="mono">{measureIndex}</span> / {syncMap.measures.length} 小節
            {measure.hidden && <span className="pill-warn">已隱藏</span>}
          </h3>
          <button
            type="button"
            className="btn-ghost"
            disabled={measureIndex >= syncMap.measures.length}
            onClick={() => onSelectMeasure(Math.min(syncMap.measures.length, measureIndex + 1))}
          >
            下一小節 →
          </button>
        </div>

        <div className="editor-actions">
          <button
            type="button"
            className="btn-chip"
            disabled={!canUndo || busy}
            onClick={() => void runBusy(onUndo)}
            title="復原 (Ctrl+Z)"
          >
            ↩ 復原
          </button>
          <button
            type="button"
            className="btn-chip"
            disabled={!canRedo || busy}
            onClick={() => void runBusy(onRedo)}
            title="重做 (Ctrl+Shift+Z)"
          >
            ↪ 重做
          </button>
          <button
            type="button"
            className="btn-chip"
            onClick={() => setCopiedNotes(measure.notes.map((n) => ({ ...n, quantized_position: { ...n.quantized_position } })))}
            title="複製本小節全部鼓點"
          >
            複製小節
          </button>
          <button
            type="button"
            className={`btn-chip ${copiedNotes ? 'active' : ''}`}
            disabled={!copiedNotes || busy}
            onClick={handlePasteMeasure}
            title="貼上覆蓋本小節"
          >
            貼上 ({copiedNotes?.length ?? 0})
          </button>
          <button
            type="button"
            className={`btn-chip ${hasBreak ? 'active' : ''}`}
            onClick={toggleLineBreak}
            title="在此小節開頭強制換行"
          >
            強制換行
          </button>
          <button
            type="button"
            className="btn-chip"
            onClick={() =>
              void runBusy(() =>
                onEditOps([
                  {
                    op: measure.hidden ? 'unhide_measures' : 'hide_measures',
                    measure_indices: [measureIndex],
                  },
                ]),
              )
            }
          >
            {measure.hidden ? '還原此小節' : '隱藏空白小節'}
          </button>
          {hiddenCount > 0 && (
            <button
              type="button"
              className="btn-chip"
              onClick={() => void runBusy(() => onEditOps([{ op: 'unhide_measures' }]))}
            >
              還原全部 ({hiddenCount})
            </button>
          )}
          <button
            type="button"
            className="btn-chip danger"
            onClick={() => void runBusy(() => onEditOps([{ op: 'clear_measure', measure_index: measureIndex }]))}
          >
            清空本小節
          </button>
        </div>
      </div>

      {/* Tool & Measure Metadata Bar */}
      <div className="editor-toolbar">
        <div className="tool-group">
          <span className="tool-label">輸入記號</span>
          {(
            [
              ['normal', '標準／循環'],
              ['accent', '重音 >'],
              ['ghost', '鬼音 ( )'],
              ['flam', 'Flam'],
              ['roll1', 'Roll /'],
              ['roll2', 'Roll //'],
              ['roll3', 'Buzz ///'],
              ['drag', 'Drag'],
            ] as Array<[ToolMode, string]>
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              className={`btn-chip ${tool === id ? 'active' : ''}`}
              onClick={() => setTool(id)}
            >
              {label}
            </button>
          ))}
        </div>

        <div className="tool-group">
          <span className="tool-label">力度</span>
          {DYNAMICS_KINDS.map((k) => (
            <button
              key={k}
              type="button"
              className={`btn-chip mini ${currentDyn === k ? 'active' : ''}`}
              onClick={() => handleDynamicClick(k)}
            >
              {k === 'crescendo' ? '漸強 <' : k === 'diminuendo' ? '漸弱 >' : k === 'stop' ? '終止' : k}
            </button>
          ))}
        </div>

        <div className="tool-group">
          <span className="tool-label">段落</span>
          <input
            type="text"
            className="inline-input"
            placeholder="Intro / Verse / Chorus..."
            value={annInput}
            onChange={(e) => setAnnInput(e.target.value)}
            onBlur={() => void runBusy(() => onSetAnnotation(measureIndex, annInput))}
            onKeyDown={(e) => e.key === 'Enter' && void runBusy(() => onSetAnnotation(measureIndex, annInput))}
          />

          <span className="tool-label">拍號</span>
          <select
            className="inline-select"
            value={bpb}
            onChange={(e) => void runBusy(() => onSetMeter(Number(e.target.value), measureIndex))}
            aria-label="本小節拍號"
          >
            {METERS.map((m) => (
              <option key={m} value={m}>
                {m}/{[6, 7, 12].includes(m) ? 8 : 4}
              </option>
            ))}
          </select>

          <span className="tool-label">Swing</span>
          <select
            className="inline-select"
            value={swing}
            onChange={(e) => void runBusy(() => onSetSwing(e.target.value as SwingMode))}
            aria-label="Swing 搖擺"
          >
            <option value="off">直拍</option>
            <option value="8th">8分 Swing</option>
            <option value="16th">16分 Swing</option>
          </select>
        </div>
      </div>

      {/* Beat Grid Header with per-beat Subdivision Selector */}
      <div className={`step-grid-wrap ${busy ? 'is-busy' : ''}`}>
        <div className="grid-beat-headers">
          <div className="row-head-spacer">鼓件 / 快速填入</div>
          {Array.from({ length: bpb }, (_, bi) => {
            const beat = bi + 1;
            const st = getBeatSubType(beat);
            return (
              <div key={beat} className="beat-header-group" style={{ flex: SUBDIVISION_DENOM[st] }}>
                <span className="beat-title">第 {beat} 拍</span>
                <button
                  type="button"
                  className="sub-toggle"
                  onClick={() => cycleBeatSub(beat)}
                  title="點擊切換本拍格線：16分 → 三連音 → 六連音 → 32分"
                >
                  {SUB_LABEL[st]}
                </button>
              </div>
            );
          })}
        </div>

        {/* 8 Grouped Rows covering all 11 drum voices */}
        {DRUM_ROWS.map((rowCfg) => (
          <div key={rowCfg.row} className={`grid-row group-${rowCfg.group}`}>
            <div className="row-head">
              <button
                type="button"
                className="voice-audition"
                onClick={() => onAudition(rowCfg.row, 0.85)}
                title={`試聽 ${rowCfg.label}`}
              >
                <span className="voice-short">{rowCfg.short}</span>
                <span className="voice-name">{rowCfg.label}</span>
              </button>
              <div className="row-quick">
                <button type="button" onClick={() => handleRowPattern(rowCfg.row, 'eighths')} title="八分音符">8分</button>
                <button type="button" onClick={() => handleRowPattern(rowCfg.row, 'downbeats')} title="只開正拍">正</button>
                <button type="button" onClick={() => handleRowPattern(rowCfg.row, 'upbeats')} title="只開反拍">&amp;</button>
                <button type="button" onClick={() => handleRowPattern(rowCfg.row, 'all')} title="全開">全</button>
                <button type="button" onClick={() => handleRowPattern(rowCfg.row, 'clear')} title="清除此列">×</button>
              </div>
            </div>

            <div className="row-cells">
              {Array.from({ length: bpb }, (_, bi) => {
                const beat = bi + 1;
                const st = getBeatSubType(beat);
                const count = SUBDIVISION_DENOM[st];
                return (
                  <div key={beat} className="beat-cells" style={{ flex: count }}>
                    {Array.from({ length: count }, (_, sub) => {
                      const note = findNote(rowCfg.row, beat, sub, st);
                      let badge = '';
                      if (note) {
                        if (note.drum_class === 'hihat_open') badge = 'O';
                        else if (note.drum_class === 'ride_bell') badge = 'B';
                        else if (note.drum_class === 'snare_rim') badge = 'X';
                        else if (note.flam) badge = 'F';
                        else if (note.drag) badge = 'D';
                        else if (note.roll > 0) badge = '/'.repeat(note.roll);
                        else if (note.ghost) badge = '()';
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
                          onClick={() => handleCellClick(rowCfg, beat, sub, st)}
                          title={`${rowCfg.label} · 第${beat}拍 第${sub + 1}/${count}格`}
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
        ))}
      </div>
    </section>
  );
}
