import type {
  DynamicMark,
  EngineId,
  EngineStatus,
  JobStatus,
  Playlist,
  ScoreVariant,
  Song,
  SwingMode,
  SyncMap,
} from './types';

async function jsonFetch<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  if (!res.ok) {
    let msg = res.statusText;
    try {
      const body = await res.json();
      msg = body.detail || msg;
    } catch {
      /* ignore */
    }
    throw new Error(msg || `HTTP ${res.status}`);
  }
  return res.json();
}

export const api = {
  engines: () => jsonFetch<EngineStatus>('/api/engines'),

  uploadCookies: async (file: File) => {
    const fd = new FormData();
    fd.append('file', file);
    return jsonFetch<{ ok: boolean; cookies_configured: boolean }>('/api/settings/cookies', {
      method: 'POST',
      body: fd,
    });
  },
  deleteCookies: () =>
    jsonFetch<{ ok: boolean; cookies_configured: boolean }>('/api/settings/cookies', {
      method: 'DELETE',
    }),
  resetDemo: () => jsonFetch<Song>('/api/demo/reset', { method: 'POST' }),

  listSongs: () => jsonFetch<{ items: Song[] }>('/api/songs'),
  getSong: (songId: string) => jsonFetch<Song>(`/api/songs/${encodeURIComponent(songId)}`),
  deleteSong: (songId: string) =>
    jsonFetch<{ ok: boolean }>(`/api/songs/${encodeURIComponent(songId)}`, { method: 'DELETE' }),
  renameSong: (songId: string, title: string) =>
    jsonFetch<Song>(`/api/songs/${encodeURIComponent(songId)}/rename`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title }),
    }),
  setSongOrder: (order: string[]) =>
    jsonFetch<{ ok: boolean }>('/api/songs/order', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ order }),
    }),

  createYoutubeJob: (
    url: string,
    engine: EngineId,
    beats_per_bar = 4,
    tempo_mode: 'auto' | 'ballad' = 'auto',
  ) =>
    jsonFetch<{ job_id: string; song_id: string; job: JobStatus }>('/api/jobs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url, engine, beats_per_bar, tempo_mode }),
    }),

  uploadAudioJob: (
    file: File,
    engine: EngineId,
    beats_per_bar = 4,
    onProgress?: (pct: number) => void,
    tempo_mode: 'auto' | 'ballad' = 'auto',
  ): Promise<{ job_id: string; song_id: string; job: JobStatus }> =>
    new Promise((resolve, reject) => {
      if (file.size > 95 * 1024 * 1024) {
        reject(new Error('檔案超過 95 MB 上限，請改用壓縮後的音檔（如 mp3 / m4a）'));
        return;
      }
      const fd = new FormData();
      fd.append('file', file);
      fd.append('engine', engine);
      fd.append('beats_per_bar', String(beats_per_bar));
      fd.append('tempo_mode', tempo_mode);

      const xhr = new XMLHttpRequest();
      xhr.open('POST', '/api/jobs/upload');
      xhr.timeout = 900_000;
      xhr.upload.onprogress = (ev) => {
        if (onProgress && ev.lengthComputable) {
          onProgress(Math.min(99, Math.round((ev.loaded / ev.total) * 100)));
        }
      };
      xhr.onerror = () => reject(new Error('上傳中斷，請再試一次'));
      xhr.ontimeout = () => reject(new Error('上傳逾時'));
      xhr.onload = () => {
        try {
          const data = JSON.parse(xhr.responseText);
          if (xhr.status >= 200 && xhr.status < 300) {
            resolve(data);
          } else {
            reject(new Error(data.detail || `上傳失敗 (${xhr.status})`));
          }
        } catch {
          reject(new Error(`上傳失敗 (${xhr.status})`));
        }
      };
      xhr.send(fd);
    }),

  jobStatus: (jobId: string) => jsonFetch<JobStatus>(`/api/jobs/${encodeURIComponent(jobId)}`),

  reanalyseSong: (
    songId: string,
    engine: EngineId,
    beats_per_bar?: number,
    preserve_edits = false,
    tempo_mode: 'auto' | 'ballad' = 'auto',
  ) =>
    jsonFetch<{ job_id: string; song_id: string; job: JobStatus }>(
      `/api/songs/${encodeURIComponent(songId)}/reanalyse`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          engine,
          preserve_edits,
          tempo_mode,
          ...(beats_per_bar ? { beats_per_bar } : {}),
        }),
      },
    ),

  fileUrl: (songId: string, filename: string) =>
    `/api/songs/${encodeURIComponent(songId)}/files/${filename}`,

  simplifySong: (songId: string, force = false) =>
    jsonFetch<{
      ok: boolean;
      exists: boolean;
      sync_map: SyncMap;
      annotations: Record<string, string>;
      dynamics: DynamicMark[];
      line_breaks: number[];
    }>(`/api/songs/${encodeURIComponent(songId)}/simplify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ force }),
    }),

  syncMap: (songId: string, variant: ScoreVariant = 'normal') =>
    jsonFetch<SyncMap>(
      `/api/songs/${encodeURIComponent(songId)}/files/${
        variant === 'simple' ? 'sync_map_simple.json' : 'sync_map.json'
      }`,
      { cache: 'no-store' },
    ),

  musicXml: async (songId: string, variant: ScoreVariant = 'normal'): Promise<string> => {
    const filename = variant === 'simple' ? 'score_simple.musicxml' : 'score.musicxml';
    const res = await fetch(`/api/songs/${encodeURIComponent(songId)}/files/${filename}`, {
      cache: 'no-store',
    });
    if (!res.ok) throw new Error('載入 MusicXML 譜面失敗');
    return res.text();
  },

  editNotes: (songId: string, ops: Record<string, unknown>[], variant: ScoreVariant = 'normal') =>
    jsonFetch<{ ok: boolean; sync_map: SyncMap }>(`/api/songs/${encodeURIComponent(songId)}/edit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ops, commit: true, variant }),
    }),

  setMeter: (
    songId: string,
    beats_per_bar: number,
    measure_index?: number,
    reanalyse = false,
    preserve_edits = false,
  ) =>
    jsonFetch<{ ok: boolean; reanalysing?: boolean; job_id?: string; job?: JobStatus; sync_map?: SyncMap }>(
      `/api/songs/${encodeURIComponent(songId)}/meter`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          beats_per_bar,
          reanalyse,
          preserve_edits,
          ...(measure_index !== undefined ? { measure_index } : {}),
        }),
      },
    ),

  setBpm: (songId: string, bpm: number, variant: ScoreVariant = 'normal') =>
    jsonFetch<{ ok: boolean; sync_map: SyncMap }>(
      `/api/songs/${encodeURIComponent(songId)}/bpm`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ bpm, variant }),
      },
    ),

  setAnnotation: (
    songId: string,
    measure_index: number,
    text: string,
    variant: ScoreVariant = 'normal',
  ) =>
    jsonFetch<{ ok: boolean; annotations: Record<string, string> }>(
      `/api/songs/${encodeURIComponent(songId)}/annotations`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ measure_index, text, variant }),
      },
    ),

  setDynamics: (
    songId: string,
    dynamics: DynamicMark[],
    variant: ScoreVariant = 'normal',
  ) =>
    jsonFetch<{ ok: boolean; dynamics: DynamicMark[] }>(
      `/api/songs/${encodeURIComponent(songId)}/dynamics`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ dynamics, variant }),
      },
    ),

  setSwing: (songId: string, swing: SwingMode, variant: ScoreVariant = 'normal') =>
    jsonFetch<{ ok: boolean; swing: SwingMode }>(
      `/api/songs/${encodeURIComponent(songId)}/swing`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ swing, variant }),
      },
    ),

  setLineBreaks: (
    songId: string,
    line_breaks: number[],
    variant: ScoreVariant = 'normal',
  ) =>
    jsonFetch<{ ok: boolean; line_breaks: number[] }>(
      `/api/songs/${encodeURIComponent(songId)}/line_breaks`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ line_breaks, variant }),
      },
    ),

  listPlaylists: () => jsonFetch<{ items: Playlist[] }>('/api/playlists'),
  createPlaylist: (name: string) =>
    jsonFetch<Playlist>('/api/playlists', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name }),
    }),
  renamePlaylist: (id: string, name: string) =>
    jsonFetch<Playlist>(`/api/playlists/${encodeURIComponent(id)}/rename`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name }),
    }),
  setPlaylistSongs: (id: string, song_ids: string[]) =>
    jsonFetch<Playlist>(`/api/playlists/${encodeURIComponent(id)}/songs`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ song_ids }),
    }),
  deletePlaylist: (id: string) =>
    jsonFetch<{ ok: boolean }>(`/api/playlists/${encodeURIComponent(id)}`, { method: 'DELETE' }),
};
