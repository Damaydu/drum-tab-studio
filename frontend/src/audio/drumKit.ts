import type { DrumClass } from '../types';
import { buildProceduralDrumKit, type DrumKit } from './drumSynth';

interface KitManifestVoice {
  midi: number;
  source_sample: string;
  ogg: string;
  m4a: string;
  duration_ms: number;
  gain: number;
}

interface KitManifest {
  name: string;
  license: string;
  version: number;
  voices: Record<DrumClass, KitManifestVoice>;
}

function preferOgg(): boolean {
  try {
    const a = document.createElement('audio');
    return Boolean(a.canPlayType('audio/ogg; codecs="vorbis"'));
  } catch {
    return true;
  }
}

/**
 * Loads the bundled MIT-licensed MuseScore_General 15-voice acoustic drumkit
 * from `/drumkit/kit.json`, preferring `.ogg` with automatic `.m4a` Safari fallback,
 * and falling back to the 15-voice procedural synth if offline/unavailable.
 */
export async function loadMuseScoreDrumKit(ctx: AudioContext): Promise<DrumKit> {
  const fallback = await buildProceduralDrumKit(ctx.sampleRate);

  try {
    const manifestRes = await fetch('/drumkit/kit.json', { cache: 'force-cache' });
    if (!manifestRes.ok) return fallback;
    const manifest = (await manifestRes.json()) as KitManifest;
    if (!manifest?.voices) return fallback;

    const useOgg = preferOgg();
    const buffers = new Map<DrumClass, { buffer: AudioBuffer; gain: number }>();

    const entries = Object.entries(manifest.voices) as Array<[DrumClass, KitManifestVoice]>;
    await Promise.all(
      entries.map(async ([cls, info]) => {
        const primary = useOgg ? info.ogg : info.m4a;
        const secondary = useOgg ? info.m4a : info.ogg;
        for (const fname of [primary, secondary]) {
          try {
            const res = await fetch(`/drumkit/${fname}`, { cache: 'force-cache' });
            if (!res.ok) continue;
            const ab = await res.arrayBuffer();
            const decoded = await ctx.decodeAudioData(ab.slice(0));
            buffers.set(cls, { buffer: decoded, gain: info.gain ?? 1.0 });
            return;
          } catch {
            // Try fallback codec
          }
        }
      }),
    );

    if (buffers.size === 0) return fallback;

    return {
      source: 'musescore',
      voice(cls: DrumClass, velocity = 0.75) {
        const entry = buffers.get(cls);
        if (!entry) return fallback.voice(cls, velocity);
        const vel = Math.max(0.12, Math.min(1.25, velocity));
        // Natural dynamic brightness curve: ghost hits sound softer/warmer, accents cut cleanly
        let filterHz: number | undefined;
        if (vel < 0.35) {
          filterHz = 3600 + vel * 6000;
        } else if (vel < 0.65) {
          filterHz = 8500 + (vel - 0.35) * 18000;
        }
        return {
          buffer: entry.buffer,
          gain: entry.gain * Math.pow(vel, 1.15),
          filterHz,
        };
      },
    };
  } catch {
    return fallback;
  }
}
