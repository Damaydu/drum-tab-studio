import { PitchShifter } from 'soundtouchjs';
import { api } from '../api';
import {
  SUBDIVISION_DENOM,
  type ClickMode,
  type DrumClass,
  type LoopRange,
  type SyncMap,
} from '../types';
import { loadMuseScoreDrumKit } from './drumKit';
import type { DrumKit } from './drumSynth';

type StemName = 'original' | 'drums' | 'no_drums';

function snapBalance(v: number): number {
  if (!Number.isFinite(v)) return 0;
  const clamped = Math.max(-1, Math.min(1, v));
  return Math.abs(clamped) < 0.03 ? 0 : Math.round(clamped * 100) / 100;
}

function softClipCurve(n = 4097): Float32Array<ArrayBuffer> {
  const arr = new Float32Array(new ArrayBuffer(n * 4));
  const knee = 0.82;
  for (let i = 0; i < n; i++) {
    const x = ((i / (n - 1)) * 2 - 1) * 2;
    const ax = Math.abs(x);
    arr[i] = ax <= knee ? x : Math.sign(x) * (knee + (1 - knee) * Math.tanh((ax - knee) / (1 - knee)));
  }
  return arr;
}

export interface ClockSnapshot {
  playing: boolean;
  pos: number;
  rate: number;
  duration: number;
}

export class DrumSyncAudioEngine {
  private ctx: AudioContext;
  private masterGain: GainNode;
  private stemBus: GainNode;
  private clickGain: GainNode;
  private drumGain: GainNode;

  private buffers = new Map<StemName, AudioBuffer>();
  private stemGains = new Map<StemName, GainNode>();
  private activeSources: AudioBufferSourceNode[] = [];
  private openHiHatNodes: Array<{ src: AudioBufferSourceNode; gain: GainNode }> = [];
  private shifter: PitchShifter | null = null;

  private kit: DrumKit | null = null;
  private kitLoading: Promise<DrumKit> | null = null;

  private songId = '';
  private syncMap: SyncMap | null = null;

  private _playing = false;
  private _countingIn = false;
  private _rate = 1.0;
  private _balance = 0.0; // -1 = backing only (no_drums), 0 = original mix, +1 = drums only
  private _scoreDrums = false; // "譜面" mode: replace audio drums with MuseScore sampled score drums
  private _repeatSong = false; // "單曲循環" whole-song repeat
  private _countInEnabled = false; // "預備拍" toggle
  private _masterVolume = 1.0;
  private _metronomeOn = false;
  private _clickVolume = 0.55;
  private _clickMode: ClickMode = 'quarter';
  private _loop: LoopRange | null = null;

  private pausedAt = 0;
  private startCtxTime = 0;
  private offsetAtStart = 0;
  private schedulerId: number | null = null;
  private countInTimerId: number | null = null;
  private lastScheduledPos = -1;

  public onEnded: (() => void) | null = null;

  constructor() {
    this.ctx = new AudioContext();
    this.masterGain = this.ctx.createGain();
    this.masterGain.gain.value = this._masterVolume;
    this.masterGain.connect(this.ctx.destination);

    this.stemBus = this.ctx.createGain();
    this.stemBus.connect(this.masterGain);

    this.clickGain = this.ctx.createGain();
    this.clickGain.gain.value = this._clickVolume;
    this.clickGain.connect(this.masterGain);

    // Score drum bus -> gentle soft-clipper -> master
    this.drumGain = this.ctx.createGain();
    const pad = this.ctx.createGain();
    pad.gain.value = 0.72;
    const limiter = this.ctx.createWaveShaper();
    limiter.curve = softClipCurve();
    this.drumGain.connect(pad).connect(limiter).connect(this.masterGain);

    this.updateMixGains();
    void this.ensureKit();
    (window as unknown as Record<string, unknown>).__engine = this;
  }

  private ensureKit(): Promise<DrumKit> {
    if (this.kit) return Promise.resolve(this.kit);
    if (!this.kitLoading) {
      this.kitLoading = loadMuseScoreDrumKit(this.ctx).then((k) => {
        this.kit = k;
        return k;
      });
    }
    return this.kitLoading;
  }

  public get kitSource(): 'musescore' | 'synth' | 'loading' {
    return this.kit ? this.kit.source : 'loading';
  }

  public setSyncMap(sm: SyncMap | null) {
    this.syncMap = sm;
  }

  public async loadSong(
    songId: string,
    onProgress?: (label: string, pct: number) => void,
  ): Promise<number> {
    this.stop();
    this.songId = songId;
    this.buffers.clear();
    this.pausedAt = 0;

    onProgress?.('載入原曲音軌…', 15);
    await this.loadStem('original');
    onProgress?.('載入鼓軌、伴奏與 MuseScore 鼓組…', 55);
    await Promise.allSettled([
      this.loadStem('drums'),
      this.loadStem('no_drums'),
      this.ensureKit(),
    ]);
    onProgress?.('音訊準備完成', 100);
    return this.duration;
  }

  private async loadStem(stem: StemName): Promise<AudioBuffer> {
    if (this.buffers.has(stem)) return this.buffers.get(stem)!;
    let res = await fetch(api.fileUrl(this.songId, `${stem}.m4a`));
    if (!res.ok) {
      res = await fetch(api.fileUrl(this.songId, `${stem}.wav`));
    }
    if (!res.ok) throw new Error(`無法載入音軌 ${stem}`);
    const ab = await res.arrayBuffer();
    const decoded = await this.ctx.decodeAudioData(ab);
    this.buffers.set(stem, decoded);
    return decoded;
  }

  public get duration(): number {
    return this.buffers.get('original')?.duration ?? 0;
  }

  public get playing(): boolean {
    return this._playing || this._countingIn;
  }

  public get rate(): number {
    return this._rate;
  }

  public get balance(): number {
    return this._balance;
  }

  public get scoreDrums(): boolean {
    return this._scoreDrums;
  }

  public get repeatSong(): boolean {
    return this._repeatSong;
  }

  public get countInEnabled(): boolean {
    return this._countInEnabled;
  }

  public get metronomeOn(): boolean {
    return this._metronomeOn;
  }

  public get clickMode(): ClickMode {
    return this._clickMode;
  }

  public get masterVolume(): number {
    return this._masterVolume;
  }

  public get loop(): LoopRange | null {
    return this._loop;
  }

  public position(): number {
    if (!this._playing) return this.pausedAt;
    const elapsed = (this.ctx.currentTime - this.startCtxTime) * this._rate;
    let pos = this.offsetAtStart + elapsed;
    if (this._loop && this._loop.endS > this._loop.startS + 0.05) {
      const len = this._loop.endS - this._loop.startS;
      if (pos >= this._loop.endS) {
        pos = this._loop.startS + ((pos - this._loop.startS) % len);
      }
    } else if (this._repeatSong && this.duration > 0.1 && pos >= this.duration) {
      pos = pos % this.duration;
    }
    return Math.max(0, Math.min(this.duration || pos, pos));
  }

  public clock(): ClockSnapshot {
    return {
      playing: this._playing,
      pos: this.position(),
      rate: this._rate,
      duration: this.duration,
    };
  }

  public setMasterVolume(v: number) {
    this._masterVolume = Math.max(0, Math.min(1, v));
    this.masterGain.gain.setTargetAtTime(this._masterVolume, this.ctx.currentTime, 0.015);
  }

  public setClickVolume(v: number) {
    this._clickVolume = Math.max(0, Math.min(1, v));
    this.clickGain.gain.setTargetAtTime(this._clickVolume, this.ctx.currentTime, 0.015);
  }

  public setMetronome(on: boolean) {
    this._metronomeOn = on;
  }

  public setClickMode(mode: ClickMode) {
    this._clickMode = mode;
  }

  public setRepeatSong(on: boolean) {
    this._repeatSong = on;
    if (this._playing && !this._loop) {
      this.startAt(this.position());
    }
  }

  public setCountInEnabled(on: boolean) {
    this._countInEnabled = on;
  }

  public setBalance(v: number) {
    const next = snapBalance(v);
    const prevBucket = this.dominantStem(this._balance);
    this._balance = next;
    this.updateMixGains();
    if (this._playing && this._rate !== 1.0 && prevBucket !== this.dominantStem(next)) {
      this.startAt(this.position());
    }
  }

  public setScoreDrums(on: boolean) {
    if (this._scoreDrums === on) return;
    this._scoreDrums = on;
    this.updateMixGains();
    if (this._playing && this._rate !== 1.0) {
      this.startAt(this.position());
    }
  }

  public setRate(rate: number) {
    const clamped = Math.max(0.25, Math.min(2.0, Math.round(rate * 100) / 100));
    if (clamped === this._rate) return;
    const pos = this.position();
    this._rate = clamped;
    if (this._playing) {
      this.startAt(pos);
    }
  }

  public setLoop(loop: LoopRange | null) {
    const pos = this.position();
    this._loop = loop && loop.endS - loop.startS > 0.05 ? loop : null;
    if (this._playing) {
      const target =
        this._loop && (pos < this._loop.startS || pos >= this._loop.endS)
          ? this._loop.startS
          : pos;
      this.startAt(target);
    }
  }

  public async play(fromSeconds?: number): Promise<void> {
    if (this.ctx.state !== 'running') {
      await this.ctx.resume();
    }
    let pos = fromSeconds !== undefined ? fromSeconds : this.pausedAt;
    if (this._loop && (pos < this._loop.startS || pos >= this._loop.endS)) {
      pos = this._loop.startS;
    }
    if (pos >= this.duration - 0.05) pos = this._loop ? this._loop.startS : 0;

    if (this._countInEnabled && !this._playing) {
      this.pausedAt = pos;
      await this.runCountInThenPlay(pos);
      return;
    }
    this.startAt(pos);
  }

  private async runCountInThenPlay(pos: number): Promise<void> {
    this.cancelCountIn();
    this._countingIn = true;
    const bpm = (this.syncMap?.bpm || 120) * this._rate;
    const bpb = this.syncMap?.beats_per_bar || 4;
    const beatS = 60 / Math.max(25, bpm);
    const now = this.ctx.currentTime + 0.04;
    for (let i = 0; i < bpb; i++) {
      this.scheduleClickAt(now + i * beatS, i === 0, false);
    }
    const delayMs = Math.round(bpb * beatS * 1000);
    await new Promise<void>((resolve) => {
      this.countInTimerId = window.setTimeout(() => {
        this.countInTimerId = null;
        if (this._countingIn) {
          this._countingIn = false;
          this.startAt(pos);
        }
        resolve();
      }, delayMs);
    });
  }

  private cancelCountIn() {
    if (this.countInTimerId !== null) {
      window.clearTimeout(this.countInTimerId);
      this.countInTimerId = null;
    }
    this._countingIn = false;
  }

  public pause(): void {
    this.cancelCountIn();
    if (!this._playing) return;
    this.pausedAt = this.position();
    this.teardownPlayback();
    this._playing = false;
  }

  public stop(): void {
    this.cancelCountIn();
    this.teardownPlayback();
    this._playing = false;
    this.pausedAt = 0;
  }

  public seek(seconds: number): void {
    const clamped = Math.max(0, Math.min(this.duration, seconds));
    this.pausedAt = clamped;
    if (this._playing) {
      this.startAt(clamped);
    }
  }

  /** Play a single preview hit using the MuseScore acoustic kit */
  public async auditionVoice(cls: DrumClass, velocity = 0.85): Promise<void> {
    if (this.ctx.state !== 'running') {
      await this.ctx.resume();
    }
    await this.ensureKit();
    this.triggerKitVoice(cls, this.ctx.currentTime, velocity);
  }

  private dominantStem(bal: number): StemName {
    if (this._scoreDrums) {
      return this.buffers.has('no_drums') ? 'no_drums' : 'original';
    }
    if (bal <= -0.5 && this.buffers.has('no_drums')) return 'no_drums';
    if (bal >= 0.5 && this.buffers.has('drums')) return 'drums';
    return 'original';
  }

  private updateMixGains() {
    const now = this.ctx.currentTime;
    const t = this._balance; // -1 = backing only, 0 = 50/50, +1 = drums only

    if (this._scoreDrums) {
      // Score drum mode: mix drumless backing (left) vs MuseScore sampled score drums (right)
      const backingGain = Math.max(0, Math.min(1, 1 - t));
      const scoreGain = Math.max(0, Math.min(1.15, 1 + t));
      this.stemBus.gain.setTargetAtTime(backingGain, now, 0.015);
      this.drumGain.gain.setTargetAtTime(scoreGain, now, 0.015);
      for (const [stem, node] of this.stemGains.entries()) {
        node.gain.setTargetAtTime(stem === 'no_drums' ? 1 : 0, now, 0.015);
      }
      return;
    }

    this.stemBus.gain.setTargetAtTime(1.0, now, 0.015);
    this.drumGain.gain.setTargetAtTime(0.95, now, 0.015);

    const targetGains: Record<StemName, number> = {
      original: 1 - Math.abs(t),
      drums: Math.max(0, t),
      no_drums: Math.max(0, -t),
    };
    for (const [stem, node] of this.stemGains.entries()) {
      node.gain.setTargetAtTime(targetGains[stem] ?? 0, now, 0.015);
    }
  }

  private startAt(posSeconds: number) {
    this.teardownPlayback();
    if (!this.buffers.has('original')) return;

    this.offsetAtStart = posSeconds;
    this.startCtxTime = this.ctx.currentTime;
    this._playing = true;
    this.lastScheduledPos = posSeconds - 0.001;
    this.updateMixGains();

    if (Math.abs(this._rate - 1.0) < 0.001) {
      const stems: StemName[] = ['original', 'drums', 'no_drums'];
      for (const stem of stems) {
        const buf = this.buffers.get(stem);
        if (!buf) continue;
        const src = this.ctx.createBufferSource();
        src.buffer = buf;
        if (this._loop) {
          src.loop = true;
          src.loopStart = this._loop.startS;
          src.loopEnd = Math.min(this._loop.endS, buf.duration);
        } else if (this._repeatSong) {
          src.loop = true;
          src.loopStart = 0;
          src.loopEnd = buf.duration;
        }
        const g = this.ctx.createGain();
        this.stemGains.set(stem, g);
        src.connect(g).connect(this.stemBus);
        src.start(this.startCtxTime, posSeconds);
        if (stem === 'original' && !this._loop && !this._repeatSong) {
          src.onended = () => {
            if (this._playing && this.position() >= this.duration - 0.08) {
              this.stop();
              this.onEnded?.();
            }
          };
        }
        this.activeSources.push(src);
      }
      this.updateMixGains();
    } else {
      const stem = this.dominantStem(this._balance);
      const buf = this.buffers.get(stem) ?? this.buffers.get('original')!;
      const shifter = new PitchShifter(this.ctx, buf, 4096, () => {
        if (this.shifter === shifter && this._playing) {
          if (this._loop) {
            this.startAt(this._loop.startS);
          } else if (this._repeatSong) {
            this.startAt(0);
          } else {
            this.stop();
            this.onEnded?.();
          }
        }
      });
      shifter.tempo = this._rate;
      shifter.pitch = 1.0;
      shifter.percentagePlayed = Math.max(0, Math.min(0.999, posSeconds / Math.max(buf.duration, 0.1)));
      shifter.connect(this.stemBus);
      this.shifter = shifter;
    }

    this.schedulerId = window.setInterval(() => this.schedulerTick(), 25);
  }

  private schedulerTick() {
    if (!this._playing) return;
    const nowPos = this.position();

    if (this.shifter && this._loop && nowPos >= this._loop.endS - 0.04) {
      this.startAt(this._loop.startS);
      return;
    }

    const lookaheadSongS = 0.12 * this._rate;
    const windowStart = this.lastScheduledPos;
    const windowEnd = nowPos + lookaheadSongS;

    if (windowEnd < windowStart) {
      this.lastScheduledPos = nowPos - 0.001;
      return;
    }

    if (this.syncMap) {
      if (this._metronomeOn) {
        this.scheduleMetronomeInWindow(windowStart, windowEnd, nowPos);
      }
      if (this._scoreDrums && this.kit) {
        this.scheduleScoreDrumsInWindow(windowStart, windowEnd, nowPos);
      }
    }

    this.lastScheduledPos = windowEnd;
  }

  private scheduleMetronomeInWindow(winStart: number, winEnd: number, nowPos: number) {
    if (!this.syncMap) return;
    const nowCtx = this.ctx.currentTime;
    const mode = this._clickMode;
    const subDiv = mode === 'quarter' ? 1 : 2;

    for (const m of this.syncMap.measures) {
      const mStart = m.start_ms / 1000;
      const mEnd = m.end_ms / 1000;
      if (mEnd < winStart || mStart > winEnd) continue;
      const bpb = m.beats_per_bar || this.syncMap.beats_per_bar || 4;
      const beatDur = (mEnd - mStart) / bpb;
      for (let b = 0; b < bpb; b++) {
        for (let s = 0; s < subDiv; s++) {
          // Upbeat mode ("八分反拍"): click ONLY on the "&" offbeat (s === 1)
          if (mode === 'upbeat' && s === 0) continue;
          const beatPos = mStart + (b + s / subDiv) * beatDur;
          if (beatPos > winStart && beatPos <= winEnd) {
            const whenCtx = nowCtx + Math.max(0, (beatPos - nowPos) / this._rate);
            const isDownbeat = mode === 'upbeat' ? b === 0 : b === 0 && s === 0;
            const isSub = mode === 'eighth' && s > 0;
            this.scheduleClickAt(whenCtx, isDownbeat, isSub);
          }
        }
      }
    }
  }

  private scheduleClickAt(whenCtx: number, isDownbeat: boolean, isSub = false) {
    const osc = this.ctx.createOscillator();
    const gain = this.ctx.createGain();
    osc.type = 'triangle';
    osc.frequency.value = isDownbeat ? 1760 : isSub ? 920 : 1240;
    gain.gain.setValueAtTime(0.001, whenCtx);
    gain.gain.linearRampToValueAtTime(isDownbeat ? 0.85 : isSub ? 0.30 : 0.52, whenCtx + 0.002);
    gain.gain.exponentialRampToValueAtTime(0.0005, whenCtx + (isSub ? 0.028 : 0.042));
    osc.connect(gain).connect(this.clickGain);
    osc.start(whenCtx);
    osc.stop(whenCtx + 0.055);
  }

  private scheduleScoreDrumsInWindow(winStart: number, winEnd: number, nowPos: number) {
    if (!this.syncMap || !this.kit) return;
    const nowCtx = this.ctx.currentTime;
    const swing = this.syncMap.swing;

    for (const m of this.syncMap.measures) {
      if (m.hidden) continue;
      const mStart = m.start_ms / 1000;
      const mEnd = m.end_ms / 1000;
      if (mEnd < winStart - 0.1 || mStart > winEnd + 0.1) continue;
      const bpb = m.beats_per_bar || this.syncMap.beats_per_bar || 4;
      const beatDur = (mEnd - mStart) / bpb;

      for (const note of m.notes) {
        const qp = note.quantized_position;
        const denom = SUBDIVISION_DENOM[qp.subdivision_type] || 4;
        let frac = qp.subdivision / denom;
        if (swing === '8th' && denom === 4 && qp.subdivision === 2) {
          frac = 2 / 3;
        } else if (swing === '16th' && denom === 4 && (qp.subdivision === 1 || qp.subdivision === 3)) {
          frac = (qp.subdivision - 1) / 4 + (2 / 3) * 0.5;
        }
        const hitPos = mStart + (qp.beat - 1 + frac) * beatDur;
        if (hitPos > winStart && hitPos <= winEnd) {
          const whenCtx = nowCtx + Math.max(0, (hitPos - nowPos) / this._rate);
          const vel = note.ghost ? 0.24 : note.accent ? 1.12 : note.velocity || 0.76;
          if (note.flam) {
            this.triggerKitVoice(note.drum_class, Math.max(nowCtx, whenCtx - 0.025), vel * 0.45);
          } else if (note.drag) {
            this.triggerKitVoice(note.drum_class, Math.max(nowCtx, whenCtx - 0.05), vel * 0.4);
            this.triggerKitVoice(note.drum_class, Math.max(nowCtx, whenCtx - 0.025), vel * 0.45);
          }
          if (note.roll > 0) {
            const reps = Math.min(6, 2 ** note.roll);
            const step = (beatDur / 2 / this._rate) / reps;
            for (let r = 0; r < reps; r++) {
              this.triggerKitVoice(note.drum_class, whenCtx + r * step, vel * (r === 0 ? 1 : 0.8));
            }
          } else {
            this.triggerKitVoice(note.drum_class, whenCtx, vel);
          }
        }
      }
    }
  }

  private chokeOpenHiHat(whenCtx: number) {
    if (!this.openHiHatNodes.length) return;
    const t = Math.max(this.ctx.currentTime, whenCtx);
    for (const item of this.openHiHatNodes) {
      try {
        item.gain.gain.cancelScheduledValues(t);
        item.gain.gain.setValueAtTime(item.gain.gain.value || 0.5, t);
        item.gain.gain.exponentialRampToValueAtTime(0.0005, t + 0.018);
        item.src.stop(t + 0.022);
      } catch {
        /* already stopped */
      }
    }
    this.openHiHatNodes = [];
  }

  private triggerKitVoice(cls: DrumClass, whenCtx: number, velocity: number) {
    if (!this.kit) return;
    if (cls === 'hihat' || cls === 'hihat_pedal') {
      this.chokeOpenHiHat(whenCtx);
    }
    const v = this.kit.voice(cls, velocity);
    if (!v) return;
    const src = this.ctx.createBufferSource();
    src.buffer = v.buffer;
    const g = this.ctx.createGain();
    g.gain.setValueAtTime(v.gain, whenCtx);

    if (v.filterHz) {
      const lpf = this.ctx.createBiquadFilter();
      lpf.type = 'lowpass';
      lpf.frequency.value = v.filterHz;
      src.connect(lpf).connect(g).connect(this.drumGain);
    } else {
      src.connect(g).connect(this.drumGain);
    }

    if (cls === 'hihat_open') {
      const entry = { src, gain: g };
      this.openHiHatNodes.push(entry);
      src.onended = () => {
        this.openHiHatNodes = this.openHiHatNodes.filter((x) => x !== entry);
      };
    }

    src.start(whenCtx);
  }

  private teardownPlayback() {
    if (this.schedulerId !== null) {
      window.clearInterval(this.schedulerId);
      this.schedulerId = null;
    }
    this.chokeOpenHiHat(this.ctx.currentTime);
    for (const src of this.activeSources) {
      try {
        src.onended = null;
        src.stop();
        src.disconnect();
      } catch {
        /* ignore */
      }
    }
    this.activeSources = [];
    this.stemGains.clear();
    if (this.shifter) {
      try {
        this.shifter.disconnect();
      } catch {
        /* ignore */
      }
      this.shifter = null;
    }
  }

  public dispose() {
    this.cancelCountIn();
    this.teardownPlayback();
    this.ctx.close().catch(() => {});
  }
}
