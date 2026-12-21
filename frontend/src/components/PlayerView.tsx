import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  Download,
  Edit3,
  FileCode2,
  FileText,
  Gauge,
  HelpCircle,
  Moon,
  Music2,
  Pause,
  Play,
  Printer,
  Repeat,
  RotateCcw,
  Sliders,
  Sun,
  Video,
  Volume2,
  X,
} from 'lucide-react';
import { api } from '../api';
import { DrumSyncAudioEngine } from '../audio/audioEngine';
import { exportMusicXmlToPdf } from '../notation/pdfExport';
import { foldMusicXml } from '../notation/repeatFolder';
import type {
  DrumNote,
  DynamicMark,
  ExportFoldOptions,
  LoopRange,
  ScoreMixMode,
  Song,
  SwingMode,
  SyncMap,
} from '../types';
import { DrumEditorPanel } from './DrumEditorPanel';
import { ScoreViewer } from './ScoreViewer';
import { YouTubeSyncPane } from './YouTubeSyncPane';

interface Props {
  song: Song;
  theme: 'dark' | 'light';
  onToggleTheme: () => void;
  onBack: () => void;
  onSongUpdated: () => Promise<void>;
}

interface MeasureSnapshot {
  measureIndex: number;
  notes: DrumNote[];
}

function fmtTime(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${m}:${String(rem).padStart(2, '0')}`;
}

function balanceLabel(b: number): string {
  if (b === 0) return '原曲';
  if (b <= -0.98) return '去鼓伴奏';
  if (b >= 0.98) return '純鼓';
  if (b < 0) return `鼓 ${Math.round((1 + b) * 100)}%`;
  return `伴奏 ${Math.round((1 - b) * 100)}%`;
}

export function PlayerView({ song, theme, onToggleTheme, onBack, onSongUpdated }: Props) {
  const engineRef = useRef<DrumSyncAudioEngine | null>(null);
  const [syncMap, setSyncMap] = useState<SyncMap | null>(null);
  const [musicXml, setMusicXml] = useState<string>('');
  const [songMeta, setSongMeta] = useState<Song>(song);
  const [loading, setLoading] = useState<{ label: string; pct: number } | null>({
    label: '載入音軌與鼓譜…',
    pct: 10,
  });
  const [loadErr, setLoadErr] = useState<string | null>(null);

  const [playing, setPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(song.duration_ms / 1000);
  const [rate, setRate] = useState(1.0);
  const [balance, setBalance] = useState(0.0);
  const [scoreMix, setScoreMix] = useState<ScoreMixMode>('off');
  const [scoreBalance, setScoreBalance] = useState(0.0);
  const [metronome, setMetronome] = useState(false);
  const [clickVol, setClickVol] = useState(0.55);
  const [clickSub, setClickSub] = useState<1 | 2>(1);
  const [volume, setVolume] = useState(1.0);
  const [loop, setLoop] = useState<LoopRange | null>(null);
  const [syncOffsetMs, setSyncOffsetMs] = useState<number>(() => {
    const raw = Number(localStorage.getItem('drumsync_bt_offset_ms') || '0');
    return Number.isFinite(raw) ? Math.max(-300, Math.min(300, raw)) : 0;
  });

  const [editorOpen, setEditorOpen] = useState(false);
  const [selectedMeasure, setSelectedMeasure] = useState<number>(1);
  const [showVideo, setShowVideo] = useState(Boolean(song.youtube_id));
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const [zoom, setZoom] = useState(0.95);
  const [measuresPerLine, setMeasuresPerLine] = useState(4);
  const [bpmInput, setBpmInput] = useState<string>(String(Math.round(song.bpm)));
  const [undoStack, setUndoStack] = useState<MeasureSnapshot[]>([]);
  const [redoStack, setRedoStack] = useState<MeasureSnapshot[]>([]);

  const [foldOpts, setFoldOpts] = useState<ExportFoldOptions>(() => {
    try {
      const saved = JSON.parse(localStorage.getItem('drumsync_export_fold') || 'null');
      if (saved && typeof saved === 'object') {
        return {
          repeats: Boolean(saved.repeats),
          endings: Boolean(saved.endings),
          simile: Boolean(saved.simile),
        };
      }
    } catch {
      /* ignore */
    }
    return { repeats: false, endings: false, simile: false };
  });
  const [exportBusy, setExportBusy] = useState(false);

  // Initialize AudioEngine & load song assets
  useEffect(() => {
    let cancelled = false;
    const engine = new DrumSyncAudioEngine();
    engineRef.current = engine;
    engine.onEnded = () => {
      setPlaying(false);
      setCurrentTime(0);
    };

    const boot = async () => {
      try {
        setLoadErr(null);
        const [freshSong, sm, xml, dur] = await Promise.all([
          api.getSong(song.song_id),
          api.syncMap(song.song_id),
          api.musicXml(song.song_id),
          engine.loadSong(song.song_id, (label, pct) => {
            if (!cancelled) setLoading({ label, pct });
          }),
        ]);
        if (cancelled) return;
        engine.setSyncMap(sm);
        setSongMeta(freshSong);
        setSyncMap(sm);
        setMusicXml(xml);
        setBpmInput(String(Math.round(sm.bpm)));
        setDuration(dur || sm.duration_ms / 1000);
        setLoading(null);
      } catch (e) {
        if (!cancelled) {
          setLoadErr(e instanceof Error ? e.message : '載入失敗');
          setLoading(null);
        }
      }
    };
    void boot();

    return () => {
      cancelled = true;
      engine.dispose();
      engineRef.current = null;
    };
  }, [song.song_id]);

  // Smooth RAF playhead update
  useEffect(() => {
    let rafId = 0;
    const tick = () => {
      const eng = engineRef.current;
      if (eng) {
        setCurrentTime(eng.position());
        setPlaying(eng.playing);
      }
      rafId = window.requestAnimationFrame(tick);
    };
    rafId = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(rafId);
  }, []);

  const reloadScore = useCallback(async () => {
    const [freshSong, sm, xml] = await Promise.all([
      api.getSong(song.song_id),
      api.syncMap(song.song_id),
      api.musicXml(song.song_id),
    ]);
    setSongMeta(freshSong);
    setSyncMap(sm);
    setMusicXml(xml);
    setBpmInput(String(Math.round(sm.bpm)));
    engineRef.current?.setSyncMap(sm);
    await onSongUpdated();
  }, [song.song_id, onSongUpdated]);

  const togglePlay = useCallback(async () => {
    const eng = engineRef.current;
    if (!eng) return;
    if (eng.playing) {
      eng.pause();
      setPlaying(false);
    } else {
      await eng.play();
      setPlaying(true);
    }
  }, []);

  const handleCountInPlay = async () => {
    const eng = engineRef.current;
    if (!eng) return;
    if (eng.playing) eng.pause();
    await eng.playWithCountIn();
    setPlaying(true);
  };

  const setLoopMeasureBounds = useCallback(
    (startM: number, endM: number) => {
      if (!syncMap) return;
      const a = Math.min(startM, endM);
      const b = Math.max(startM, endM);
      const mA = syncMap.measures.find((m) => m.measure_index === a);
      const mB = syncMap.measures.find((m) => m.measure_index === b);
      if (!mA || !mB) return;
      const next: LoopRange = {
        startMeasure: a,
        endMeasure: b,
        startS: mA.start_ms / 1000,
        endS: mB.end_ms / 1000,
      };
      setLoop(next);
      engineRef.current?.setLoop(next);
    },
    [syncMap],
  );

  const handleSelectMeasure = useCallback(
    (mIdx: number, seek: boolean, shiftKey = false) => {
      if (shiftKey && syncMap) {
        setLoopMeasureBounds(selectedMeasure, mIdx);
        return;
      }
      setSelectedMeasure(mIdx);
      if (seek && syncMap) {
        const m = syncMap.measures.find((x) => x.measure_index === mIdx);
        if (m && engineRef.current) {
          engineRef.current.seek(m.start_ms / 1000);
          setCurrentTime(m.start_ms / 1000);
        }
      }
    },
    [syncMap, selectedMeasure, setLoopMeasureBounds],
  );

  const clearLoop = useCallback(() => {
    setLoop(null);
    engineRef.current?.setLoop(null);
  }, []);

  // Measure-level Undo / Redo
  const pushUndoSnapshot = useCallback(
    (mIdx: number) => {
      const m = syncMap?.measures.find((x) => x.measure_index === mIdx);
      if (!m) return;
      const clone = m.notes.map((n) => ({
        ...n,
        quantized_position: { ...n.quantized_position },
      }));
      setUndoStack((prev) => [...prev.slice(-29), { measureIndex: mIdx, notes: clone }]);
      setRedoStack([]);
    },
    [syncMap],
  );

  const handleUndo = useCallback(async () => {
    if (!undoStack.length || !syncMap) return;
    const snap = undoStack[undoStack.length - 1];
    const curM = syncMap.measures.find((m) => m.measure_index === snap.measureIndex);
    if (curM) {
      const curClone = curM.notes.map((n) => ({
        ...n,
        quantized_position: { ...n.quantized_position },
      }));
      setRedoStack((prev) => [...prev.slice(-29), { measureIndex: snap.measureIndex, notes: curClone }]);
    }
    setUndoStack((prev) => prev.slice(0, -1));
    await api.editNotes(song.song_id, [
      { op: 'replace_measure', measure_index: snap.measureIndex, notes: snap.notes },
    ]);
    await reloadScore();
  }, [undoStack, syncMap, song.song_id, reloadScore]);

  const handleRedo = useCallback(async () => {
    if (!redoStack.length || !syncMap) return;
    const snap = redoStack[redoStack.length - 1];
    const curM = syncMap.measures.find((m) => m.measure_index === snap.measureIndex);
    if (curM) {
      const curClone = curM.notes.map((n) => ({
        ...n,
        quantized_position: { ...n.quantized_position },
      }));
      setUndoStack((prev) => [...prev.slice(-29), { measureIndex: snap.measureIndex, notes: curClone }]);
    }
    setRedoStack((prev) => prev.slice(0, -1));
    await api.editNotes(song.song_id, [
      { op: 'replace_measure', measure_index: snap.measureIndex, notes: snap.notes },
    ]);
    await reloadScore();
  }, [redoStack, syncMap, song.song_id, reloadScore]);

  const handleEditOps = useCallback(
    async (ops: Record<string, unknown>[]) => {
      const firstMeasure = ops.find((o) => typeof o.measure_index === 'number')?.measure_index as
        | number
        | undefined;
      if (firstMeasure !== undefined) {
        pushUndoSnapshot(firstMeasure);
      }
      await api.editNotes(song.song_id, ops);
      await reloadScore();
    },
    [pushUndoSnapshot, song.song_id, reloadScore],
  );

  // Keyboard shortcuts: Space, ArrowLeft/Right, [, ], -, +, M, E, ?, Ctrl+Z / Ctrl+Shift+Z
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (
        e.target instanceof HTMLInputElement ||
        e.target instanceof HTMLTextAreaElement ||
        e.target instanceof HTMLSelectElement
      ) {
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        if (e.shiftKey) void handleRedo();
        else void handleUndo();
        return;
      }
      if (e.code === 'Space') {
        e.preventDefault();
        void togglePlay();
      } else if (e.key === 'e' || e.key === 'E') {
        setEditorOpen((v) => !v);
      } else if (e.key === '?') {
        setHelpOpen((v) => !v);
      } else if (e.key === 'Escape') {
        setHelpOpen(false);
      } else if (e.key === 'm' || e.key === 'M') {
        setMetronome((v) => {
          const next = !v;
          engineRef.current?.setMetronome(next);
          return next;
        });
      } else if (e.key === 'ArrowLeft' && syncMap) {
        handleSelectMeasure(Math.max(1, selectedMeasure - 1), true);
      } else if (e.key === 'ArrowRight' && syncMap) {
        handleSelectMeasure(Math.min(syncMap.measures.length, selectedMeasure + 1), true);
      } else if (e.key === '[') {
        setLoopMeasureBounds(selectedMeasure, loop?.endMeasure ?? selectedMeasure);
      } else if (e.key === ']') {
        setLoopMeasureBounds(loop?.startMeasure ?? selectedMeasure, selectedMeasure);
      } else if (e.key === '-' || e.key === '_') {
        const next = Math.max(0.5, Math.round((rate - 0.05) * 20) / 20);
        setRate(next);
        engineRef.current?.setRate(next);
      } else if (e.key === '=' || e.key === '+') {
        const next = Math.min(1.5, Math.round((rate + 0.05) * 20) / 20);
        setRate(next);
        engineRef.current?.setRate(next);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [
    togglePlay,
    syncMap,
    selectedMeasure,
    handleSelectMeasure,
    loop,
    setLoopMeasureBounds,
    rate,
    handleUndo,
    handleRedo,
  ]);

  const updateFold = (patch: Partial<ExportFoldOptions>) => {
    setFoldOpts((prev) => {
      const next = {
        ...prev,
        ...patch,
        endings: patch.repeats === false ? false : (patch.endings ?? prev.endings),
      };
      try {
        localStorage.setItem('drumsync_export_fold', JSON.stringify(next));
      } catch {
        /* ignore */
      }
      return next;
    });
  };

  const foldedPreview = useMemo(() => {
    if (!musicXml) return { xml: '', before: 0, after: 0 };
    if (!foldOpts.repeats && !foldOpts.simile) return { xml: musicXml, before: 0, after: 0 };
    return foldMusicXml(musicXml, foldOpts);
  }, [musicXml, foldOpts]);

  const handleExportPdf = async () => {
    setExportBusy(true);
    try {
      const xmlToUse = foldedPreview.xml || musicXml;
      await exportMusicXmlToPdf(xmlToUse, `${songMeta.title}.pdf`);
    } catch (e) {
      window.alert(e instanceof Error ? e.message : 'PDF 匯出失敗');
    } finally {
      setExportBusy(false);
    }
  };

  const handleExportMusicXml = () => {
    const xmlToUse = foldedPreview.xml || musicXml;
    const blob = new Blob([xmlToUse], { type: 'application/vnd.recordare.musicxml+xml' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${songMeta.title}.musicxml`;
    a.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const handleExportMidi = () => {
    const a = document.createElement('a');
    a.href = api.fileUrl(song.song_id, 'score.mid');
    a.download = `${songMeta.title}.mid`;
    a.click();
  };

  const applyBpm = async (val: number) => {
    const clamped = Math.max(30, Math.min(300, Math.round(val * 10) / 10));
    await api.setBpm(song.song_id, clamped);
    await reloadScore();
  };

  const updateSyncOffset = (ms: number) => {
    setSyncOffsetMs(ms);
    try {
      localStorage.setItem('drumsync_bt_offset_ms', String(ms));
    } catch {
      /* ignore */
    }
  };

  const getClock = useCallback(
    () => engineRef.current?.clock() ?? { playing: false, pos: 0, rate: 1, duration: 0 },
    [],
  );

  return (
    <div className="player-layout">
      {/* Print-only Header */}
      <div className="print-only-header">
        <h1>{songMeta.title}</h1>
        <p>
          BPM: {Math.round(syncMap?.bpm ?? songMeta.bpm)} · 拍號:{' '}
          {syncMap?.beats_per_bar ?? songMeta.beats_per_bar}/
          {[6, 7, 12].includes(syncMap?.beats_per_bar ?? songMeta.beats_per_bar) ? 8 : 4} ·{' '}
          {syncMap?.measures.length ?? songMeta.measures} 小節
        </p>
      </div>

      {/* Player Header */}
      <header className="topbar player-topbar no-print">
        <div className="player-head-left">
          <button type="button" className="icon-btn" onClick={onBack} title="返回曲庫">
            <ArrowLeft size={18} />
          </button>
          <div>
            <h1 className="player-title">{songMeta.title}</h1>
            <div className="player-sub">
              <span className="mono">{Math.round(syncMap?.bpm ?? songMeta.bpm)} BPM</span>
              <span>·</span>
              <span>
                {syncMap?.beats_per_bar ?? songMeta.beats_per_bar}/
                {[6, 7, 12].includes(syncMap?.beats_per_bar ?? songMeta.beats_per_bar) ? 8 : 4}
              </span>
              <span>·</span>
              <span>{syncMap?.measures.length ?? songMeta.measures} 小節</span>
              <span>·</span>
              <span className="tag">{songMeta.engine}</span>
            </div>
          </div>
        </div>

        <div className="player-head-right">
          {songMeta.youtube_id && (
            <button
              type="button"
              className={`btn-chip ${showVideo ? 'active' : ''}`}
              onClick={() => setShowVideo((v) => !v)}
            >
              <Video size={15} />
              YouTube 影片
            </button>
          )}
          <button
            type="button"
            className={`btn-chip ${editorOpen ? 'active' : ''}`}
            onClick={() => setEditorOpen((v) => !v)}
            title="快速鍵 E"
          >
            <Edit3 size={15} />
            {editorOpen ? '收合編輯' : '編輯鼓譜'}
          </button>
          <button
            type="button"
            className={`btn-chip ${drawerOpen ? 'active' : ''}`}
            onClick={() => setDrawerOpen((v) => !v)}
          >
            <Sliders size={15} />
            設定與匯出
          </button>
          <button
            type="button"
            className="icon-btn"
            onClick={() => setHelpOpen(true)}
            title="使用說明與快捷鍵 (?)"
          >
            <HelpCircle size={18} />
          </button>
          <button type="button" className="icon-btn" onClick={onToggleTheme} title="切換深淺色主題">
            {theme === 'dark' ? <Sun size={18} /> : <Moon size={18} />}
          </button>
        </div>
      </header>

      {/* Main Content Area */}
      <div className="player-content">
        <div className="player-stage">
          {loading && (
            <div className="loading-card no-print">
              <p>{loading.label}</p>
              <div className="progress-track">
                <div className="progress-fill" style={{ width: `${loading.pct}%` }} />
              </div>
            </div>
          )}

          {loadErr && (
            <div className="alert-error no-print" role="alert">
              {loadErr}
            </div>
          )}

          {songMeta.youtube_id && (
            <YouTubeSyncPane videoId={songMeta.youtube_id} getClock={getClock} visible={showVideo} />
          )}

          {syncMap && musicXml && (
            <ScoreViewer
              musicXml={musicXml}
              syncMap={syncMap}
              currentTimeS={currentTime}
              playing={playing}
              syncOffsetMs={syncOffsetMs}
              selectedMeasure={selectedMeasure}
              loopRange={loop}
              zoom={zoom}
              measuresPerLine={measuresPerLine}
              theme={theme}
              onSelectMeasure={handleSelectMeasure}
            />
          )}

          {editorOpen && syncMap && (
            <DrumEditorPanel
              syncMap={syncMap}
              measureIndex={selectedMeasure}
              annotations={songMeta.annotations}
              dynamics={songMeta.dynamics}
              lineBreaks={songMeta.line_breaks}
              swing={songMeta.swing}
              canUndo={undoStack.length > 0}
              canRedo={redoStack.length > 0}
              onUndo={handleUndo}
              onRedo={handleRedo}
              onSelectMeasure={(m) => handleSelectMeasure(m, true)}
              onAudition={(cls, vel) => void engineRef.current?.auditionVoice(cls, vel)}
              onEditOps={handleEditOps}
              onSetMeter={async (bpb, mIdx) => {
                await api.setMeter(song.song_id, bpb, mIdx);
                await reloadScore();
              }}
              onSetAnnotation={async (mIdx, text) => {
                await api.setAnnotation(song.song_id, mIdx, text);
                await reloadScore();
              }}
              onSetDynamics={async (dyns: DynamicMark[]) => {
                await api.setDynamics(song.song_id, dyns);
                await reloadScore();
              }}
              onSetSwing={async (sw: SwingMode) => {
                await api.setSwing(song.song_id, sw);
                await reloadScore();
              }}
              onSetLineBreaks={async (br) => {
                await api.setLineBreaks(song.song_id, br);
                await reloadScore();
              }}
            />
          )}
        </div>

        {/* Settings & Export Side Drawer */}
        {drawerOpen && (
          <aside className="side-drawer no-print">
            <div className="drawer-head">
              <h2>譜面設定與匯出</h2>
              <button type="button" className="icon-btn" onClick={() => setDrawerOpen(false)}>
                <X size={16} />
              </button>
            </div>

            <div className="drawer-group">
              <h3>版面與拍速</h3>
              <label className="field-row">
                <span>譜面縮放 ({Math.round(zoom * 100)}%)</span>
                <input
                  type="range"
                  min={0.65}
                  max={1.45}
                  step={0.05}
                  value={zoom}
                  onChange={(e) => setZoom(Number(e.target.value))}
                />
              </label>
              <label className="field-row">
                <span>每行小節數</span>
                <select
                  className="inline-select"
                  value={measuresPerLine}
                  onChange={(e) => setMeasuresPerLine(Number(e.target.value))}
                >
                  {[2, 3, 4, 6, 8].map((n) => (
                    <option key={n} value={n}>
                      {n} 小節／行
                    </option>
                  ))}
                </select>
              </label>
              <label className="field-row">
                <span>整首拍號</span>
                <select
                  className="inline-select"
                  value={syncMap?.beats_per_bar ?? 4}
                  onChange={async (e) => {
                    await api.setMeter(song.song_id, Number(e.target.value));
                    await reloadScore();
                  }}
                >
                  {[2, 3, 4, 5, 6, 7, 12].map((b) => (
                    <option key={b} value={b}>
                      {b}/{[6, 7, 12].includes(b) ? 8 : 4}
                    </option>
                  ))}
                </select>
              </label>
              <div className="field-row">
                <span>BPM 校準</span>
                <div className="bpm-row">
                  <button
                    type="button"
                    className="btn-chip mini"
                    onClick={() => void applyBpm((syncMap?.bpm ?? 120) / 2)}
                  >
                    ÷2
                  </button>
                  <input
                    type="number"
                    className="bpm-input mono"
                    min={30}
                    max={300}
                    value={bpmInput}
                    onChange={(e) => setBpmInput(e.target.value)}
                    onBlur={() => {
                      const v = Number(bpmInput);
                      if (Number.isFinite(v) && v >= 30 && v <= 300) void applyBpm(v);
                    }}
                  />
                  <button
                    type="button"
                    className="btn-chip mini"
                    onClick={() => void applyBpm((syncMap?.bpm ?? 120) * 2)}
                  >
                    ×2
                  </button>
                </div>
              </div>
            </div>

            <div className="drawer-group">
              <h3>節拍器與藍牙影音延遲補償</h3>
              <label className="field-row">
                <span>節拍器音量 ({Math.round(clickVol * 100)}%)</span>
                <input
                  type="range"
                  min={0}
                  max={1}
                  step={0.05}
                  value={clickVol}
                  onChange={(e) => {
                    const v = Number(e.target.value);
                    setClickVol(v);
                    engineRef.current?.setClickVolume(v);
                  }}
                />
              </label>
              <div className="field-row">
                <span>節拍器細分</span>
                <div className="segmented">
                  <button
                    type="button"
                    className={clickSub === 1 ? 'active' : ''}
                    onClick={() => {
                      setClickSub(1);
                      engineRef.current?.setClickSubdivision(1);
                    }}
                  >
                    4分拍
                  </button>
                  <button
                    type="button"
                    className={clickSub === 2 ? 'active' : ''}
                    onClick={() => {
                      setClickSub(2);
                      engineRef.current?.setClickSubdivision(2);
                    }}
                  >
                    8分拍
                  </button>
                </div>
              </div>
              <label className="field-row">
                <span>
                  藍牙補償 <strong className="mono">{syncOffsetMs >= 0 ? `+${syncOffsetMs}` : syncOffsetMs} ms</strong>
                </span>
                <input
                  type="range"
                  min={-300}
                  max={300}
                  step={10}
                  value={syncOffsetMs}
                  onChange={(e) => updateSyncOffset(Number(e.target.value))}
                />
              </label>
            </div>

            <div className="drawer-group">
              <h3>A–B 區間循環練習（亦可 Shift+點擊小節）</h3>
              <div className="loop-controls">
                <button
                  type="button"
                  className="btn-chip"
                  onClick={() => setLoopMeasureBounds(selectedMeasure, loop?.endMeasure ?? selectedMeasure)}
                >
                  設起點 A (小節 {selectedMeasure})
                </button>
                <button
                  type="button"
                  className="btn-chip"
                  onClick={() => setLoopMeasureBounds(loop?.startMeasure ?? selectedMeasure, selectedMeasure)}
                >
                  設終點 B (小節 {selectedMeasure})
                </button>
                {loop && (
                  <button type="button" className="btn-chip danger" onClick={clearLoop}>
                    清除循環 ({loop.startMeasure}–{loop.endMeasure})
                  </button>
                )}
              </div>
            </div>

            <div className="drawer-group">
              <h3>匯出反覆摺疊（精簡頁數）</h3>
              <label className="check-row">
                <input
                  type="checkbox"
                  checked={foldOpts.repeats}
                  onChange={(e) => updateFold({ repeats: e.target.checked })}
                />
                <span>反覆記號（2–8 小節重複段）</span>
              </label>
              <label className="check-row">
                <input
                  type="checkbox"
                  disabled={!foldOpts.repeats}
                  checked={foldOpts.endings}
                  onChange={(e) => updateFold({ endings: e.target.checked })}
                />
                <span>一二房（1st / 2nd Ending）</span>
              </label>
              <label className="check-row">
                <input
                  type="checkbox"
                  checked={foldOpts.simile}
                  onChange={(e) => updateFold({ simile: e.target.checked })}
                />
                <span>單小節反覆記號（% Simile）</span>
              </label>
              {(foldOpts.repeats || foldOpts.simile) && foldedPreview.before > 0 && (
                <p className="hint-text">
                  摺疊後：{foldedPreview.before} → {foldedPreview.after} 小節
                </p>
              )}
            </div>

            <div className="drawer-group">
              <h3>匯出與列印（無浮水印・本機無限）</h3>
              <div className="export-buttons">
                <button
                  type="button"
                  className="btn-primary"
                  disabled={exportBusy || !musicXml}
                  onClick={() => void handleExportPdf()}
                >
                  <FileText size={15} />
                  {exportBusy ? '產生向量 PDF 中…' : '匯出 A4 向量 PDF'}
                </button>
                <button type="button" className="btn-secondary" onClick={() => window.print()}>
                  <Printer size={15} />
                  直接列印譜面（A4）
                </button>
                <button type="button" className="btn-secondary" onClick={handleExportMusicXml}>
                  <FileCode2 size={15} />
                  匯出 MusicXML（MuseScore / GP）
                </button>
                <button type="button" className="btn-secondary" onClick={handleExportMidi}>
                  <Download size={15} />
                  匯出 MIDI（DAW Channel 10）
                </button>
              </div>
            </div>
          </aside>
        )}
      </div>

      {/* Shortcuts & Help Modal */}
      {helpOpen && (
        <div className="modal-backdrop no-print" onClick={() => setHelpOpen(false)}>
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div className="drawer-head">
              <h2>使用說明與鍵盤快捷鍵</h2>
              <button type="button" className="icon-btn" onClick={() => setHelpOpen(false)}>
                <X size={16} />
              </button>
            </div>
            <div className="shortcuts-grid">
              <div><kbd>Space</kbd><span>播放／暫停</span></div>
              <div><kbd>←</kbd> / <kbd>→</kbd><span>切換上／下一小節</span></div>
              <div><kbd>[</kbd> / <kbd>]</kbd><span>設定 A–B 循環起訖點</span></div>
              <div><kbd>Shift + 點擊小節</kbd><span>快速框選 A–B 循環區間</span></div>
              <div><kbd>-</kbd> / <kbd>+</kbd><span>微調速度（50%–150%，不變調）</span></div>
              <div><kbd>M</kbd><span>開關節拍器</span></div>
              <div><kbd>E</kbd><span>展開／收合 11 鼓件編輯器</span></div>
              <div><kbd>Ctrl+Z</kbd> / <kbd>Ctrl+Shift+Z</kbd><span>編輯器復原／重做</span></div>
              <div><kbd>?</kbd><span>開啟／關閉本說明</span></div>
            </div>
            <p className="hint-text">
              提示：直接點擊譜面任意小節即可跳轉並選取編輯；編輯器中點擊同一格可循環切換變體（Hi-Hat 閉合↔開放、Ride↔Bell、Snare↔Rim↔Flam）。
            </p>
          </div>
        </div>
      )}

      {/* Sticky Studio Practice Control Deck */}
      <footer className="transport-deck no-print">
        <div className="scrubber-row">
          <span className="time-label mono">{fmtTime(currentTime)}</span>
          <input
            type="range"
            className="scrubber"
            min={0}
            max={Math.max(duration, 0.1)}
            step={0.05}
            value={Math.min(currentTime, duration)}
            onChange={(e) => {
              const s = Number(e.target.value);
              engineRef.current?.seek(s);
              setCurrentTime(s);
            }}
            aria-label="播放進度條"
          />
          <span className="time-label mono">{fmtTime(duration)}</span>
        </div>

        <div className="controls-row">
          <div className="ctrl-cluster">
            <button
              type="button"
              className="play-btn"
              onClick={() => void togglePlay()}
              title="播放／暫停 (Space)"
            >
              {playing ? <Pause size={20} /> : <Play size={20} fill="currentColor" />}
            </button>
            <button
              type="button"
              className="btn-chip"
              onClick={() => void handleCountInPlay()}
              title="先打一小節預備拍再播放"
            >
              預備拍
            </button>
            <button
              type="button"
              className="icon-btn"
              onClick={() => {
                engineRef.current?.stop();
                setPlaying(false);
                setCurrentTime(0);
              }}
              title="回到開頭"
            >
              <RotateCcw size={16} />
            </button>
          </div>

          <div className="ctrl-cluster mixer-cluster">
            <span className="ctrl-label">
              分軌混音 <strong className="accent-text">{balanceLabel(balance)}</strong>
            </span>
            <div className="slider-with-ends">
              <button
                type="button"
                className="end-btn"
                onClick={() => {
                  setBalance(-1);
                  engineRef.current?.setBalance(-1);
                }}
              >
                去鼓伴奏
              </button>
              <input
                type="range"
                min={-1}
                max={1}
                step={0.02}
                value={balance}
                onChange={(e) => {
                  const v = Number(e.target.value);
                  setBalance(v);
                  engineRef.current?.setBalance(v);
                }}
                aria-label="去鼓伴奏與純鼓混音平衡"
              />
              <button
                type="button"
                className="end-btn"
                onClick={() => {
                  setBalance(1);
                  engineRef.current?.setBalance(1);
                }}
              >
                純鼓
              </button>
            </div>
          </div>

          <div className="ctrl-cluster speed-cluster">
            <span className="ctrl-label">
              <Gauge size={13} /> <strong className="mono">{Math.round(rate * 100)}%</strong>
            </span>
            <input
              type="range"
              className="mini-slider"
              min={0.5}
              max={1.5}
              step={0.05}
              value={rate}
              onChange={(e) => {
                const v = Number(e.target.value);
                setRate(v);
                engineRef.current?.setRate(v);
              }}
              aria-label="變速不變調微調"
            />
            <div className="speed-chips">
              {[0.5, 0.75, 0.85, 1.0, 1.25].map((r) => (
                <button
                  key={r}
                  type="button"
                  className={`btn-chip mini ${Math.abs(rate - r) < 0.01 ? 'active' : ''}`}
                  onClick={() => {
                    setRate(r);
                    engineRef.current?.setRate(r);
                  }}
                >
                  {r}×
                </button>
              ))}
            </div>
          </div>

          <div className="ctrl-cluster">
            <div className="segmented" title="使用內建 11 聲部鼓組合成器直接播放譜面">
              {(
                [
                  ['off', '原音'],
                  ['with_band', '譜＋伴奏'],
                  ['solo', '獨奏鼓譜'],
                ] as Array<[ScoreMixMode, string]>
              ).map(([m, label]) => (
                <button
                  key={m}
                  type="button"
                  className={scoreMix === m ? 'active' : ''}
                  onClick={() => {
                    setScoreMix(m);
                    engineRef.current?.setScoreMix(m);
                  }}
                >
                  {label}
                </button>
              ))}
            </div>

            {scoreMix === 'with_band' && (
              <input
                type="range"
                className="mini-slider"
                min={-1}
                max={1}
                step={0.05}
                value={scoreBalance}
                title="伴奏與合成鼓譜平衡"
                onChange={(e) => {
                  const v = Number(e.target.value);
                  setScoreBalance(v);
                  engineRef.current?.setScoreBalance(v);
                }}
              />
            )}

            <button
              type="button"
              className={`btn-chip ${metronome ? 'active' : ''}`}
              onClick={() => {
                const next = !metronome;
                setMetronome(next);
                engineRef.current?.setMetronome(next);
              }}
              title="節拍器 (M)"
            >
              <Music2 size={14} />
              節拍器
            </button>

            <button
              type="button"
              className={`btn-chip ${loop ? 'active' : ''}`}
              onClick={() => {
                if (loop) clearLoop();
                else
                  setLoopMeasureBounds(
                    selectedMeasure,
                    Math.min(syncMap?.measures.length ?? selectedMeasure, selectedMeasure + 1),
                  );
              }}
              title="循環練習 ([ / ])"
            >
              <Repeat size={14} />
              {loop ? `${loop.startMeasure}–${loop.endMeasure}` : '循環'}
            </button>

            <div className="vol-box">
              <Volume2 size={15} />
              <input
                type="range"
                className="mini-slider"
                min={0}
                max={1}
                step={0.02}
                value={volume}
                onChange={(e) => {
                  const v = Number(e.target.value);
                  setVolume(v);
                  engineRef.current?.setMasterVolume(v);
                }}
                aria-label="主音量"
              />
            </div>
          </div>
        </div>
      </footer>
    </div>
  );
}
