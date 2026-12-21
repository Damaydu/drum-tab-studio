import { useEffect, useRef, useState } from 'react';
import type { ClockSnapshot } from '../audio/audioEngine';

declare global {
  interface Window {
    YT?: {
      Player: new (el: HTMLElement, opts: Record<string, unknown>) => YTPlayer;
      PlayerState: { UNSTARTED: number; ENDED: number; PLAYING: number; PAUSED: number; BUFFERING: number; CUED: number };
    };
    onYouTubeIframeAPIReady?: () => void;
  }
}

interface YTPlayer {
  playVideo: () => void;
  pauseVideo: () => void;
  seekTo: (s: number, allowSeekAhead: boolean) => void;
  mute: () => void;
  setPlaybackRate: (r: number) => void;
  getPlaybackRate: () => number;
  getAvailablePlaybackRates: () => number[];
  getCurrentTime: () => number;
  getPlayerState: () => number;
  destroy: () => void;
}

let ytApiPromise: Promise<NonNullable<Window['YT']>> | null = null;

function loadYoutubeApi(): Promise<NonNullable<Window['YT']>> {
  if (window.YT?.Player) return Promise.resolve(window.YT);
  if (ytApiPromise) return ytApiPromise;
  ytApiPromise = new Promise((resolve, reject) => {
    const prev = window.onYouTubeIframeAPIReady;
    window.onYouTubeIframeAPIReady = () => {
      prev?.();
      if (window.YT?.Player) resolve(window.YT);
    };
    const script = document.createElement('script');
    script.src = 'https://www.youtube.com/iframe_api';
    script.async = true;
    script.onerror = () => {
      ytApiPromise = null;
      reject(new Error('YouTube IFrame API 無法載入'));
    };
    document.head.appendChild(script);
    window.setTimeout(() => {
      if (!window.YT?.Player) {
        ytApiPromise = null;
        reject(new Error('YouTube IFrame API 載入逾時'));
      }
    }, 15_000);
  });
  return ytApiPromise;
}

interface Props {
  videoId: string;
  getClock: () => ClockSnapshot;
  visible: boolean;
}

/**
 * Muted YouTube visual-only slave player synced to Web Audio master clock (youtube-nocookie.com).
 * Applies periodic drift measurement, adaptive leadS compensation, and rate quantization fallback.
 */
export function YouTubeSyncPane({ videoId, getClock, visible }: Props) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const playerRef = useRef<YTPlayer | null>(null);
  const [driftMs, setDriftMs] = useState<number>(0);
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');

  useEffect(() => {
    if (!visible) return;
    let cancelled = false;
    let timerId: number | null = null;
    let lastSeekAt = 0;
    let leadS = 0.08;

    loadYoutubeApi()
      .then((YT) => {
        if (cancelled || !hostRef.current) return;
        const mount = document.createElement('div');
        hostRef.current.innerHTML = '';
        hostRef.current.appendChild(mount);

        const p = new YT.Player(mount, {
          host: 'https://www.youtube-nocookie.com',
          videoId,
          width: '100%',
          height: '100%',
          playerVars: {
            playsinline: 1,
            mute: 1,
            controls: 0,
            disablekb: 1,
            fs: 0,
            rel: 0,
            iv_load_policy: 3,
            origin: window.location.origin,
          },
          events: {
            onReady: () => {
              if (cancelled) return;
              p.mute();
              playerRef.current = p;
              setStatus('ready');

              timerId = window.setInterval(() => {
                const clk = getClock();
                const now = performance.now();
                const st = p.getPlayerState();
                const ytTime = p.getCurrentTime() || 0;
                const drift = ytTime - clk.pos;
                setDriftMs(Math.round(drift * 1000));

                if (!clk.playing) {
                  if (st === 1 || st === 3) p.pauseVideo();
                  if (Math.abs(drift) > 0.15 && now - lastSeekAt > 350) {
                    p.seekTo(clk.pos, true);
                    lastSeekAt = now;
                  }
                  return;
                }

                // Match closest available playback rate
                const avail = p.getAvailablePlaybackRates?.() || [0.5, 0.75, 1, 1.25, 1.5];
                const closestRate = avail.reduce((best, r) =>
                  Math.abs(r - clk.rate) < Math.abs(best - clk.rate) ? r : best,
                );
                if (Math.abs((p.getPlaybackRate?.() || 1) - closestRate) > 0.01) {
                  p.setPlaybackRate(closestRate);
                }

                if (st !== 1 && st !== 3) {
                  p.playVideo();
                }

                if (Math.abs(drift) > 0.25 && now - lastSeekAt > 1200) {
                  p.seekTo(Math.max(0, clk.pos + leadS * clk.rate), true);
                  lastSeekAt = now;
                  leadS = Math.max(0, Math.min(0.35, leadS - drift * 0.25));
                }
              }, 120);
            },
          },
        });
      })
      .catch(() => {
        if (!cancelled) setStatus('error');
      });

    return () => {
      cancelled = true;
      if (timerId !== null) window.clearInterval(timerId);
      try {
        playerRef.current?.destroy();
      } catch {
        /* ignore */
      }
      playerRef.current = null;
    };
  }, [videoId, visible, getClock]);

  if (!visible) return null;

  return (
    <div className="yt-pane">
      <div className="yt-stage" ref={hostRef} />
      <div className="yt-badge">
        {status === 'ready'
          ? `YouTube 靜音同步 · 誤差 ${driftMs >= 0 ? '+' : ''}${driftMs} ms`
          : status === 'loading'
            ? '載入 YouTube 畫面中…'
            : 'YouTube 畫面無法連線（音軌可正常播放）'}
      </div>
    </div>
  );
}
