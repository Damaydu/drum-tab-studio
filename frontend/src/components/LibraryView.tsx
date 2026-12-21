import { useEffect, useRef, useState } from 'react';
import {
  Cpu,
  Disc3,
  FolderPlus,
  Link2,
  ListMusic,
  Moon,
  Music,
  Play,
  RefreshCw,
  Search,
  Sparkles,
  Sun,
  Trash2,
  Upload,
} from 'lucide-react';
import { api } from '../api';
import type { EngineId, EngineStatus, JobStatus, Playlist, Song } from '../types';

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
  const [engine, setEngine] = useState<EngineId>('dsp');
  const [beatsPerBar, setBeatsPerBar] = useState<number>(4);
  const [activeJob, setActiveJob] = useState<JobStatus | null>(null);
  const [uploadPct, setUploadPct] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [newPlName, setNewPlName] = useState('');
  const [dragOver, setDragOver] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const cookiesInputRef = useRef<HTMLInputElement | null>(null);

  // Poll active transcription job
  useEffect(() => {
    if (!activeJob || activeJob.status === 'completed' || activeJob.status === 'failed') return;
    const id = window.setInterval(async () => {
      try {
        const next = await api.jobStatus(activeJob.job_id);
        setActiveJob(next);
        if (next.status === 'completed') {
          await onRefresh();
          const fresh = (await api.listSongs()).items.find((s) => s.song_id === next.song_id);
          if (fresh) onOpenSong(fresh);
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
      const res = await api.createYoutubeJob(ytUrl.trim(), engine, beatsPerBar);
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
      const res = await api.uploadAudioJob(file, engine, beatsPerBar, (p) => setUploadPct(p));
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
    if (!window.confirm(`確定要刪除「${song.title}」？`)) return;
    await api.deleteSong(song.song_id);
    await onRefresh();
  };

  const handleRenameSong = async (song: Song) => {
    const next = window.prompt('輸入新的歌曲名稱', song.title);
    if (!next || !next.trim() || next.trim() === song.title) return;
    await api.renameSong(song.song_id, next.trim());
    await onRefresh();
  };

  const handleReanalyse = async (song: Song, targetEngine: EngineId) => {
    setError(null);
    try {
      const res = await api.reanalyseSong(song.song_id, targetEngine, song.beats_per_bar);
      setActiveJob(res.job);
    } catch (err) {
      setError(err instanceof Error ? err.message : '無法重新分析');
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
  const cookiesConfigured = Boolean(engineStatus?.cookies_configured);

  return (
    <div className="library-layout">
      {/* Top Bar */}
      <header className="topbar">
        <div className="brand">
          <Disc3 className="brand-icon" size={24} />
          <h1>DrumSync Studio</h1>
          <span className="env-pill">本機版 · 無限制</span>
        </div>

        <div className="topbar-right">
          <div className="engine-badges">
            <span className={`status-dot ${demucsReady ? 'ok' : 'off'}`} />
            <span>Demucs {demucsReady ? '就緒' : '未安裝'}</span>
            <span className="sep">·</span>
            <span className={`status-dot ${engineStatus?.yt_dlp ? 'ok' : 'off'}`} />
            <span>yt-dlp</span>
            <span className="sep">·</span>
            <span className={`status-dot ${engineStatus?.ffmpeg ? 'ok' : 'off'}`} />
            <span>FFmpeg</span>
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
            className={`btn-chip ${cookiesConfigured ? 'active' : ''}`}
            onClick={() => {
              if (cookiesConfigured && window.confirm('要清除目前的 YouTube cookies.txt 嗎？')) {
                void api.deleteCookies().then(onRefresh);
              } else {
                cookiesInputRef.current?.click();
              }
            }}
            title="上傳 Netscape 格式 YouTube cookies.txt 以供本機 yt-dlp 使用"
          >
            {cookiesConfigured ? 'YouTube Cookies 已設定' : '匯入 YT Cookies'}
          </button>

          <button
            type="button"
            className="btn-chip"
            onClick={async () => {
              await api.resetDemo();
              await onRefresh();
            }}
            title="重建內建 116 BPM 示範曲"
          >
            重置示範曲
          </button>

          <button type="button" className="icon-btn" onClick={onToggleTheme} title="切換深淺色主題">
            {theme === 'dark' ? <Sun size={18} /> : <Moon size={18} />}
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
              <Music size={16} />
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
                  <ListMusic size={16} />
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
            <button type="submit" className="icon-btn" title="建立清單">
              <FolderPlus size={16} />
            </button>
          </form>
        </aside>

        {/* Main Workspace */}
        <main className="library-main">
          {/* Ingestion Card: YouTube + Upload + Pluggable Engine Switch */}
          <section className="ingest-panel">
            <div className="ingest-head">
              <div>
                <h2>新增轉譜與分軌</h2>
                <p>貼上 YouTube 連結或上傳音檔，自動分離原曲／純鼓／去鼓伴奏並產生 11 鼓件同步譜</p>
              </div>
              <div className="engine-selector" role="radiogroup" aria-label="選擇轉譜與分軌引擎">
                <button
                  type="button"
                  className={`engine-opt ${engine === 'dsp' ? 'active' : ''}`}
                  onClick={() => setEngine('dsp')}
                >
                  <Cpu size={15} />
                  <div>
                    <strong>快速 CPU DSP</strong>
                    <span>HPSS 秒速分軌</span>
                  </div>
                </button>
                <button
                  type="button"
                  className={`engine-opt ${engine === 'demucs' ? 'active' : ''}`}
                  disabled={!demucsReady}
                  onClick={() => setEngine('demucs')}
                >
                  <Sparkles size={15} />
                  <div>
                    <strong>Demucs 精準分軌</strong>
                    <span>htdemucs 神經網路</span>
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
                <button type="submit" className="btn-primary" disabled={!ytUrl.trim() || Boolean(activeJob && activeJob.status === 'running')}>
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
                <Upload size={18} />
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

            <div className="song-grid">
              {filteredSongs.map((song) => (
                <article key={song.song_id} className="song-card">
                  <div className="song-card-main" onClick={() => onOpenSong(song)}>
                    <div className="song-thumb">
                      {song.youtube_id ? (
                        <img
                          src={`https://img.youtube.com/vi/${song.youtube_id}/mqdefault.jpg`}
                          alt={song.title}
                        />
                      ) : (
                        <div className="thumb-fallback">
                          <Disc3 size={28} />
                        </div>
                      )}
                      <span className="play-overlay">
                        <Play size={18} fill="currentColor" />
                      </span>
                    </div>
                    <div className="song-info">
                      <h3>{song.title}</h3>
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
                      </div>
                      <div className="song-tags">
                        <span className="tag">{song.engine}</span>
                        {song.demo && <span className="tag accent">內建示範曲</span>}
                      </div>
                    </div>
                  </div>

                  <div className="song-card-actions">
                    {playlists.length > 0 && (
                      <select
                        className="mini-select"
                        defaultValue=""
                        onChange={(e) => {
                          const pl = playlists.find((p) => p.id === e.target.value);
                          if (pl) void toggleSongInPlaylist(pl, song.song_id);
                          e.target.value = '';
                        }}
                      >
                        <option value="" disabled>
                          + 清單
                        </option>
                        {playlists.map((pl) => (
                          <option key={pl.id} value={pl.id}>
                            {pl.song_ids.includes(song.song_id) ? '✓ ' : ''}
                            {pl.name}
                          </option>
                        ))}
                      </select>
                    )}
                    <button
                      type="button"
                      className="btn-ghost-sm"
                      onClick={() => void handleReanalyse(song, song.engine === 'demucs' ? 'dsp' : 'demucs')}
                      title="切換分軌引擎重新分析"
                    >
                      <RefreshCw size={13} />
                      {song.engine === 'demucs' ? '用 DSP 重轉' : '用 Demucs 重轉'}
                    </button>
                    <button type="button" className="btn-ghost-sm" onClick={() => void handleRenameSong(song)}>
                      更名
                    </button>
                    <button
                      type="button"
                      className="btn-ghost-sm danger"
                      onClick={() => void handleDeleteSong(song)}
                      title="刪除歌曲"
                    >
                      <Trash2 size={13} />
                    </button>
                  </div>
                </article>
              ))}
            </div>
          </section>
        </main>
      </div>
    </div>
  );
}
