import type { DrumClass } from '../types';

/**
 * 15-voice procedural OfflineAudioContext drum synthesizer (fallback when MuseScore samples fail to load).
 */

const VOICES: DrumClass[] = [
  'kick',
  'snare',
  'snare_rim',
  'hihat',
  'hihat_open',
  'hihat_pedal',
  'ride',
  'ride_bell',
  'cymbal',
  'crash2',
  'china',
  'splash',
  'tom',
  'tom2',
  'floor_tom',
];

const PEAK_TARGET: Record<DrumClass, number> = {
  kick: 0.72,
  snare: 0.62,
  snare_rim: 0.50,
  hihat: 0.30,
  hihat_open: 0.34,
  hihat_pedal: 0.28,
  ride: 0.30,
  ride_bell: 0.34,
  cymbal: 0.38,
  crash2: 0.38,
  china: 0.40,
  splash: 0.34,
  tom: 0.56,
  tom2: 0.56,
  floor_tom: 0.60,
};

const VOICE_DUR: Record<DrumClass, number> = {
  kick: 0.45,
  snare: 0.30,
  snare_rim: 0.09,
  hihat: 0.08,
  hihat_open: 0.48,
  hihat_pedal: 0.11,
  ride: 0.75,
  ride_bell: 0.90,
  cymbal: 1.35,
  crash2: 1.45,
  china: 1.10,
  splash: 0.65,
  tom: 0.45,
  tom2: 0.50,
  floor_tom: 0.62,
};

function makeNoiseBuffer(ctx: BaseAudioContext, dur: number): AudioBuffer {
  const buf = ctx.createBuffer(1, Math.max(1, Math.round(dur * ctx.sampleRate)), ctx.sampleRate);
  const data = buf.getChannelData(0);
  let seed = 795580957;
  for (let i = 0; i < data.length; i++) {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    data[i] = ((seed >>> 0) / 4294967295) * 2 - 1;
  }
  return buf;
}

function makeEnv(ctx: BaseAudioContext, peak: number, decay: number, attack = 0.0005): GainNode {
  const g = ctx.createGain();
  g.gain.setValueAtTime(0, 0);
  g.gain.linearRampToValueAtTime(peak, attack);
  g.gain.exponentialRampToValueAtTime(Math.max(0.0001, peak * 0.001), attack + decay);
  return g;
}

function makeNoise(ctx: BaseAudioContext, dur: number): AudioBufferSourceNode {
  const s = ctx.createBufferSource();
  s.buffer = makeNoiseBuffer(ctx, dur);
  s.start(0);
  return s;
}

function makeFilter(
  ctx: BaseAudioContext,
  type: BiquadFilterType,
  freq: number,
  q = 0.7,
): BiquadFilterNode {
  const f = ctx.createBiquadFilter();
  f.type = type;
  f.frequency.value = freq;
  f.Q.value = q;
  return f;
}

function makePitchOsc(
  ctx: BaseAudioContext,
  startHz: number,
  endHz: number,
  rampDur: number,
  stopAt: number,
  type: OscillatorType = 'sine',
): OscillatorNode {
  const o = ctx.createOscillator();
  o.type = type;
  o.frequency.setValueAtTime(startHz, 0);
  o.frequency.exponentialRampToValueAtTime(endHz, rampDur);
  o.start(0);
  o.stop(stopAt);
  return o;
}

function addMetallicCluster(ctx: BaseAudioContext, baseHz: number, dur: number, dest: AudioNode) {
  for (const ratio of [2, 3, 4.16, 5.43, 6.79, 8.21]) {
    const o = ctx.createOscillator();
    o.type = 'square';
    o.frequency.value = baseHz * ratio;
    o.connect(dest);
    o.start(0);
    o.stop(dur);
  }
}

function buildVoiceGraph(ctx: OfflineAudioContext, voice: DrumClass, dur: number) {
  const out = ctx.destination;
  switch (voice) {
    case 'kick':
      makePitchOsc(ctx, 150, 48, 0.12, dur).connect(makeEnv(ctx, 1.0, 0.4)).connect(out);
      makeNoise(ctx, 0.015).connect(makeFilter(ctx, 'highpass', 1500)).connect(makeEnv(ctx, 0.45, 0.01)).connect(out);
      break;
    case 'snare':
      makeNoise(ctx, dur).connect(makeFilter(ctx, 'bandpass', 2200, 0.8)).connect(makeEnv(ctx, 0.9, 0.24)).connect(out);
      makePitchOsc(ctx, 220, 145, 0.06, 0.16, 'triangle').connect(makeEnv(ctx, 0.7, 0.14)).connect(out);
      break;
    case 'snare_rim':
      makePitchOsc(ctx, 1150, 720, 0.02, dur, 'triangle').connect(makeEnv(ctx, 0.9, 0.045)).connect(out);
      makeNoise(ctx, 0.03).connect(makeFilter(ctx, 'bandpass', 3200, 2.0)).connect(makeEnv(ctx, 0.6, 0.025)).connect(out);
      break;
    case 'hihat': {
      const hp = makeFilter(ctx, 'highpass', 7200, 0.7);
      hp.connect(makeEnv(ctx, 0.8, 0.06)).connect(out);
      makeNoise(ctx, dur).connect(hp);
      addMetallicCluster(ctx, 320, dur, hp);
      break;
    }
    case 'hihat_pedal': {
      const bp = makeFilter(ctx, 'bandpass', 5800, 1.2);
      bp.connect(makeEnv(ctx, 0.85, 0.085, 0.002)).connect(out);
      makeNoise(ctx, dur).connect(bp);
      addMetallicCluster(ctx, 340, dur, bp);
      break;
    }
    case 'hihat_open': {
      const hp = makeFilter(ctx, 'highpass', 6500, 0.7);
      hp.connect(makeEnv(ctx, 0.85, 0.44)).connect(out);
      makeNoise(ctx, dur).connect(hp);
      addMetallicCluster(ctx, 320, dur, hp);
      break;
    }
    case 'ride': {
      const bp = makeFilter(ctx, 'bandpass', 5200, 1.1);
      bp.connect(makeEnv(ctx, 0.7, 0.68)).connect(out);
      makeNoise(ctx, dur).connect(bp);
      addMetallicCluster(ctx, 410, dur, bp);
      break;
    }
    case 'ride_bell': {
      const env = makeEnv(ctx, 0.85, 0.75);
      env.connect(out);
      for (const hz of [1820, 2740, 3960]) {
        const o = ctx.createOscillator();
        o.type = 'sine';
        o.frequency.value = hz;
        o.connect(env);
        o.start(0);
        o.stop(dur);
      }
      makeNoise(ctx, 0.025).connect(makeFilter(ctx, 'highpass', 4000)).connect(makeEnv(ctx, 0.35, 0.02)).connect(out);
      break;
    }
    case 'cymbal':
    case 'crash2': {
      const hp = makeFilter(ctx, 'highpass', voice === 'crash2' ? 3300 : 3800, 0.5);
      hp.connect(makeEnv(ctx, 0.9, voice === 'crash2' ? 1.25 : 1.15)).connect(out);
      makeNoise(ctx, dur).connect(hp);
      addMetallicCluster(ctx, voice === 'crash2' ? 260 : 290, dur, hp);
      break;
    }
    case 'china': {
      const bp = makeFilter(ctx, 'bandpass', 3100, 0.9);
      bp.connect(makeEnv(ctx, 0.95, 0.9)).connect(out);
      makeNoise(ctx, dur).connect(bp);
      addMetallicCluster(ctx, 235, dur, bp);
      break;
    }
    case 'splash': {
      const hp = makeFilter(ctx, 'highpass', 5600, 0.6);
      hp.connect(makeEnv(ctx, 0.9, 0.55)).connect(out);
      makeNoise(ctx, dur).connect(hp);
      addMetallicCluster(ctx, 480, dur, hp);
      break;
    }
    case 'tom':
      makePitchOsc(ctx, 245, 165, 0.09, dur).connect(makeEnv(ctx, 0.95, 0.38)).connect(out);
      makeNoise(ctx, 0.02).connect(makeFilter(ctx, 'bandpass', 1800)).connect(makeEnv(ctx, 0.25, 0.015)).connect(out);
      break;
    case 'tom2':
      makePitchOsc(ctx, 185, 122, 0.1, dur).connect(makeEnv(ctx, 0.95, 0.42)).connect(out);
      makeNoise(ctx, 0.02).connect(makeFilter(ctx, 'bandpass', 1500)).connect(makeEnv(ctx, 0.25, 0.015)).connect(out);
      break;
    case 'floor_tom':
      makePitchOsc(ctx, 130, 82, 0.12, dur).connect(makeEnv(ctx, 1.0, 0.52)).connect(out);
      makeNoise(ctx, 0.02).connect(makeFilter(ctx, 'bandpass', 1200)).connect(makeEnv(ctx, 0.25, 0.015)).connect(out);
      break;
  }
}

export interface DrumVoiceSample {
  buffer: AudioBuffer;
  gain: number;
  filterHz?: number;
}

export interface DrumKit {
  source: 'musescore' | 'synth';
  voice: (cls: DrumClass, velocity?: number) => DrumVoiceSample | null;
}

export async function buildProceduralDrumKit(sampleRate: number): Promise<DrumKit> {
  const buffers = new Map<DrumClass, AudioBuffer>();
  await Promise.all(
    VOICES.map(async (v) => {
      const dur = VOICE_DUR[v];
      const off = new OfflineAudioContext(1, Math.max(1, Math.round(dur * sampleRate)), sampleRate);
      buildVoiceGraph(off, v, dur);
      const rendered = await off.startRendering();
      const ch = rendered.getChannelData(0);
      let maxAbs = 0;
      for (let i = 0; i < ch.length; i++) maxAbs = Math.max(maxAbs, Math.abs(ch[i]));
      if (maxAbs > 0) {
        const scale = PEAK_TARGET[v] / maxAbs;
        for (let i = 0; i < ch.length; i++) ch[i] *= scale;
      }
      buffers.set(v, rendered);
    }),
  );
  return {
    source: 'synth',
    voice(cls: DrumClass, velocity = 0.72) {
      const buffer = buffers.get(cls);
      if (!buffer) return null;
      return { buffer, gain: Math.max(0.1, Math.min(1.25, velocity)) };
    },
  };
}
