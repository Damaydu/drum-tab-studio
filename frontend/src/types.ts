export type DrumClass =
  | 'kick'
  | 'snare'
  | 'snare_rim'
  | 'hihat'
  | 'hihat_open'
  | 'ride'
  | 'ride_bell'
  | 'cymbal'
  | 'tom'
  | 'tom2'
  | 'floor_tom';

export type SubdivisionType = 'straight' | 'triplet' | 'sextuplet' | 'thirtysecond';
export type SwingMode = 'off' | '8th' | '16th';
export type ScoreMixMode = 'off' | 'solo' | 'with_band';
export type EngineId = 'demucs' | 'dsp';

export interface QuantizedPosition {
  beat: number;
  subdivision: number;
  subdivision_type: SubdivisionType;
}

export interface DrumNote {
  drum_class: DrumClass;
  original_time_ms: number;
  velocity: number;
  flam: boolean;
  ghost: boolean;
  accent: boolean;
  roll: number;
  drag: boolean;
  quantized_position: QuantizedPosition;
}

export interface MeasureData {
  measure_index: number;
  start_ms: number;
  end_ms: number;
  beats_per_bar: number;
  pickup: boolean;
  hidden?: boolean;
  notes: DrumNote[];
}

export interface BpmPoint {
  time_ms: number;
  bpm: number;
}

export interface SyncMap {
  version?: number;
  engine?: string;
  separator_engine?: string;
  title?: string;
  bpm: number;
  beats_per_bar: number;
  duration_ms: number;
  swing: SwingMode;
  youtube_id?: string | null;
  bpm_curve: BpmPoint[];
  measures: MeasureData[];
}

export interface DynamicMark {
  measure_index: number;
  kind: 'pp' | 'p' | 'mp' | 'mf' | 'f' | 'ff' | 'crescendo' | 'diminuendo' | 'stop';
}

export interface Song {
  song_id: string;
  title: string;
  duration_ms: number;
  bpm: number;
  beats_per_bar: number;
  measures: number;
  youtube_id?: string | null;
  source_url?: string | null;
  engine: string;
  swing: SwingMode;
  annotations: Record<string, string>;
  dynamics: DynamicMark[];
  line_breaks: number[];
  sort_order: number;
  demo: boolean;
  created_at: number;
}

export interface Playlist {
  id: string;
  name: string;
  song_ids: string[];
  created_at: number;
}

export interface JobStatus {
  job_id: string;
  song_id: string;
  status: 'queued' | 'running' | 'completed' | 'failed';
  progress: number;
  stage: string;
  engine: EngineId;
  title?: string;
  error?: string | null;
}

export interface EngineInfo {
  id: EngineId;
  name: string;
  description: string;
  available: boolean;
}

export interface EngineStatus {
  ffmpeg: boolean;
  yt_dlp: boolean;
  cookies_configured?: boolean;
  engines: EngineInfo[];
  default_engine: EngineId;
}

export interface ExportFoldOptions {
  repeats: boolean;
  endings: boolean;
  simile: boolean;
}

export interface LoopRange {
  startMeasure: number;
  endMeasure: number;
  startS: number;
  endS: number;
}

export const SUBDIVISION_DENOM: Record<SubdivisionType, number> = {
  straight: 4,
  triplet: 3,
  sextuplet: 6,
  thirtysecond: 8,
};

export const DRUM_ROWS: Array<{
  row: DrumClass;
  label: string;
  short: string;
  group: 'cymbals' | 'drums' | 'feet';
  variants?: Array<{ cls: DrumClass; flam?: boolean; label: string }>;
}> = [
  { row: 'cymbal', label: 'Crash 鈸', short: 'CR', group: 'cymbals' },
  {
    row: 'ride',
    label: 'Ride / Bell',
    short: 'RD',
    group: 'cymbals',
    variants: [
      { cls: 'ride', label: 'Ride' },
      { cls: 'ride_bell', label: 'Bell' },
    ],
  },
  {
    row: 'hihat',
    label: 'Hi-Hat 開/合',
    short: 'HH',
    group: 'cymbals',
    variants: [
      { cls: 'hihat', label: '閉合' },
      { cls: 'hihat_open', label: '開放' },
    ],
  },
  { row: 'tom', label: '高筒鼓 Tom 1', short: 'T1', group: 'drums' },
  { row: 'tom2', label: '中筒鼓 Tom 2', short: 'T2', group: 'drums' },
  {
    row: 'snare',
    label: '小鼓 Snare / Rim',
    short: 'SD',
    group: 'drums',
    variants: [
      { cls: 'snare', flam: false, label: 'Snare' },
      { cls: 'snare_rim', flam: false, label: 'Rim' },
      { cls: 'snare', flam: true, label: 'Flam' },
    ],
  },
  { row: 'floor_tom', label: '落地鼓 Floor Tom', short: 'FT', group: 'drums' },
  { row: 'kick', label: '大鼓 Kick', short: 'BD', group: 'feet' },
];
