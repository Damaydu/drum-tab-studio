import { useEffect, useRef, useState } from 'react';
import {
  Cpu,
  Disc3,
  Edit2,
  FolderPlus,
  Link2,
  ListMusic,
  Moon,
  MoreHorizontal,
  Music,
  Play,
  RefreshCw,
  Search,
  Sparkles,
  Sun,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { api } from '../api';
import type { EngineId, EngineStatus, JobStatus, MergeReport, Playlist, Song } from '../types';

interface Props {
  songs: Song[];
  playlists: Playlist[];
  engineStatus: EngineStatus | null;
  theme: 'dark' | 'light';
  onToggleTheme: () => void;
  onOpenSong: (song: Song) => void;
  onRefresh: () => Promise<void>;
}

const ACCEPTED_AUDIO =
  'audio/*,.mp3,.m4a,.aac,.wav,.flac,.ogg,.mp4,.mov,audio/mpeg,audio/mp4,audio/wav,audio/flac,audio/ogg,video/mp4,video/quicktime';

function formatDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${m}:${String(rem).padStart(2, '0')}`;
}

export function LibraryView({
  songs,
  playlists,
  engineStatus,
  theme,
  onToggleTheme,
  onOpenSong,
  onRefresh,
}: Props) {
  const [selectedPlaylist, setSelectedPlaylist] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [sortBy, setSortBy] = useState<'recent' | 'title' | 'bpm'>('recent');
  const [ytUrl, setYtUrl] = useState('');
  const [engine, setEngine] = useState<EngineId>('demucs');
  const [beatsPerBar, setBeatsPerBar] = useState<number>(4);
  const [tempoMode, setTempoMode] = useState<'auto' | 'ballad'>('auto');
  const [retransTempoMode, setRetransTempoMode] = useState<'auto' | 'ballad'>('auto');
  const [activeJob, setActiveJob] = useState<JobStatus | null>(null);
  const [uploadPct, setUploadPct] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [newPlName, setNewPlName] = useState('');
  const [dragOver, setDragOver] = useState(false);

  // Per-song "⋯" menu & re-transcribe confirmation modal
  const [openMenuId, setOpenMenuId] = useState<string | null>(null);
  const [retransTarget, setRetransTarget] = useState<{
    song: Song;
    targetEngine: EngineId;
    reason: 'retrans' | 'upgrade';
  } | null>(null);
  const [mergeNotice, setMergeNotice] = useState<MergeReport | null>(null);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const cookiesInputRef = useRef<HTMLInputElement | null>(null);

  // Default to backend's default engine (demucs neural when available)
  useEffect(() => {
    if (engineStatus?.default_engine) {
      setEngine(engineStatus.default_engine);
    }
  }, [engineStatus?.default_engine]);

  // Close song "⋯" popover on outside click
  useEffect(() => {
    if (!openMenuId) return;
    const onDocClick = () => setOpenMenuId(null);
    window.addEventListener('click', onDocClick);
    return () => window.removeEventListener('click', onDocClick);
  }, [openMenuId]);

  // Poll active transcription job
  useEffect(() => {
    if (!activeJob || activeJob.status === 'completed' || activeJob.status === 'failed') return;
    const id = window.setInterval(async () => {
      try {
        const next = await api.jobStatus(activeJob.job_id);
        setActiveJob(next);
        if (next.status === 'completed') {
          await onRefresh();
          if (next.result && (next.result.conflicts?.length || next.result.kept_measures?.length)) {
            setMergeNotice(next.result);
          } else {
            const fresh = (await api.listSongs()).items.find((s) => s.song_id === next.song_id);
            if (fresh) onOpenSong(fresh);
          }
        } else if (next.status === 'failed') {
          setError(next.error || '轉譜失敗');
        }
      } catch (e) {
        setError(e instanceof Error ? e.message : '無法查詢轉譜進度');
      }
    }, 900);
    return () => window.clearInterval(id);
  }, [activeJob, onRefresh, onOpenSong]);

  const handleYoutubeSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!ytUrl.trim()) return;
    setError(null);
    try {
      const res = await api.createYoutubeJob(ytUrl.trim(), engine, beatsPerBar, tempoMode);
      setActiveJob(res.job);
      setYtUrl('');
    } catch (err) {
      setError(err instanceof Error ? err.message : '提交失敗');
    }
  };

  const handleFileSelected = async (file: File) => {
    setError(null);
    setUploadPct(1);
    try {
      const res = await api.uploadAudioJob(file, engine, beatsPerBar, (p) => setUploadPct(p), tempoMode);
      setUploadPct(null);
      setActiveJob(res.job);
    } catch (err) {
      setUploadPct(null);
      setError(err instanceof Error ? err.message : '上傳失敗');
    }
  };

  const handleCookiesUpload = async (file: File) => {
    setError(null);
    try {
      await api.uploadCookies(file);
      await onRefresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'cookies.txt 上傳失敗');
    }
  };

  const handleCreatePlaylist = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newPlName.trim()) return;
    await api.createPlaylist(newPlName.trim());
    setNewPlName('');
    await onRefresh();
  };

  const toggleSongInPlaylist = async (pl: Playlist, songId: string) => {
    const exists = pl.song_ids.includes(songId);
    const next = exists ? pl.song_ids.filter((id) => id !== songId) : [...pl.song_ids, songId];
    await api.setPlaylistSongs(pl.id, next);
    await onRefresh();
  };

  const handleDeleteSong = async (song: Song) => {
    setOpenMenuId(null);
    if (!window.confirm(`確定要刪除「${song.title}」？`)) return;
    await api.deleteSong(song.song_id);
    await onRefresh();
  };

  const handleRenameSong = async (song: Song) => {
    setOpenMenuId(null);
    const next = window.prompt('輸入新的歌曲名稱', song.title);
    if (!next || !next.trim() || next.trim() === song.title) return;
    await api.renameSong(song.song_id, next.trim());
    await onRefresh();
  };

  const requestReanalyse = (song: Song, targetEngine: EngineId, reason: 'retrans' | 'upgrade') => {
    setOpenMenuId(null);
    setRetransTempoMode('auto');
    setRetransTarget({ song, targetEngine, reason });
  };

  const executeReanalyse = async (
    song: Song,
    targetEngine: EngineId,
    preserveEdits: boolean,
    tMode: 'auto' | 'ballad',
  ) => {
    setRetransTarget(null);
    setError(null);
    try {
      const res = await api.reanalyseSong(song.song_id, targetEngine, song.beats_per_bar, preserveEdits, tMode);
      setActiveJob(res.job);
    } catch (err) {
      setError(err instanceof Error ? err.message : '無法重新轉譜');
    }
  };

  const filteredSongs = songs
    .filter((s) => {
      if (selectedPlaylist) {
        const pl = playlists.find((p) => p.id === selectedPlaylist);
        if (pl && !pl.song_ids.includes(s.song_id)) return false;
      }
      if (search.trim()) {
        return s.title.toLowerCase().includes(search.trim().toLowerCase());
      }
      return true;
    })
    .sort((a, b) => {
      if (sortBy === 'title') return a.title.localeCompare(b.title);
      if (sortBy === 'bpm') return b.bpm - a.bpm;
      return b.created_at - a.created_at;
    });

  const demucsReady = engineStatus?.engines.find((e) => e.id === 'demucs')?.available ?? false;
  const drumsepReady = Boolean(engineStatus?.drumsep);
  const adtofReady = Boolean(engineStatus?.adtof);
  const btReady = Boolean(engineStatus?.beat_this);
  const cookiesConfigured = Boolean(engineStatus?.cookies_configured);

  return (
    <div className="library-layout">
      {/* Top Bar */}
      <header className="topbar">
        <div className="brand">
          <Disc3 className="brand-icon" size={22} />
          <h1>DrumSync Studio</h1>
          <span className="env-pill">MuseScore 標準 · :8001 主動補 Hi-Hat</span>
        </div>

        <div className="topbar-right">
          <div className="engine-badges" title="本機 AI 轉譜管線就緒狀態">
            <span className={`status-dot ${demucsReady ? 'ok' : 'off'}`} />
            <span>Demucs</span>
            <span className="sep">·</span>
            <span className={`status-dot ${drumsepReady ? 'ok' : 'off'}`} />
            <span>DrumSep</span>
            <span className="sep">·</span>
            <span className={`status-dot ${adtofReady ? 'ok' : 'off'}`} />
            <span>ADTOF</span>
            <span className="sep">·</span>
            <span className={`status-dot ${btReady ? 'ok' : 'off'}`} />
            <span>Beat This!</span>
          </div>

          <input
            ref={cookiesInputRef}
            type="file"
            accept=".txt,text/plain"
            hidden
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) void handleCookiesUpload(f);
              e.target.value = '';
            }}
          />
          <button
            type="button"
            className={`top-pill-btn ${cookiesConfigured ? 'active-teal' : ''}`}
            onClick={() => {
              if (cookiesConfigured && window.confirm('要清除目前的 YouTube cookies.txt 嗎？')) {
                void api.deleteCookies().then(onRefresh);
              } else {
                cookiesInputRef.current?.click();
              }
            }}
            title="上傳 Netscape 格式 YouTube cookies.txt 以供本機 yt-dlp 使用"
          >
            {cookiesConfigured ? 'YT Cookies 已設定' : '匯入 YT Cookies'}
          </button>

          <button
            type="button"
            className="top-pill-btn"
            onClick={async () => {
              await api.resetDemo();
              await onRefresh();
            }}
            title="重建內建 MuseScore 真實鼓組示範曲"
          >
            重置示範曲
          </button>

          <button type="button" className="ed-icon-btn" onClick={onToggleTheme} title="切換淺色紙本／深色模式">
            {theme === 'dark' ? <Sun size={16} /> : <Moon size={16} />}
          </button>
        </div>
      </header>

      <div className="library-body">
        {/* Playlists Sidebar */}
        <aside className="sidebar">
          <div className="sidebar-section">
            <h2>曲庫與清單</h2>
            <button
              type="button"
              className={`nav-item ${selectedPlaylist === null ? 'active' : ''}`}
              onClick={() => setSelectedPlaylist(null)}
            >
              <Music size={15} />
              <span>全部歌曲</span>
              <span className="count">{songs.length}</span>
            </button>
            {playlists.map((pl) => (
              <div key={pl.id} className="playlist-row">
                <button
                  type="button"
                  className={`nav-item ${selectedPlaylist === pl.id ? 'active' : ''}`}
                  onClick={() => setSelectedPlaylist(pl.id)}
                >
                  <ListMusic size={15} />
                  <span>{pl.name}</span>
                  <span className="count">{pl.song_ids.length}</span>
                </button>
                <button
                  type="button"
                  className="mini-icon-btn"
                  title="刪除播放清單"
                  onClick={async () => {
                    await api.deletePlaylist(pl.id);
                    if (selectedPlaylist === pl.id) setSelectedPlaylist(null);
                    await onRefresh();
                  }}
                >
                  <Trash2 size={13} />
                </button>
              </div>
            ))}
          </div>

          <form className="new-playlist-form" onSubmit={handleCreatePlaylist}>
            <input
              type="text"
              placeholder="新增練習清單…"
              value={newPlName}
              onChange={(e) => setNewPlName(e.target.value)}
            />
            <button type="submit" className="ed-icon-btn" title="建立清單">
              <FolderPlus size={15} />
            </button>
          </form>
        </aside>

        {/* Main Workspace */}
        <main className="library-main">
          {/* Ingestion Card */}
          <section className="ingest-panel">
            <div className="ingest-head">
              <div>
                <h2>新增轉譜與分軌</h2>
                <p>貼上 YouTube 連結或上傳音檔，使用神經網路分軌並產生 MuseScore 標準 15 聲部同步鼓譜</p>
              </div>
              <div className="engine-selector" role="radiogroup" aria-label="選擇轉譜與分軌引擎">
                <button
                  type="button"
                  className={`engine-opt ${engine === 'demucs' ? 'active' : ''}`}
                  disabled={!demucsReady}
                  onClick={() => setEngine('demucs')}
                >
                  <Sparkles size={15} />
                  <div>
                    <strong>神經網路精準轉譜</strong>
                    <span>Demucs + ADTOF + Beat This!</span>
                  </div>
                </button>
                <button
                  type="button"
                  className={`engine-opt ${engine === 'dsp' ? 'active' : ''}`}
                  onClick={() => setEngine('dsp')}
                >
                  <Cpu size={15} />
                  <div>
                    <strong>快速 CPU 模式</strong>
                    <span>HPSS 秒速分軌</span>
                  </div>
                </button>
              </div>
            </div>

            <div className="ingest-controls">
              <form className="yt-form" onSubmit={handleYoutubeSubmit}>
                <Link2 size={16} className="input-icon" />
                <input
                  type="url"
                  placeholder="貼上 YouTube 影片網址（https://www.youtube.com/watch?v=...）"
                  value={ytUrl}
                  onChange={(e) => setYtUrl(e.target.value)}
                />
                <select
                  className="meter-select"
                  value={beatsPerBar}
                  onChange={(e) => setBeatsPerBar(Number(e.target.value))}
                  aria-label="預設拍號"
                >
                  <option value={4}>4/4 拍</option>
                  <option value={3}>3/4 拍</option>
                  <option value={6}>6/8 拍</option>
                  <option value={2}>2/4 拍</option>
                  <option value={5}>5/4 拍</option>
                  <option value={7}>7/8 拍</option>
                  <option value={12}>12/8 拍</option>
                </select>
                <select
                  className="meter-select"
                  value={tempoMode}
                  onChange={(e) => setTempoMode(e.target.value as 'auto' | 'ballad')}
                  aria-label="拍速模式"
                  title="慢歌抒情會優先鎖定 55–95 BPM，避免被誤判為 2 倍速"
                >
                  <option value="auto">拍速：一般自動</option>
                  <option value="ballad">慢歌抒情 (55–95 BPM)</option>
                </select>
                <button
                  type="submit"
                  className="btn-teal-sm"
                  disabled={!ytUrl.trim() || Boolean(activeJob && activeJob.status === 'running')}
                >
                  開始轉譜
                </button>
              </form>

              <div
                className={`dropzone ${dragOver ? 'over' : ''}`}
                onDragOver={(e) => {
                  e.preventDefault();
                  setDragOver(true);
                }}
                onDragLeave={() => setDragOver(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setDragOver(false);
                  const f = e.dataTransfer.files?.[0];
                  if (f) void handleFileSelected(f);
                }}
                onClick={() => fileInputRef.current?.click()}
              >
                <Upload size={17} />
                <span>拖曳或點擊上傳音訊／影片（MP3, M4A, WAV, FLAC, OGG, MP4 · ≤ 95 MB）</span>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept={ACCEPTED_AUDIO}
                  hidden
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f) void handleFileSelected(f);
                    e.target.value = '';
                  }}
                />
              </div>
            </div>

            {uploadPct !== null && (
              <div className="job-progress">
                <div className="job-meta">
                  <span>上傳檔案中…</span>
                  <span className="mono">{uploadPct}%</span>
                </div>
                <div className="progress-track">
                  <div className="progress-fill" style={{ width: `${uploadPct}%` }} />
                </div>
              </div>
            )}

            {activeJob && (
              <div className={`job-progress ${activeJob.status}`}>
                <div className="job-meta">
                  <span>
                    <strong>{activeJob.title || activeJob.song_id}</strong> · {activeJob.stage} ({activeJob.engine})
                  </span>
                  <span className="mono">{activeJob.progress}%</span>
                </div>
                <div className="progress-track">
                  <div className="progress-fill" style={{ width: `${activeJob.progress}%` }} />
                </div>
              </div>
            )}

            {error && (
              <div className="alert-error" role="alert">
                {error}
              </div>
            )}
          </section>

          {/* Song Library List */}
          <section className="songs-section">
            <div className="songs-toolbar">
              <div className="search-box">
                <Search size={15} />
                <input
                  type="search"
                  placeholder="搜尋曲庫…"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                />
              </div>
              <select
                className="inline-select"
                value={sortBy}
                onChange={(e) => setSortBy(e.target.value as 'recent' | 'title' | 'bpm')}
              >
                <option value="recent">最新加入</option>
                <option value="title">歌名排序</option>
                <option value="bpm">BPM 由高到低</option>
              </select>
            </div>

            <div className="song-list">
              {filteredSongs.map((song) => (
                <article key={song.song_id} className="song-row-card">
                  <div className="song-card-main" onClick={() => onOpenSong(song)}>
                    <div className="song-thumb">
                      {song.youtube_id ? (
                        <img
                          src={`https://img.youtube.com/vi/${song.youtube_id}/mqdefault.jpg`}
                          alt={song.title}
                        />
                      ) : (
                        <div className="thumb-fallback">
                          <Disc3 size={24} />
                        </div>
                      )}
                      <span className="play-overlay">
                        <Play size={16} fill="currentColor" />
                      </span>
                    </div>

                    <div className="song-info">
                      <div className="song-title-line">
                        <h3>{song.title}</h3>
                        {song.has_new_version && (
                          <button
                            type="button"
                            className="new-ver-chip"
                            onClick={(e) => {
                              e.stopPropagation();
                              requestReanalyse(song, demucsReady ? 'demucs' : 'dsp', 'upgrade');
                            }}
                            title="點擊升級為新版神經網路辨識"
                          >
                            <RefreshCw size={11} />
                            有新版辨識
                          </button>
                        )}
                        {song.demo && <span className="tag accent">示範曲</span>}
                        {(song.edited_measures?.length ?? 0) > 0 && (
                          <span className="tag">已編輯 {song.edited_measures?.length} 小節</span>
                        )}
                      </div>
                      <div className="song-meta">
                        <span className="mono">{Math.round(song.bpm)} BPM</span>
                        <span>·</span>
                        <span>
                          {song.beats_per_bar}/{[6, 7, 12].includes(song.beats_per_bar) ? 8 : 4}
                        </span>
                        <span>·</span>
                        <span>{song.measures} 小節</span>
                        <span>·</span>
                        <span className="mono">{formatDuration(song.duration_ms)}</span>
                        <span>·</span>
                        <span>{song.engine}</span>
                      </div>
                    </div>
                  </div>

                  {/* Right "⋯" Overflow Menu (per user spec) */}
                  <div className="song-menu-wrap" onClick={(e) => e.stopPropagation()}>
                    <button
                      type="button"
                      className="ed-icon-btn"
                      onClick={() =>
                        setOpenMenuId((prev) => (prev === song.song_id ? null : song.song_id))
                      }
                      aria-label="更多操作"
                      title="更多操作（⋯）"
                    >
                      <MoreHorizontal size={16} />
                    </button>

                    {openMenuId === song.song_id && (
                      <div className="song-dropdown-menu">
                        <button
                          type="button"
                          onClick={() =>
                            requestReanalyse(song, demucsReady ? 'demucs' : 'dsp', 'retrans')
                          }
                        >
                          <RefreshCw size={13} />
                          <span>重新轉譜（神經網路）</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => requestReanalyse(song, 'dsp', 'retrans')}
                        >
                          <Cpu size={13} />
                          <span>重新轉譜（快速 DSP）</span>
                        </button>
                        <button type="button" onClick={() => void handleRenameSong(song)}>
                          <Edit2 size={13} />
                          <span>重新命名</span>
                        </button>
                        {playlists.length > 0 && (
                          <div className="menu-sub">
                            <span className="menu-sub-title">加入清單</span>
                            {playlists.map((pl) => (
                              <button
                                key={pl.id}
                                type="button"
                                onClick={() => {
                                  void toggleSongInPlaylist(pl, song.song_id);
                                  setOpenMenuId(null);
                                }}
                              >
                                <span>{pl.song_ids.includes(song.song_id) ? '✓ ' : '+ '}{pl.name}</span>
                              </button>
                            ))}
                          </div>
                        )}
                        <button
                          type="button"
                          className="danger"
                          onClick={() => void handleDeleteSong(song)}
                        >
                          <Trash2 size={13} />
                          <span>刪除歌曲</span>
                        </button>
                      </div>
                    )}
                  </div>
                </article>
              ))}
            </div>
          </section>
        </main>
      </div>

      {/* Re-transcribe / Upgrade Confirmation Modal (asks keep vs clear edits + tempo mode) */}
      {retransTarget && (
        <div className="modal-backdrop" onClick={() => setRetransTarget(null)}>
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div className="drawer-head">
              <h2>
                {retransTarget.reason === 'upgrade' ? '更新為新版辨識' : '重新轉譜'}
              </h2>
              <button type="button" className="ed-icon-btn" onClick={() => setRetransTarget(null)}>
                <X size={16} />
              </button>
            </div>
            <p className="modal-desc">
              {(retransTarget.song.edited_measures?.length ?? 0) > 0
                ? `「${retransTarget.song.title}」共有 ${retransTarget.song.edited_measures?.length} 個手動編輯小節。重新轉譜時要保留這些手動修改（自動合併並回報衝突），還是清除原本修改？`
                : `使用新版 v3 辨識（6 軌 DrumSep 分鼓、雙軌 ADTOF、連貫八分 Hi-Hat 與爵士鼓過門引擎）重新轉譜「${retransTarget.song.title}」。`}
            </p>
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
            <div className="modal-actions">
              {(retransTarget.song.edited_measures?.length ?? 0) > 0 ? (
                <>
                  <button
                    type="button"
                    className="btn-teal-sm"
                    onClick={() =>
                      void executeReanalyse(
                        retransTarget.song,
                        retransTarget.targetEngine,
                        true,
                        retransTempoMode,
                      )
                    }
                  >
                    保留手動編輯的小節
                  </button>
                  <button
                    type="button"
                    className="btn-outline"
                    onClick={() =>
                      void executeReanalyse(
                        retransTarget.song,
                        retransTarget.targetEngine,
                        false,
                        retransTempoMode,
                      )
                    }
                  >
                    清除修改、全部重轉
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  className="btn-teal-sm"
                  onClick={() =>
                    void executeReanalyse(
                      retransTarget.song,
                      retransTarget.targetEngine,
                      false,
                      retransTempoMode,
                    )
                  }
                >
                  開始更新轉譜
                </button>
              )}
              <button
                type="button"
                className="resume-ghost-btn"
                onClick={() => setRetransTarget(null)}
              >
                取消
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Merge Report Modal */}
      {mergeNotice && (
        <div className="modal-backdrop" onClick={() => setMergeNotice(null)}>
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div className="drawer-head">
              <h2>重新轉譜完成</h2>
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
                <strong>合併衝突提醒：</strong>
                <ul>
                  {mergeNotice.conflicts.map((c, idx) => (
                    <li key={idx}>{c}</li>
                  ))}
                </ul>
              </div>
            )}
            <div className="modal-actions">
              <button type="button" className="btn-teal-sm" onClick={() => setMergeNotice(null)}>
                完成
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
