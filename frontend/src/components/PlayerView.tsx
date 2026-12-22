import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronLeft,
  Download,
  Edit3,
  FileCode2,
  FileText,
  HelpCircle,
  Maximize2,
  Minimize2,
  Moon,
  Pause,
  Play,
  RefreshCw,
  Repeat,
  Repeat1,
  RotateCcw,
  Settings,
  Sliders,
  Sparkles,
  Sun,
  Video,
  VideoOff,
  Volume2,
  X,
} from 'lucide-react';
import { api } from '../api';
import { DrumSyncAudioEngine } from '../audio/audioEngine';
import { prepareMusicXmlPdfBlob, triggerBlobDownload } from '../notation/pdfExport';
import { foldMusicXml } from '../notation/repeatFolder';
import type {
  ClickMode,
  DrumNote,
  DynamicMark,
  ExportFoldOptions,
  JobStatus,
  LoopRange,
  MergeReport,
  ScoreVariant,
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

interface ResumeState {
  measureIndex: number;
  timeS: number;
  rate: number;
}

function fmtTime(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${m}:${String(rem).padStart(2, '0')}`;
}

function balanceStatusText(balance: number, scoreDrums: boolean): string {
  if (scoreDrums) {
    if (balance >= 0.96) return '純譜面鼓';
    if (balance <= -0.96) return '去鼓伴奏';
    if (balance === 0) return '伴奏＋譜面';
    return balance < 0
      ? `譜面 ${Math.round((1 + balance) * 100)}%`
      : `伴奏 ${Math.round((1 - balance) * 100)}%`;
  }
  if (balance === 0) return '原曲';
  if (balance <= -0.96) return '去鼓伴奏';
  if (balance >= 0.96) return '純鼓';
  if (balance < 0) return `鼓 ${Math.round((1 + balance) * 100)}%`;
  return `伴奏 ${Math.round((1 - balance) * 100)}%`;
}

/* Crisp SVG icons for Quarter (♩), Eighth (♫), and Eighth Upbeat (𝄾♪) */
function QuarterNoteIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
      <ellipse cx="6.2" cy="12" rx="3.1" ry="2.2" transform="rotate(-18 6.2 12)" />
      <rect x="8.3" y="2.2" width="1.5" height="9.6" rx="0.6" />
    </svg>
  );
}

function EighthPairIcon() {
  return (
    <svg width="15" height="14" viewBox="0 0 18 16" fill="currentColor" aria-hidden="true">
      <ellipse cx="4.4" cy="12.4" rx="2.5" ry="1.8" transform="rotate(-18 4.4 12.4)" />
      <ellipse cx="12.6" cy="12.4" rx="2.5" ry="1.8" transform="rotate(-18 12.6 12.4)" />
      <rect x="6.1" y="3" width="1.4" height="9.2" />
      <rect x="14.3" y="3" width="1.4" height="9.2" />
      <rect x="6.1" y="2.6" width="9.6" height="2.2" rx="0.5" />
    </svg>
  );
}

function EighthUpbeatIcon() {
  return (
    <svg width="16" height="14" viewBox="0 0 18 16" fill="currentColor" aria-hidden="true">
      {/* Eighth rest on the left */}
      <circle cx="4.2" cy="5.8" r="1.2" />
      <path d="M4.8 6.6 L7.0 5.4 L5.0 12.2" stroke="currentColor" strokeWidth="1.35" fill="none" strokeLinecap="round" />
      {/* Eighth note on the right */}
      <ellipse cx="11.5" cy="12.2" rx="2.4" ry="1.75" transform="rotate(-18 11.5 12.2)" />
      <rect x="13.2" y="2.6" width="1.35" height="9.4" />
      <path d="M14.3 2.8 C16.3 4.0, 16.5 6.4, 15.0 8.0" stroke="currentColor" strokeWidth="1.4" fill="none" strokeLinecap="round" />
    </svg>
  );
}

export function PlayerView({ song, theme, onToggleTheme, onBack, onSongUpdated }: Props) {
  const engineRef = useRef<DrumSyncAudioEngine | null>(null);
  const [syncMap, setSyncMap] = useState<SyncMap | null>(null);
  const [musicXml, setMusicXml] = useState<string>('');
  const [songMeta, setSongMeta] = useState<Song>(song);
  const [variant, setVariant] = useState<ScoreVariant>('normal');
  const [simpleBusy, setSimpleBusy] = useState(false);
  const [simpleMeta, setSimpleMeta] = useState<{
    annotations: Record<string, string>;
    dynamics: DynamicMark[];
    line_breaks: number[];
  } | null>(null);
  const [loading, setLoading] = useState<{ label: string; pct: number } | null>({
    label: '載入音軌與鼓譜…',
    pct: 10,
  });
  const [loadErr, setLoadErr] = useState<string | null>(null);

  // Playback state
  const [playing, setPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(song.duration_ms / 1000);
  const [rate, setRate] = useState(1.0);
  const [editingRate, setEditingRate] = useState(false);
  const [rateDraft, setRateDraft] = useState('100');
  const [repeatSong, setRepeatSong] = useState(false);
  const [balance, setBalance] = useState(0.0);
  const [scoreDrums, setScoreDrums] = useState(false);
  const [metronome, setMetronome] = useState(false);
  const [clickMode, setClickMode] = useState<ClickMode>('quarter');
  const [countIn, setCountIn] = useState(false);
  const [clickVol, setClickVol] = useState(0.55);
  const [volume, setVolume] = useState(1.0);
  const [syncOffsetMs, setSyncOffsetMs] = useState<number>(() => {
    const raw = Number(localStorage.getItem('drumsync_bt_offset_ms') || '0');
    return Number.isFinite(raw) ? Math.max(-300, Math.min(300, raw)) : 0;
  });

  // A-B loop 2-step selection state
  const [loop, setLoop] = useState<LoopRange | null>(null);
  const [abMode, setAbMode] = useState<'idle' | 'pick_start' | 'pick_end'>('idle');
  const [abStartMeasure, setAbStartMeasure] = useState<number | null>(null);

  // Resume practice banner
  const [resumeBanner, setResumeBanner] = useState<ResumeState | null>(null);

  // UI modes & drawers
  const [editorOpen, setEditorOpen] = useState(false);
  const [editorWidth, setEditorWidth] = useState<number>(() => {
    const raw = Number(localStorage.getItem('drumsync_editor_width') || '440');
    return Number.isFinite(raw) ? Math.max(340, Math.min(640, Math.round(raw))) : 440;
  });
  const [resizingEditor, setResizingEditor] = useState(false);
  const measureEntrySnapRef = useRef<MeasureSnapshot | null>(null);
  const measureDirtyRef = useRef<boolean>(false);
  const [selectedMeasure, setSelectedMeasure] = useState<number>(1);
  const [selectedRange, setSelectedRange] = useState<[number, number] | null>(null);
  const [showVideo, setShowVideo] = useState(false);
  const [fullscreenScore, setFullscreenScore] = useState(false);
  const [mobileSheetOpen, setMobileSheetOpen] = useState(false);
  const [mobileTab, setMobileTab] = useState<'play' | 'metronome' | 'source'>('play');
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);

  // Score layout settings
  const [zoom, setZoom] = useState(0.95);
  const [measuresPerLine, setMeasuresPerLine] = useState(4);
  const [bpmInput, setBpmInput] = useState<string>(String(Math.round(song.bpm)));
  const [undoStack, setUndoStack] = useState<MeasureSnapshot[]>([]);
  const [redoStack, setRedoStack] = useState<MeasureSnapshot[]>([]);

  // Two-step PDF export state
  const [pdfState, setPdfState] = useState<'idle' | 'preparing' | 'ready'>('idle');
  const [pdfBlob, setPdfBlob] = useState<Blob | null>(null);

  // Re-transcribe / meter-change confirmation & progress modal
  const [retransModal, setRetransModal] = useState<{
    title: string;
    message: string;
    targetMeter?: number;
    hasEdits: boolean;
  } | null>(null);
  const [retransTempoMode, setRetransTempoMode] = useState<'auto' | 'ballad'>('auto');
  const [retransJob, setRetransJob] = useState<JobStatus | null>(null);
  const [mergeNotice, setMergeNotice] = useState<MergeReport | null>(null);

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

  // Invalidate prepared PDF whenever score XML or fold options change
  useEffect(() => {
    setPdfState('idle');
    setPdfBlob(null);
  }, [musicXml, foldOpts, measuresPerLine]);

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
        setVariant('normal');
        setSimpleMeta(null);
        setSimpleBusy(false);
        // Load score metadata & MusicXML immediately so sheet music renders without waiting on audio decode
        const [freshSong, sm, xml] = await Promise.all([
          api.getSong(song.song_id),
          api.syncMap(song.song_id, 'normal'),
          api.musicXml(song.song_id, 'normal'),
        ]);
        if (cancelled) return;
        engine.setSyncMap(sm);
        setSongMeta(freshSong);
        setSyncMap(sm);
        setMusicXml(xml);
        setBpmInput(String(Math.round(sm.bpm)));
        setDuration(sm.duration_ms / 1000);

        const dur = await engine.loadSong(song.song_id, (label, pct) => {
          if (!cancelled) setLoading({ label, pct });
        });
        if (cancelled) return;
        if (dur) setDuration(dur);
        setLoading(null);

        // Restore last practice position & speed from localStorage
        try {
          const raw = localStorage.getItem(`drumsync_resume_${song.song_id}`);
          if (raw) {
            const saved = JSON.parse(raw) as ResumeState;
            if (saved && (saved.measureIndex > 1 || Math.abs((saved.rate || 1) - 1) > 0.01)) {
              const clampedRate = Math.max(0.25, Math.min(2.0, saved.rate || 1));
              setRate(clampedRate);
              engine.setRate(clampedRate);
              setSelectedMeasure(saved.measureIndex || 1);
              engine.seek(saved.timeS || 0);
              setCurrentTime(saved.timeS || 0);
              setResumeBanner({
                measureIndex: saved.measureIndex || 1,
                timeS: saved.timeS || 0,
                rate: clampedRate,
              });
            }
          }
        } catch {
          /* ignore */
        }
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

  // Persist practice progress (measure + speed)
  const currentMeasureNumber = useMemo(() => {
    if (!syncMap) return 1;
    const ms = currentTime * 1000;
    const found = syncMap.measures.find((m) => ms >= m.start_ms && ms < m.end_ms);
    return found?.measure_index ?? selectedMeasure ?? 1;
  }, [syncMap, currentTime, selectedMeasure]);

  useEffect(() => {
    if (!syncMap || loading) return;
    if (currentMeasureNumber <= 1 && Math.abs(rate - 1) < 0.01 && currentTime < 1) return;
    const timer = window.setTimeout(() => {
      try {
        const payload: ResumeState = {
          measureIndex: currentMeasureNumber,
          timeS: Math.round(currentTime * 10) / 10,
          rate,
        };
        localStorage.setItem(`drumsync_resume_${song.song_id}`, JSON.stringify(payload));
      } catch {
        /* ignore */
      }
    }, 600);
    return () => window.clearTimeout(timer);
  }, [song.song_id, syncMap, loading, currentMeasureNumber, currentTime, rate]);

  const reloadScore = useCallback(
    async (targetVariant?: ScoreVariant) => {
      const v = targetVariant ?? variant;
      const [freshSong, sm, xml] = await Promise.all([
        api.getSong(song.song_id),
        api.syncMap(song.song_id, v),
        api.musicXml(song.song_id, v),
      ]);
      setSongMeta(freshSong);
      setSyncMap(sm);
      setMusicXml(xml);
      setBpmInput(String(Math.round(sm.bpm)));
      if (v === 'simple') {
        setSimpleMeta({
          annotations: sm.annotations ?? {},
          dynamics: sm.dynamics ?? [],
          line_breaks: sm.line_breaks ?? [],
        });
      }
      engineRef.current?.setSyncMap(sm);
      await onSongUpdated();
    },
    [song.song_id, variant, onSongUpdated],
  );

  // Poll re-transcription job triggered from PlayerView ("有新版辨識" or whole-song meter change)
  useEffect(() => {
    if (!retransJob || retransJob.status === 'completed' || retransJob.status === 'failed') return;
    const id = window.setInterval(async () => {
      try {
        const next = await api.jobStatus(retransJob.job_id);
        setRetransJob(next);
        if (next.status === 'completed') {
          setVariant('normal');
          setSimpleMeta(null);
          await reloadScore('normal');
          if (next.result && (next.result.conflicts?.length || next.result.kept_measures?.length)) {
            setMergeNotice(next.result);
          }
          window.setTimeout(() => setRetransJob(null), 1200);
        } else if (next.status === 'failed') {
          window.alert(next.error || '重新轉譜失敗');
          setRetransJob(null);
        }
      } catch {
        /* retry */
      }
    }, 850);
    return () => window.clearInterval(id);
  }, [retransJob, reloadScore]);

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

  const applyRate = useCallback((nextRate: number) => {
    const clamped = Math.max(0.25, Math.min(2.0, Math.round(nextRate * 100) / 100));
    setRate(clamped);
    engineRef.current?.setRate(clamped);
  }, []);

  const commitRateInput = () => {
    const pct = Number(rateDraft);
    if (Number.isFinite(pct) && pct >= 25 && pct <= 200) {
      applyRate(pct / 100);
    }
    setEditingRate(false);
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

  const clearLoop = useCallback(() => {
    setLoop(null);
    setAbMode('idle');
    setAbStartMeasure(null);
    engineRef.current?.setLoop(null);
  }, []);

  const handleToggleSimpleMode = useCallback(async () => {
    if (simpleBusy) return;
    const nextVariant: ScoreVariant = variant === 'simple' ? 'normal' : 'simple';
    setSimpleBusy(true);
    try {
      if (nextVariant === 'simple') {
        const res = await api.simplifySong(song.song_id, false);
        const xml = await api.musicXml(song.song_id, 'simple');
        setVariant('simple');
        setSyncMap(res.sync_map);
        setMusicXml(xml);
        setBpmInput(String(Math.round(res.sync_map.bpm)));
        setSimpleMeta({
          annotations: res.annotations ?? res.sync_map.annotations ?? {},
          dynamics: res.dynamics ?? res.sync_map.dynamics ?? [],
          line_breaks: res.line_breaks ?? res.sync_map.line_breaks ?? [],
        });
        engineRef.current?.setSyncMap(res.sync_map);
        setSelectedMeasure((prev) =>
          Math.max(1, Math.min(res.sync_map.measures.length, prev)),
        );
      } else {
        const [freshSong, sm, xml] = await Promise.all([
          api.getSong(song.song_id),
          api.syncMap(song.song_id, 'normal'),
          api.musicXml(song.song_id, 'normal'),
        ]);
        setVariant('normal');
        setSongMeta(freshSong);
        setSyncMap(sm);
        setMusicXml(xml);
        setBpmInput(String(Math.round(sm.bpm)));
        engineRef.current?.setSyncMap(sm);
        setSelectedMeasure((prev) =>
          Math.max(1, Math.min(sm.measures.length, prev)),
        );
      }
      setUndoStack([]);
      setRedoStack([]);
      setSelectedRange(null);
      clearLoop();
    } catch (e) {
      window.alert(e instanceof Error ? e.message : '切換簡化版失敗');
    } finally {
      setSimpleBusy(false);
    }
  }, [simpleBusy, variant, song.song_id, clearLoop]);

  const handleResetSimplified = useCallback(async () => {
    if (
      !window.confirm(
        '確定要從正常版重新產生簡化版嗎？目前在簡化版上的所有手動修改、段落標記與換行都會被重設（正常版不受影響）。',
      )
    ) {
      return;
    }
    setSimpleBusy(true);
    try {
      const res = await api.simplifySong(song.song_id, true);
      const xml = await api.musicXml(song.song_id, 'simple');
      setSyncMap(res.sync_map);
      setMusicXml(xml);
      setBpmInput(String(Math.round(res.sync_map.bpm)));
      setSimpleMeta({
        annotations: res.annotations ?? {},
        dynamics: res.dynamics ?? [],
        line_breaks: res.line_breaks ?? [],
      });
      engineRef.current?.setSyncMap(res.sync_map);
      setSelectedMeasure((prev) =>
        Math.max(1, Math.min(res.sync_map.measures.length, prev)),
      );
      setUndoStack([]);
      setRedoStack([]);
      setSelectedRange(null);
    } catch (e) {
      window.alert(e instanceof Error ? e.message : '重設簡化版失敗');
    } finally {
      setSimpleBusy(false);
    }
  }, [song.song_id]);

  const handleToggleAbButton = () => {
    if (loop || abMode !== 'idle') {
      clearLoop();
    } else {
      setAbMode('pick_start');
      setAbStartMeasure(null);
    }
  };

  const handleSelectMeasure = useCallback(
    (mIdx: number, seek: boolean, shiftKey = false) => {
      // 1. A-B loop 2-click selection mode
      if (abMode === 'pick_start') {
        setAbStartMeasure(mIdx);
        setAbMode('pick_end');
        setSelectedMeasure(mIdx);
        return;
      }
      if (abMode === 'pick_end' && abStartMeasure !== null) {
        setLoopMeasureBounds(abStartMeasure, mIdx);
        setAbMode('idle');
        setAbStartMeasure(null);
        return;
      }

      // 2. Editor multi-measure selection (Shift+Click or continuing long-press)
      if (editorOpen && (shiftKey || (selectedRange && selectedRange[0] === selectedRange[1]))) {
        const anchor = selectedRange ? selectedRange[0] : selectedMeasure;
        setSelectedRange([Math.min(anchor, mIdx), Math.max(anchor, mIdx)]);
        setSelectedMeasure(mIdx);
        return;
      }

      if (editorOpen) {
        setSelectedRange(null);
      } else if (shiftKey && syncMap) {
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
    [abMode, abStartMeasure, editorOpen, selectedRange, selectedMeasure, syncMap, setLoopMeasureBounds],
  );

  const handleLongPressMeasure = useCallback((mIdx: number) => {
    setSelectedMeasure(mIdx);
    setSelectedRange([mIdx, mIdx]);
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
    await api.editNotes(
      song.song_id,
      [{ op: 'replace_measure', measure_index: snap.measureIndex, notes: snap.notes }],
      variant,
    );
    await reloadScore(variant);
  }, [undoStack, syncMap, song.song_id, variant, reloadScore]);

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
    await api.editNotes(
      song.song_id,
      [{ op: 'replace_measure', measure_index: snap.measureIndex, notes: snap.notes }],
      variant,
    );
    await reloadScore(variant);
  }, [redoStack, syncMap, song.song_id, variant, reloadScore]);

  const snapKeyRef = useRef<string>('');
  useEffect(() => {
    if (!editorOpen || !syncMap) {
      if (!editorOpen) {
        snapKeyRef.current = '';
        measureEntrySnapRef.current = null;
        measureDirtyRef.current = false;
      }
      return;
    }
    const key = `${variant}:${selectedMeasure}`;
    if (snapKeyRef.current === key && measureEntrySnapRef.current) return;
    const m = syncMap.measures.find((x) => x.measure_index === selectedMeasure);
    if (!m) return;
    snapKeyRef.current = key;
    measureEntrySnapRef.current = {
      measureIndex: selectedMeasure,
      notes: m.notes.map((n) => ({
        ...n,
        quantized_position: { ...n.quantized_position },
      })),
    };
    measureDirtyRef.current = false;
  }, [editorOpen, selectedMeasure, variant, syncMap]);

  const handleEditOps = useCallback(
    async (ops: Record<string, unknown>[]) => {
      const firstMeasure = ops.find((o) => typeof o.measure_index === 'number')?.measure_index as
        | number
        | undefined;
      if (firstMeasure !== undefined) {
        pushUndoSnapshot(firstMeasure);
        if (firstMeasure === selectedMeasure) {
          measureDirtyRef.current = true;
        }
      }
      await api.editNotes(song.song_id, ops, variant);
      setSelectedRange(null);
      await reloadScore(variant);
    },
    [pushUndoSnapshot, selectedMeasure, song.song_id, variant, reloadScore],
  );

  const handleCancelEditor = useCallback(async () => {
    const snap = measureEntrySnapRef.current;
    if (measureDirtyRef.current && snap) {
      await api.editNotes(
        song.song_id,
        [{ op: 'replace_measure', measure_index: snap.measureIndex, notes: snap.notes }],
        variant,
      );
      await reloadScore(variant);
    }
    measureDirtyRef.current = false;
    setEditorOpen(false);
    setSelectedRange(null);
  }, [song.song_id, variant, reloadScore]);

  const startResizeEditor = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      e.preventDefault();
      const startX = e.clientX;
      const startW = editorWidth;
      setResizingEditor(true);
      let latestW = startW;

      const onMove = (ev: PointerEvent) => {
        const dx = startX - ev.clientX;
        const maxW = Math.min(640, Math.max(360, window.innerWidth - 360));
        latestW = Math.max(340, Math.min(maxW, Math.round(startW + dx)));
        setEditorWidth(latestW);
      };

      const onUp = () => {
        setResizingEditor(false);
        try {
          localStorage.setItem('drumsync_editor_width', String(latestW));
        } catch {
          /* ignore */
        }
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
      };

      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
    },
    [editorWidth],
  );

  // Keyboard shortcuts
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
        setSettingsOpen(false);
        setFullscreenScore(false);
        if (abMode !== 'idle') setAbMode('idle');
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
      } else if (e.key === '-' || e.key === '_') {
        applyRate(rate - 0.05);
      } else if (e.key === '=' || e.key === '+') {
        applyRate(rate + 0.05);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [
    togglePlay,
    syncMap,
    selectedMeasure,
    handleSelectMeasure,
    rate,
    applyRate,
    handleUndo,
    handleRedo,
    abMode,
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

  // Two-step PDF download per spec: click 1 prepares, click 2 downloads
  const exportTitle = variant === 'simple' ? `${songMeta.title} (簡化版)` : songMeta.title;

  const handlePdfButtonClick = async () => {
    if (pdfState === 'ready' && pdfBlob) {
      triggerBlobDownload(pdfBlob, `${exportTitle}.pdf`);
      return;
    }
    if (pdfState === 'preparing') return;
    setPdfState('preparing');
    try {
      const xmlToUse = foldedPreview.xml || musicXml;
      const blob = await prepareMusicXmlPdfBlob(xmlToUse, measuresPerLine);
      setPdfBlob(blob);
      setPdfState('ready');
    } catch (e) {
      setPdfState('idle');
      window.alert(e instanceof Error ? e.message : 'PDF 準備失敗');
    }
  };

  const handleExportMusicXml = () => {
    const xmlToUse = foldedPreview.xml || musicXml;
    const blob = new Blob([xmlToUse], { type: 'application/vnd.recordare.musicxml+xml' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${exportTitle}.musicxml`;
    a.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const handleExportMidi = () => {
    const a = document.createElement('a');
    a.href = api.fileUrl(song.song_id, variant === 'simple' ? 'score_simple.mid' : 'score.mid');
    a.download = `${exportTitle}.mid`;
    a.click();
  };

  const applyBpm = async (val: number) => {
    const clamped = Math.max(30, Math.min(300, Math.round(val * 10) / 10));
    await api.setBpm(song.song_id, clamped, variant);
    await reloadScore(variant);
  };

  const updateSyncOffset = (ms: number) => {
    setSyncOffsetMs(ms);
    try {
      localStorage.setItem('drumsync_bt_offset_ms', String(ms));
    } catch {
      /* ignore */
    }
  };

  const triggerReanalyse = async (preserveEdits: boolean, targetMeter?: number) => {
    setRetransModal(null);
    try {
      if (targetMeter !== undefined) {
        const res = await api.setMeter(song.song_id, targetMeter, undefined, true, preserveEdits);
        if (res.reanalysing && res.job) {
          setRetransJob(res.job);
        } else {
          await reloadScore();
        }
      } else {
        const res = await api.reanalyseSong(
          song.song_id,
          'demucs',
          songMeta.beats_per_bar,
          preserveEdits,
          retransTempoMode,
        );
        setRetransJob(res.job);
      }
    } catch (e) {
      window.alert(e instanceof Error ? e.message : '重新轉譜失敗');
    }
  };

  const requestWholeSongMeterChange = (nextBpb: number) => {
    const hasEdits = (songMeta.edited_measures?.length ?? 0) > 0;
    setRetransTempoMode('auto');
    setRetransModal({
      title: `將整首拍號改為 ${nextBpb}/${[6, 7, 12].includes(nextBpb) ? 8 : 4}`,
      message: hasEdits
        ? `變更整首拍號後會重新轉譜。這首歌共有 ${songMeta.edited_measures?.length} 個手動編輯小節，要保留原本的修改嗎？`
        : '變更整首拍號後會重新對齊小節線並重新轉譜。確定要繼續嗎？',
      targetMeter: nextBpb,
      hasEdits,
    });
  };

  const requestNewVersionUpgrade = () => {
    const hasEdits = (songMeta.edited_measures?.length ?? 0) > 0;
    setRetransTempoMode('auto');
    setRetransModal({
      title: '更新為新版神經網路辨識',
      message: hasEdits
        ? `此歌曲已有 ${songMeta.edited_measures?.length} 個手動編輯過的小節。更新為新版辨識時，要保留這些小節的修改還是清除全部修改？`
        : '將使用 v3 新版神經網路（6 軌 DrumSep 分鼓、雙軌 ADTOF、連貫八分 Hi-Hat 與爵士鼓過門引擎）重新辨識此歌曲的鼓譜。',
      hasEdits,
    });
  };

  const getClock = useCallback(
    () => engineRef.current?.clock() ?? { playing: false, pos: 0, rate: 1, duration: 0 },
    [],
  );

  const effectiveBpm = Math.round((syncMap?.bpm ?? songMeta.bpm) * rate);
  const progressPct = duration > 0 ? Math.min(100, (currentTime / duration) * 100) : 0;

  return (
    <div
      className={[
        'player-layout',
        fullscreenScore ? 'is-fullscreen' : '',
        showVideo && songMeta.youtube_id ? 'has-video' : '',
      ]
        .filter(Boolean)
        .join(' ')}
    >
      {/* Print-only Header */}
      <div className="print-only-header">
        <h1>{exportTitle}</h1>
        <p>
          BPM: {Math.round(syncMap?.bpm ?? songMeta.bpm)} · 拍號:{' '}
          {variant === 'simple'
            ? '4/4'
            : `${syncMap?.beats_per_bar ?? songMeta.beats_per_bar}/${[6, 7, 12].includes(syncMap?.beats_per_bar ?? songMeta.beats_per_bar) ? 8 : 4}`}
        </p>
      </div>

      {/* Slim Top Navigation Bar (1:1 Screenshot — Share & Feedback hidden per user choice) */}
      {!fullscreenScore && (
        <header className="player-topbar no-print">
          <div className="player-head-left">
            <button type="button" className="back-link-btn" onClick={onBack}>
              <ChevronLeft size={16} />
              <span>曲庫</span>
            </button>
            <h1 className="player-title" title={songMeta.title}>
              {songMeta.title}
            </h1>
            <button
              type="button"
              className={`simplify-toggle-btn ${variant === 'simple' ? 'is-active' : ''}`}
              aria-pressed={variant === 'simple'}
              aria-busy={simpleBusy}
              disabled={simpleBusy || !syncMap}
              onClick={() => void handleToggleSimpleMode()}
              title={
                variant === 'simple'
                  ? '目前為獨立簡化版（固定 4/4、僅四分／八分音符），點一下切回正常版'
                  : '產生／切換至獨立簡化版（固定 4/4、僅四分／八分音符、不影響原譜）'
              }
            >
              <Sparkles size={13} aria-hidden="true" />
              <span>
                {simpleBusy
                  ? '產生中…'
                  : variant === 'simple'
                    ? '簡化版 4/8分'
                    : '一鍵簡化'}
              </span>
            </button>
          </div>

          <div className="player-head-right">
            {songMeta.has_new_version && (
              <button
                type="button"
                className="top-pill-btn new-ver-btn"
                onClick={requestNewVersionUpgrade}
              >
                <RefreshCw size={13} />
                <span>有新版辨識</span>
              </button>
            )}
            <button
              type="button"
              className={`top-pill-btn ${editorOpen ? 'active-teal' : ''}`}
              onClick={() => {
                setEditorOpen((v) => !v);
                setSelectedRange(null);
              }}
              title="編輯鼓譜 (E)"
            >
              <Edit3 size={13} />
              <span>{editorOpen ? '完成' : '編輯'}</span>
            </button>
            {songMeta.youtube_id && (
              <button
                type="button"
                className={`top-pill-btn ${showVideo ? 'active-teal' : ''}`}
                onClick={() => setShowVideo((v) => !v)}
              >
                <Video size={13} />
                <span>影片</span>
              </button>
            )}
            <button
              type="button"
              className={`top-pill-btn ${loop || abMode !== 'idle' ? 'active-teal' : ''}`}
              onClick={handleToggleAbButton}
            >
              <Repeat size={13} />
              <span>
                {loop ? `A-B (${loop.startMeasure}-${loop.endMeasure})` : 'A-B 循環'}
              </span>
            </button>
            <button
              type="button"
              className="top-pill-btn"
              onClick={() => setHelpOpen(true)}
            >
              <HelpCircle size={13} />
              <span className="hide-xs">使用說明</span>
            </button>
            <button
              type="button"
              className={`top-pill-btn ${settingsOpen ? 'active-teal' : ''}`}
              onClick={() => setSettingsOpen((v) => !v)}
            >
              <Settings size={13} />
              <span className="hide-xs">設定</span>
            </button>
          </div>
        </header>
      )}

      {/* Resume Practice Banner (matches screenshot directly below topbar) */}
      {!fullscreenScore && resumeBanner && (
        <div className="resume-banner no-print">
          <span className="resume-text">
            已回到上次的練習：第 {resumeBanner.measureIndex} 小節、
            {Number(resumeBanner.rate.toFixed(2))} 倍速
          </span>
          <div className="resume-actions">
            <button
              type="button"
              className="btn-teal-sm"
              onClick={() => {
                setResumeBanner(null);
                void togglePlay();
              }}
            >
              <Play size={12} fill="currentColor" />
              繼續播放
            </button>
            <button
              type="button"
              className="resume-ghost-btn"
              onClick={() => {
                setResumeBanner(null);
                applyRate(1.0);
                engineRef.current?.seek(0);
                setCurrentTime(0);
                setSelectedMeasure(1);
                localStorage.removeItem(`drumsync_resume_${song.song_id}`);
              }}
            >
              從頭開始
            </button>
            <button
              type="button"
              className="resume-close-btn"
              onClick={() => setResumeBanner(null)}
              aria-label="關閉提示"
            >
              <X size={14} />
            </button>
          </div>
        </div>
      )}

      {/* Re-transcription Progress Banner */}
      {retransJob && (
        <div className="retrans-banner no-print">
          <span>
            重新轉譜中：{retransJob.stage}（{retransJob.progress}%）
          </span>
          <div className="progress-track mini">
            <div className="progress-fill" style={{ width: `${retransJob.progress}%` }} />
          </div>
        </div>
      )}

      {/* Main Content Stage: Desktop Split Pane (left scrolling score + teal resizer + right fixed editor); Mobile stacks cleanly */}
      <div
        className={[
          'player-content',
          editorOpen && !fullscreenScore ? 'is-editor-split' : '',
          resizingEditor ? 'is-resizing' : '',
        ]
          .filter(Boolean)
          .join(' ')}
      >
        <div className="score-scroll-pane">
          <div className={`player-stage ${showVideo && songMeta.youtube_id ? 'with-video' : ''}`}>
            {songMeta.youtube_id && showVideo && (
              <div className="video-column no-print">
                <YouTubeSyncPane videoId={songMeta.youtube_id} getClock={getClock} visible={showVideo} />
              </div>
            )}

            <div className="score-column">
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

              {syncMap && musicXml && (
                <ScoreViewer
                  musicXml={musicXml}
                  syncMap={syncMap}
                  currentTimeS={currentTime}
                  playing={playing}
                  syncOffsetMs={syncOffsetMs}
                  selectedMeasure={selectedMeasure}
                  selectedRange={selectedRange}
                  editorOpen={editorOpen}
                  abMode={abMode}
                  abStartMeasure={abStartMeasure}
                  loopRange={loop}
                  zoom={zoom}
                  measuresPerLine={measuresPerLine}
                  theme={theme}
                  onSelectMeasure={handleSelectMeasure}
                  onLongPressMeasure={handleLongPressMeasure}
                />
              )}
            </div>
          </div>
        </div>

        {editorOpen && syncMap && !fullscreenScore && (
          <>
            <div
              className="editor-resizer no-print"
              role="separator"
              aria-orientation="vertical"
              aria-label="調整編輯面板寬度"
              title="左右拖拉調整編輯面板寬度"
              onPointerDown={startResizeEditor}
            />
            <aside
              className="editor-side-pane no-print"
              style={{ '--editor-w': `${editorWidth}px` } as React.CSSProperties}
            >
              <DrumEditorPanel
                syncMap={syncMap}
                measureIndex={selectedMeasure}
                selectedRange={selectedRange}
                annotations={variant === 'simple' ? (simpleMeta?.annotations ?? {}) : songMeta.annotations}
                dynamics={variant === 'simple' ? (simpleMeta?.dynamics ?? []) : songMeta.dynamics}
                lineBreaks={variant === 'simple' ? (simpleMeta?.line_breaks ?? []) : songMeta.line_breaks}
                swing={variant === 'simple' ? 'off' : songMeta.swing}
                simpleMode={variant === 'simple'}
                onResetSimple={variant === 'simple' ? handleResetSimplified : undefined}
                onConfirmAutoFilled={async (mIdx) => {
                  await handleEditOps([
                    {
                      op: 'confirm_auto_filled',
                      ...(mIdx !== undefined ? { measure_index: mIdx } : {}),
                    },
                  ]);
                }}
                onClearAutoFilled={async (mIdx) => {
                  await handleEditOps([{ op: 'clear_auto_filled', measure_index: mIdx }]);
                }}
                canUndo={undoStack.length > 0}
                canRedo={redoStack.length > 0}
                onUndo={handleUndo}
                onRedo={handleRedo}
                onDone={() => {
                  setEditorOpen(false);
                  setSelectedRange(null);
                }}
                onCancel={handleCancelEditor}
                onSelectMeasure={(m) => handleSelectMeasure(m, true)}
                onAudition={(cls, vel) => void engineRef.current?.auditionVoice(cls, vel)}
                onEditOps={handleEditOps}
                onSetMeter={async (bpb, mIdx) => {
                  if (variant === 'simple') return;
                  await api.setMeter(song.song_id, bpb, mIdx);
                  await reloadScore('normal');
                }}
                onSetAnnotation={async (mIdx, text) => {
                  const res = await api.setAnnotation(song.song_id, mIdx, text, variant);
                  if (variant === 'simple') {
                    setSimpleMeta((prev) => ({
                      annotations: res.annotations,
                      dynamics: prev?.dynamics ?? [],
                      line_breaks: prev?.line_breaks ?? [],
                    }));
                  }
                  await reloadScore(variant);
                }}
                onSetDynamics={async (dyns: DynamicMark[]) => {
                  const res = await api.setDynamics(song.song_id, dyns, variant);
                  if (variant === 'simple') {
                    setSimpleMeta((prev) => ({
                      annotations: prev?.annotations ?? {},
                      dynamics: res.dynamics,
                      line_breaks: prev?.line_breaks ?? [],
                    }));
                  }
                  await reloadScore(variant);
                }}
                onSetSwing={async (sw: SwingMode) => {
                  await api.setSwing(song.song_id, variant === 'simple' ? 'off' : sw, variant);
                  await reloadScore(variant);
                }}
                onSetLineBreaks={async (br) => {
                  const res = await api.setLineBreaks(song.song_id, br, variant);
                  if (variant === 'simple') {
                    setSimpleMeta((prev) => ({
                      annotations: prev?.annotations ?? {},
                      dynamics: prev?.dynamics ?? [],
                      line_breaks: res.line_breaks,
                    }));
                  }
                  await reloadScore(variant);
                }}
              />
            </aside>
          </>
        )}

        {/* Fullscreen bottom-right collapsible video toggle (when YouTube song) */}
        {fullscreenScore && songMeta.youtube_id && (
          <button
            type="button"
            className="floating-video-toggle no-print"
            onClick={() => setShowVideo((v) => !v)}
            title={showVideo ? '收起影片' : '展開影片'}
          >
            {showVideo ? <VideoOff size={18} /> : <Video size={18} />}
          </button>
        )}

        {/* Settings Gear Side Drawer */}
        {settingsOpen && (
          <div className="drawer-backdrop no-print" onClick={() => setSettingsOpen(false)}>
            <aside className="side-drawer" onClick={(e) => e.stopPropagation()}>
              <div className="drawer-head">
                <h2>設定與匯出</h2>
                <button type="button" className="ed-icon-btn" onClick={() => setSettingsOpen(false)}>
                  <X size={16} />
                </button>
              </div>

              <div className="drawer-group">
                <h3>譜面顯示</h3>
                <label className="field-row">
                  <span>譜面大小（{Math.round(zoom * 100)}%）</span>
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
                <div className="field-row">
                  <span>外觀主題</span>
                  <button type="button" className="top-pill-btn" onClick={onToggleTheme}>
                    {theme === 'light' ? <Moon size={13} /> : <Sun size={13} />}
                    <span>{theme === 'light' ? '切換深色模式' : '切換淺色紙本'}</span>
                  </button>
                </div>
              </div>

              <div className="drawer-group">
                <h3>拍號、拍速與節拍器</h3>
                <label className="field-row">
                  <span>整首拍號</span>
                  {variant === 'simple' ? (
                    <span className="meter-pill-static" title="簡化版固定為 4/4 拍">
                      4/4（簡化版固定）
                    </span>
                  ) : (
                    <select
                      className="inline-select"
                      value={syncMap?.beats_per_bar ?? 4}
                      onChange={(e) => requestWholeSongMeterChange(Number(e.target.value))}
                    >
                      {[2, 3, 4, 5, 6, 7, 12].map((b) => (
                        <option key={b} value={b}>
                          {b}/{[6, 7, 12].includes(b) ? 8 : 4}
                        </option>
                      ))}
                    </select>
                  )}
                </label>
                <div className="field-row">
                  <span>BPM 校準</span>
                  <div className="bpm-row">
                    <button
                      type="button"
                      className="ed-tool-btn"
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
                      className="ed-tool-btn"
                      onClick={() => void applyBpm((syncMap?.bpm ?? 120) * 2)}
                    >
                      ×2
                    </button>
                  </div>
                </div>
                <label className="field-row">
                  <span>節拍器音量（{Math.round(clickVol * 100)}%）</span>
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
                <label className="field-row">
                  <span>
                    藍牙延遲補償 <strong className="mono">{syncOffsetMs >= 0 ? `+${syncOffsetMs}` : syncOffsetMs} ms</strong>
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
                <h3>反覆摺疊（匯出精簡頁數）</h3>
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
              </div>

              <div className="drawer-group">
                <h3>下載 PDF 與匯出</h3>
                <div className="export-buttons">
                  <button
                    type="button"
                    className={`btn-teal-full ${pdfState === 'ready' ? 'is-ready' : ''}`}
                    disabled={pdfState === 'preparing' || !musicXml}
                    onClick={() => void handlePdfButtonClick()}
                  >
                    <FileText size={15} />
                    {pdfState === 'preparing'
                      ? '準備 PDF 中…'
                      : pdfState === 'ready'
                        ? 'PDF 已備妥，再按一次下載'
                        : '下載 PDF'}
                  </button>
                  <p className="hint-text">
                    要列印時請開啟下載的 PDF 並選擇「列印」（建議使用 Chrome 或 Safari）。
                  </p>
                  <div className="export-row-2">
                    <button type="button" className="btn-outline" onClick={handleExportMidi}>
                      <Download size={14} />
                      匯出 MIDI
                    </button>
                    <button type="button" className="btn-outline" onClick={handleExportMusicXml}>
                      <FileCode2 size={14} />
                      匯出 MusicXML
                    </button>
                  </div>
                </div>
              </div>
            </aside>
          </div>
        )}
      </div>

      {/* Bottom 2-Row Transport Dock (1:1 Screenshot Desktop + Mobile 速度・音源 Sheet) */}
      <footer className="transport-dock no-print">
        {/* Row 1: Play Circle + Time + Full-Width Scrubber + Total + Fullscreen */}
        <div className="dock-row-1">
          <button
            type="button"
            className="dock-play-btn"
            onClick={() => void togglePlay()}
            title="播放／暫停 (Space)"
            aria-label={playing ? '暫停' : '播放'}
          >
            {playing ? <Pause size={16} fill="currentColor" /> : <Play size={16} fill="currentColor" />}
          </button>

          <span className="dock-time mono">{fmtTime(currentTime)}</span>

          <div className="scrubber-wrap">
            <input
              type="range"
              className="dock-scrubber"
              min={0}
              max={Math.max(duration, 0.1)}
              step={0.05}
              value={Math.min(currentTime, duration)}
              style={{ '--pct': `${progressPct}%` } as React.CSSProperties}
              onChange={(e) => {
                const s = Number(e.target.value);
                engineRef.current?.seek(s);
                setCurrentTime(s);
              }}
              aria-label="播放進度"
            />
          </div>

          <span className="dock-time mono">{fmtTime(duration)}</span>

          {/* Mobile compact trigger for 速度・音源 */}
          {!fullscreenScore && (
            <button
              type="button"
              className={`mobile-drawer-trigger ${mobileSheetOpen ? 'active' : ''}`}
              onClick={() => setMobileSheetOpen((v) => !v)}
            >
              <Sliders size={13} />
              <span>速度・音源</span>
            </button>
          )}

          <button
            type="button"
            className={`dock-fs-btn ${fullscreenScore ? 'active' : ''}`}
            onClick={() => {
              setFullscreenScore((v) => !v);
              setSettingsOpen(false);
              setMobileSheetOpen(false);
            }}
            title={fullscreenScore ? '離開純譜面模式' : '進入純譜面模式'}
          >
            {fullscreenScore ? <Minimize2 size={15} /> : <Maximize2 size={15} />}
          </button>
        </div>

        {/* Row 2 (Desktop): Speed + Single Loop | Metronome (♩ ♫ 𝄾♪) + Count-in | Backing-Drums + Score + Vol */}
        {!fullscreenScore && (
          <div className="dock-row-2 desktop-only">
            {/* Speed & Single Repeat */}
            <div className="dock-cluster">
              <span className="dock-label">速度</span>
              <input
                type="range"
                className="dock-slider speed-slider"
                min={0.5}
                max={1.5}
                step={0.05}
                value={Math.max(0.5, Math.min(1.5, rate))}
                onChange={(e) => applyRate(Number(e.target.value))}
                aria-label="播放速度"
              />
              {editingRate ? (
                <input
                  type="number"
                  className="rate-inline-input mono"
                  min={25}
                  max={200}
                  autoFocus
                  value={rateDraft}
                  onChange={(e) => setRateDraft(e.target.value)}
                  onBlur={commitRateInput}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') commitRateInput();
                    if (e.key === 'Escape') setEditingRate(false);
                  }}
                />
              ) : (
                <button
                  type="button"
                  className="dock-pill mono"
                  onClick={() => {
                    setRateDraft(String(Math.round(rate * 100)));
                    setEditingRate(true);
                  }}
                  title="點選直接輸入速度百分比"
                >
                  {Math.round(rate * 100)}%
                </button>
              )}
              <span className="dock-pill muted mono" title="目前速度換算 BPM">
                ♩{effectiveBpm}
              </span>
              {Math.abs(rate - 1.0) > 0.005 && (
                <button
                  type="button"
                  className="dock-icon-pill"
                  onClick={() => applyRate(1.0)}
                  title="一鍵回到原速 (100%)"
                >
                  <RotateCcw size={12} />
                </button>
              )}
              <button
                type="button"
                className={`dock-pill ${repeatSong ? 'active-teal' : ''}`}
                onClick={() => {
                  const next = !repeatSong;
                  setRepeatSong(next);
                  engineRef.current?.setRepeatSong(next);
                }}
                title="整首重複播放"
              >
                <Repeat1 size={12} />
                <span>單曲循環</span>
              </button>
            </div>

            <span className="dock-sep" />

            {/* Metronome & Count-in */}
            <div className="dock-cluster">
              <button
                type="button"
                className={`dock-pill ${metronome ? 'active-teal' : ''}`}
                onClick={() => {
                  const next = !metronome;
                  setMetronome(next);
                  engineRef.current?.setMetronome(next);
                }}
                title="開啟／關閉節拍器 (M)"
              >
                節拍器
              </button>
              <div className="metro-icons" role="group" aria-label="節拍器拍型">
                <button
                  type="button"
                  className={`dock-icon-pill ${clickMode === 'quarter' ? 'active-teal' : ''}`}
                  onClick={() => {
                    setClickMode('quarter');
                    engineRef.current?.setClickMode('quarter');
                  }}
                  title="四分音符節拍器"
                >
                  <QuarterNoteIcon />
                </button>
                <button
                  type="button"
                  className={`dock-icon-pill ${clickMode === 'eighth' ? 'active-teal' : ''}`}
                  onClick={() => {
                    setClickMode('eighth');
                    engineRef.current?.setClickMode('eighth');
                  }}
                  title="八分音符節拍器"
                >
                  <EighthPairIcon />
                </button>
                <button
                  type="button"
                  className={`dock-icon-pill ${clickMode === 'upbeat' ? 'active-teal' : ''}`}
                  onClick={() => {
                    setClickMode('upbeat');
                    engineRef.current?.setClickMode('upbeat');
                  }}
                  title="八分反拍節拍器（只敲 &）"
                >
                  <EighthUpbeatIcon />
                </button>
              </div>
              <button
                type="button"
                className={`dock-pill ${countIn ? 'active-teal' : ''}`}
                onClick={() => {
                  const next = !countIn;
                  setCountIn(next);
                  engineRef.current?.setCountInEnabled(next);
                }}
                title="開始播放前先數一小節預備拍"
              >
                預備拍
              </button>
            </div>

            <span className="dock-sep" />

            {/* Source Mixer (伴奏 — slider — 鼓 + status pill + 譜面 + Volume) */}
            <div className="dock-cluster">
              <button
                type="button"
                className={`dock-end-btn ${balance <= -0.96 ? 'active' : ''}`}
                onClick={() => {
                  setBalance(-1);
                  engineRef.current?.setBalance(-1);
                }}
                title="只聽去鼓伴奏"
              >
                伴奏
              </button>
              <input
                type="range"
                className="dock-slider mix-slider"
                min={-1}
                max={1}
                step={0.05}
                value={balance}
                onChange={(e) => {
                  const v = Number(e.target.value);
                  setBalance(v);
                  engineRef.current?.setBalance(v);
                }}
                aria-label="伴奏與鼓聲平衡"
              />
              <button
                type="button"
                className={`dock-end-btn ${balance >= 0.96 ? 'active' : ''}`}
                onClick={() => {
                  setBalance(1);
                  engineRef.current?.setBalance(1);
                }}
                title="只聽鼓聲"
              >
                鼓
              </button>
              <button
                type="button"
                className="dock-pill muted"
                onClick={() => {
                  setBalance(0);
                  engineRef.current?.setBalance(0);
                }}
                title="點擊回到原曲平衡"
              >
                {balanceStatusText(balance, scoreDrums)}
              </button>
              <button
                type="button"
                className={`dock-pill ${scoreDrums ? 'active-teal' : ''}`}
                onClick={() => {
                  const next = !scoreDrums;
                  setScoreDrums(next);
                  engineRef.current?.setScoreDrums(next);
                }}
                title="改為播放依鼓譜與 MuseScore 真實鼓組合成的鼓聲，用於確認譜面是否正確"
              >
                譜面
              </button>
              <div className="dock-vol">
                <Volume2 size={14} />
                <input
                  type="range"
                  className="dock-slider vol-slider"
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
        )}
      </footer>

      {/* Mobile "速度・音源" 3-Tab Bottom Sheet (播放 / 節拍器 / 音源) */}
      {mobileSheetOpen && !fullscreenScore && (
        <div className="mobile-sheet-backdrop no-print" onClick={() => setMobileSheetOpen(false)}>
          <div className="mobile-sheet" onClick={(e) => e.stopPropagation()}>
            <div className="mobile-sheet-tabs">
              <button
                type="button"
                className={mobileTab === 'play' ? 'active' : ''}
                onClick={() => setMobileTab('play')}
              >
                播放
              </button>
              <button
                type="button"
                className={mobileTab === 'metronome' ? 'active' : ''}
                onClick={() => setMobileTab('metronome')}
              >
                節拍器
              </button>
              <button
                type="button"
                className={mobileTab === 'source' ? 'active' : ''}
                onClick={() => setMobileTab('source')}
              >
                音源
              </button>
              <button
                type="button"
                className="mobile-sheet-close"
                onClick={() => setMobileSheetOpen(false)}
              >
                <X size={16} />
              </button>
            </div>

            {mobileTab === 'play' && (
              <div className="mobile-sheet-body">
                <div className="ms-row">
                  <span>速度</span>
                  <strong className="mono">{Math.round(rate * 100)}%（♩{effectiveBpm}）</strong>
                  {Math.abs(rate - 1) > 0.005 && (
                    <button type="button" className="dock-pill" onClick={() => applyRate(1)}>
                      還原原速
                    </button>
                  )}
                </div>
                <input
                  type="range"
                  min={0.5}
                  max={1.5}
                  step={0.05}
                  value={Math.max(0.5, Math.min(1.5, rate))}
                  onChange={(e) => applyRate(Number(e.target.value))}
                />
                <div className="ms-row">
                  <span>整首重複播放</span>
                  <button
                    type="button"
                    className={`dock-pill ${repeatSong ? 'active-teal' : ''}`}
                    onClick={() => {
                      const next = !repeatSong;
                      setRepeatSong(next);
                      engineRef.current?.setRepeatSong(next);
                    }}
                  >
                    <Repeat1 size={13} />
                    單曲循環：{repeatSong ? '開' : '關'}
                  </button>
                </div>
              </div>
            )}

            {mobileTab === 'metronome' && (
              <div className="mobile-sheet-body">
                <div className="ms-row">
                  <button
                    type="button"
                    className={`dock-pill ${metronome ? 'active-teal' : ''}`}
                    onClick={() => {
                      const next = !metronome;
                      setMetronome(next);
                      engineRef.current?.setMetronome(next);
                    }}
                  >
                    節拍器：{metronome ? '開' : '關'}
                  </button>
                  <button
                    type="button"
                    className={`dock-pill ${countIn ? 'active-teal' : ''}`}
                    onClick={() => {
                      const next = !countIn;
                      setCountIn(next);
                      engineRef.current?.setCountInEnabled(next);
                    }}
                  >
                    預備拍：{countIn ? '開' : '關'}
                  </button>
                </div>
                <div className="ms-row">
                  <span>拍型</span>
                  <div className="metro-icons">
                    <button
                      type="button"
                      className={`dock-pill ${clickMode === 'quarter' ? 'active-teal' : ''}`}
                      onClick={() => {
                        setClickMode('quarter');
                        engineRef.current?.setClickMode('quarter');
                      }}
                    >
                      <QuarterNoteIcon /> 四分
                    </button>
                    <button
                      type="button"
                      className={`dock-pill ${clickMode === 'eighth' ? 'active-teal' : ''}`}
                      onClick={() => {
                        setClickMode('eighth');
                        engineRef.current?.setClickMode('eighth');
                      }}
                    >
                      <EighthPairIcon /> 八分
                    </button>
                    <button
                      type="button"
                      className={`dock-pill ${clickMode === 'upbeat' ? 'active-teal' : ''}`}
                      onClick={() => {
                        setClickMode('upbeat');
                        engineRef.current?.setClickMode('upbeat');
                      }}
                    >
                      <EighthUpbeatIcon /> 反拍
                    </button>
                  </div>
                </div>
              </div>
            )}

            {mobileTab === 'source' && (
              <div className="mobile-sheet-body">
                <div className="ms-row">
                  <button
                    type="button"
                    className="dock-pill"
                    onClick={() => {
                      setBalance(-1);
                      engineRef.current?.setBalance(-1);
                    }}
                  >
                    只聽伴奏
                  </button>
                  <strong>{balanceStatusText(balance, scoreDrums)}</strong>
                  <button
                    type="button"
                    className="dock-pill"
                    onClick={() => {
                      setBalance(1);
                      engineRef.current?.setBalance(1);
                    }}
                  >
                    只聽鼓
                  </button>
                </div>
                <input
                  type="range"
                  min={-1}
                  max={1}
                  step={0.05}
                  value={balance}
                  onChange={(e) => {
                    const v = Number(e.target.value);
                    setBalance(v);
                    engineRef.current?.setBalance(v);
                  }}
                />
                <div className="ms-row">
                  <button
                    type="button"
                    className={`dock-pill ${scoreDrums ? 'active-teal' : ''}`}
                    onClick={() => {
                      const next = !scoreDrums;
                      setScoreDrums(next);
                      engineRef.current?.setScoreDrums(next);
                    }}
                  >
                    譜面鼓聲：{scoreDrums ? '開' : '關'}
                  </button>
                  <div className="dock-vol">
                    <Volume2 size={14} />
                    <input
                      type="range"
                      min={0}
                      max={1}
                      step={0.02}
                      value={volume}
                      onChange={(e) => {
                        const v = Number(e.target.value);
                        setVolume(v);
                        engineRef.current?.setMasterVolume(v);
                      }}
                    />
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Re-transcribe / Whole-Song Meter Confirm Modal */}
      {retransModal && (
        <div className="modal-backdrop no-print" onClick={() => setRetransModal(null)}>
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div className="drawer-head">
              <h2>{retransModal.title}</h2>
              <button type="button" className="ed-icon-btn" onClick={() => setRetransModal(null)}>
                <X size={16} />
              </button>
            </div>
            <p className="modal-desc">{retransModal.message}</p>
            {retransModal.targetMeter === undefined && (
              <label className="field-row">
                <span>拍速偵測模式</span>
                <select
                  className="inline-select"
                  value={retransTempoMode}
                  onChange={(e) => setRetransTempoMode(e.target.value as 'auto' | 'ballad')}
                >
                  <option value="auto">一般自動（自動校正慢歌倍頻）</option>
                  <option value="ballad">慢歌抒情（優先 55–95 BPM）</option>
                </select>
              </label>
            )}
            <div className="modal-actions">
              {retransModal.hasEdits ? (
                <>
                  <button
                    type="button"
                    className="btn-teal-sm"
                    onClick={() => void triggerReanalyse(true, retransModal.targetMeter)}
                  >
                    保留手動編輯的小節
                  </button>
                  <button
                    type="button"
                    className="btn-outline"
                    onClick={() => void triggerReanalyse(false, retransModal.targetMeter)}
                  >
                    清除修改、全部重轉
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  className="btn-teal-sm"
                  onClick={() => void triggerReanalyse(false, retransModal.targetMeter)}
                >
                  開始重新轉譜
                </button>
              )}
              <button type="button" className="resume-ghost-btn" onClick={() => setRetransModal(null)}>
                取消
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Merge Conflict Report Modal */}
      {mergeNotice && (
        <div className="modal-backdrop no-print" onClick={() => setMergeNotice(null)}>
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div className="drawer-head">
              <h2>重新轉譜完成（已合併手動修改）</h2>
              <button type="button" className="ed-icon-btn" onClick={() => setMergeNotice(null)}>
                <X size={16} />
              </button>
            </div>
            {mergeNotice.kept_measures && mergeNotice.kept_measures.length > 0 && (
              <p className="modal-desc">
                已保留手動編輯的小節：第 {mergeNotice.kept_measures.join('、')} 小節。
              </p>
            )}
            {mergeNotice.conflicts && mergeNotice.conflicts.length > 0 && (
              <div className="conflict-list">
                <strong>以下小節有合併注意事項：</strong>
                <ul>
                  {mergeNotice.conflicts.map((c, idx) => (
                    <li key={idx}>{c}</li>
                  ))}
                </ul>
              </div>
            )}
            <div className="modal-actions">
              <button type="button" className="btn-teal-sm" onClick={() => setMergeNotice(null)}>
                知道了
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Comprehensive Help Modal */}
      {helpOpen && (
        <div className="modal-backdrop no-print" onClick={() => setHelpOpen(false)}>
          <div className="modal-card help-modal" onClick={(e) => e.stopPropagation()}>
            <div className="drawer-head">
              <h2>使用說明與快捷鍵</h2>
              <button type="button" className="ed-icon-btn" onClick={() => setHelpOpen(false)}>
                <X size={16} />
              </button>
            </div>
            <div className="help-sections">
              <div>
                <h4>反覆練習與速度</h4>
                <p>按上方「A-B 循環」後依序點選起始與結束小節；再按一次取消。整首重複請用下方「單曲循環」。點選速度百分比可直接輸入數值。</p>
              </div>
              <div>
                <h4>節拍器與音源</h4>
                <p>節拍器右側依序為四分、八分、八分反拍；開啟「預備拍」會在播放前先數一小節。點選「伴奏」或「鼓」可單獨試聽，按「譜面」播放 MuseScore 真實鼓組合成音。</p>
              </div>
              <div>
                <h4>編輯鼓譜</h4>
                <p>點上方「編輯」後點選小節即可在格子點擊新增／移除音符，點選左側鼓件名稱切換鼓件，捲至下方按「+ 鼓件」加入踏鈸、Crash 2、China、Splash；「力度」列支援跨小節漸強／漸弱；按住 Shift（手機長按）可多選小節隱藏空白前奏。</p>
              </div>
              <div className="shortcuts-grid">
                <div><kbd>Space</kbd><span>播放／暫停</span></div>
                <div><kbd>←</kbd> / <kbd>→</kbd><span>上／下一小節</span></div>
                <div><kbd>-</kbd> / <kbd>+</kbd><span>微調速度</span></div>
                <div><kbd>M</kbd><span>節拍器開關</span></div>
                <div><kbd>E</kbd><span>編輯模式</span></div>
                <div><kbd>Cmd/Ctrl+Z</kbd><span>復原／重做</span></div>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
