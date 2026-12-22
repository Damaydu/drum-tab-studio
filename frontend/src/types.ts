export type DrumClass =
  | 'kick'
  | 'snare'
  | 'snare_rim'
  | 'hihat'
  | 'hihat_open'
  | 'hihat_pedal'
  | 'ride'
  | 'ride_bell'
  | 'cymbal'
  | 'crash2'
  | 'china'
  | 'splash'
  | 'tom'
  | 'tom2'
  | 'floor_tom';

export type SubdivisionType = 'straight' | 'triplet' | 'sextuplet' | 'thirtysecond';
export type SwingMode = 'off' | '8th' | '16th';
export type ClickMode = 'quarter' | 'eighth' | 'upbeat';
export type EngineId = 'demucs' | 'dsp';
export type TempoMode = 'auto' | 'ballad';
export type ScoreVariant = 'normal' | 'simple';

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
  auto_filled?: boolean;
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
  variant?: ScoreVariant;
  transcriber_version?: string;
  engine?: string;
  beat_tracker?: string;
  separator_engine?: string;
  title?: string;
  bpm: number;
  beats_per_bar: number;
  duration_ms: number;
  swing: SwingMode;
  youtube_id?: string | null;
  bpm_curve: BpmPoint[];
  measures: MeasureData[];
  annotations?: Record<string, string>;
  dynamics?: DynamicMark[];
  line_breaks?: number[];
}

export type DynamicKind = 'pp' | 'p' | 'mp' | 'mf' | 'f' | 'ff' | 'crescendo' | 'diminuendo' | 'stop';

export interface DynamicMark {
  measure_index: number;
  beat?: number;
  end_measure_index?: number;
  end_beat?: number;
  kind: DynamicKind;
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
  transcriber_version?: string;
  has_new_version?: boolean;
  edited_measures?: number[];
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

export interface MergeReport {
  preserved?: boolean;
  kept_measures?: number[];
  conflicts?: string[];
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
  result?: MergeReport | null;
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
  drumsep?: boolean;
  adtof?: boolean;
  beat_this?: boolean;
  transcriber_version?: string;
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

export interface DrumRowConfig {
  row: DrumClass;
  label: string;
  short: string;
  group: 'cymbals' | 'drums' | 'feet';
  extra?: boolean;
  variants?: Array<{ cls: DrumClass; flam?: boolean; label: string }>;
}

export const CORE_DRUM_ROWS: DrumRowConfig[] = [
  { row: 'cymbal', label: 'Crash', short: 'CR', group: 'cymbals' },
  {
    row: 'hihat',
    label: 'Hi-hat',
    short: 'HH',
    group: 'cymbals',
    variants: [
      { cls: 'hihat', label: 'Hi-hat（閉）' },
      { cls: 'hihat_open', label: 'Hi-hat（開）' },
    ],
  },
  {
    row: 'ride',
    label: 'Ride',
    short: 'RD',
    group: 'cymbals',
    variants: [
      { cls: 'ride', label: 'Ride' },
      { cls: 'ride_bell', label: 'Ride 鈴' },
    ],
  },
  { row: 'tom', label: 'Tom 1', short: 'T1', group: 'drums' },
  { row: 'tom2', label: 'Tom 2', short: 'T2', group: 'drums' },
  {
    row: 'snare',
    label: '小鼓',
    short: 'SD',
    group: 'drums',
    variants: [
      { cls: 'snare', flam: false, label: '小鼓' },
      { cls: 'snare_rim', flam: false, label: '小鼓邊擊' },
      { cls: 'snare', flam: true, label: '小鼓 Flam' },
    ],
  },
  { row: 'floor_tom', label: '落地鼓', short: 'FT', group: 'drums' },
  { row: 'kick', label: '大鼓', short: 'BD', group: 'feet' },
];

export const EXTRA_DRUM_ROWS: DrumRowConfig[] = [
  { row: 'hihat_pedal', label: '踏鈸', short: 'HP', group: 'feet', extra: true },
  { row: 'crash2', label: 'Crash 2', short: 'C2', group: 'cymbals', extra: true },
  { row: 'china', label: 'China', short: 'CH', group: 'cymbals', extra: true },
  { row: 'splash', label: 'Splash', short: 'SP', group: 'cymbals', extra: true },
];

export const ALL_DRUM_ROWS: DrumRowConfig[] = [...CORE_DRUM_ROWS, ...EXTRA_DRUM_ROWS];

export const DRUM_VOICE_LABELS: Record<DrumClass, string> = {
  kick: '大鼓',
  snare: '小鼓',
  snare_rim: '小鼓邊擊',
  hihat: 'Hi-hat',
  hihat_open: 'Hi-hat（開）',
  hihat_pedal: '踏鈸',
  tom: 'Tom 1',
  tom2: 'Tom 2',
  floor_tom: '落地鼓',
  ride: 'Ride',
  ride_bell: 'Ride 鈴',
  cymbal: 'Crash',
  crash2: 'Crash 2',
  china: 'China',
  splash: 'Splash',
};

export function baseVoice(cls: DrumClass): DrumClass {
  if (cls === 'hihat_open') return 'hihat';
  if (cls === 'ride_bell') return 'ride';
  if (cls === 'snare_rim') return 'snare';
  return cls;
}
