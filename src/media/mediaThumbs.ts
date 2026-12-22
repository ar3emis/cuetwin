import type { MediaAsset } from '../types';

/**
 * Poster timestamps for a media-bin card. 1s is a common first-frame skip, but
 * short takes and files that open on black need earlier / later tries.
 */
export function posterTimestamps(asset: Pick<MediaAsset, 'durationFrames' | 'fps'>): number[] {
  const fps = asset.fps && asset.fps > 0 ? asset.fps : 30;
  const dur = (asset.durationFrames || 0) / fps;
  if (dur > 0 && dur < 0.6) return [Math.max(0, dur * 0.25), 0];
  const aroundTenth = dur > 0 ? Math.min(1.2, Math.max(0.2, dur * 0.1)) : 1.2;
  return [...new Set([aroundTenth, 0.4, 1, 0])];
}

function frameToUrl(frame?: { url?: string; dataBase64?: string } | null): string {
  if (!frame) return '';
  if (frame.dataBase64) return `data:image/jpeg;base64,${frame.dataBase64}`;
  return frame.url || '';
}

const scratchMedia = new Set<HTMLMediaElement>();

export function releaseScratchMedia() {
  for (const video of [...scratchMedia]) {
    try {
      video.pause();
    } catch {
      /* ignore */
    }
    video.removeAttribute('src');
    try {
      video.load();
    } catch {
      /* ignore */
    }
    scratchMedia.delete(video);
  }
}

async function posterFromVideoElement(url: string, seconds: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.preload = 'auto';
    video.src = url;
    scratchMedia.add(video);
    const fail = () => {
      cleanup();
      reject(new Error('Could not grab a preview frame.'));
    };
    const timer = window.setTimeout(fail, 8000);
    const cleanup = () => {
      window.clearTimeout(timer);
      video.removeAttribute('src');
      video.load();
      scratchMedia.delete(video);
    };
    video.addEventListener('error', fail);
    video.addEventListener('loadeddata', () => {
      const dur = Number.isFinite(video.duration) ? video.duration : 0;
      const t = dur > 0 ? Math.min(Math.max(0, seconds), Math.max(0, dur - 0.05)) : 0;
      const paint = () => {
        try {
          const w = video.videoWidth || 0;
          const h = video.videoHeight || 0;
          if (w < 2 || h < 2) {
            fail();
            return;
          }
          const canvas = document.createElement('canvas');
          canvas.width = 320;
          canvas.height = Math.max(1, Math.round((320 * h) / w));
          const ctx = canvas.getContext('2d');
          if (!ctx) {
            fail();
            return;
          }
          ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
          const data = canvas.toDataURL('image/jpeg', 0.82);
          cleanup();
          if (!data || data === 'data:,') fail();
          else resolve(data);
        } catch {
          fail();
        }
      };
      if (t <= 0.02) {
        paint();
        return;
      }
      video.addEventListener('seeked', paint, { once: true });
      try {
        video.currentTime = t;
      } catch {
        paint();
      }
    });
  });
}

const posterJobs = new Map<string, Promise<string>>();
const POSTER_LIMIT = 2;
let posterRunning = 0;
const posterWaiters: Array<() => void> = [];

async function withPosterSlot<T>(fn: () => Promise<T>): Promise<T> {
  posterRunning += 1;
  if (posterRunning > POSTER_LIMIT) {
    await new Promise<void>((resolve) => posterWaiters.push(resolve));
  }
  try {
    return await fn();
  } finally {
    posterRunning -= 1;
    posterWaiters.shift()?.();
  }
}

/**
 * One JPEG data URL for the media card. Prefers ffmpeg (works for codecs the
 * Chromium <video> tag cannot paint) and inlines the bytes so the <img> does
 * not depend on a file:// cache path surviving Strict Mode remounts or CSP.
 */
export function grabVideoPoster(asset: MediaAsset): Promise<string> {
  const key = asset.path || asset.id;
  const existing = posterJobs.get(key);
  if (existing) return existing;

  const job = withPosterSlot(async () => {
    const times = posterTimestamps(asset);
    const bridge = window.cuetwin;
    if (bridge?.extractFrames && asset.path) {
      for (const t of times) {
        try {
          const res = await bridge.extractFrames(asset.path, [t], { width: 320 });
          const url = frameToUrl(res?.ok ? res.frames?.[0] : undefined);
          if (url) return url;
        } catch {
          // Try the next timestamp, then the <video> fallback.
        }
      }
    }
    if (asset.url) {
      try {
        return await posterFromVideoElement(asset.url, times[0] ?? 0.4);
      } catch {
        return '';
      }
    }
    return '';
  }).finally(() => {
    posterJobs.delete(key);
  });

  posterJobs.set(key, job);
  return job;
}

const PEAK_BUCKETS = 48;
const decodeCache = new Map<string, Promise<number[] | null>>();

/** Peak envelope from a playable URL when ffmpeg waveform is unavailable. */
export function decodeAudioPeaks(url: string): Promise<number[] | null> {
  const cached = decodeCache.get(url);
  if (cached) return cached;
  const job = (async () => {
    try {
      const res = await fetch(url);
      const bytes = await res.arrayBuffer();
      const Ctx: typeof AudioContext =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      const ctx = new Ctx();
      const buffer = await ctx.decodeAudioData(bytes.slice(0));
      const data = buffer.getChannelData(0);
      const per = Math.max(1, Math.floor(data.length / PEAK_BUCKETS));
      const out: number[] = [];
      let max = 0;
      for (let i = 0; i < PEAK_BUCKETS; i++) {
        let peak = 0;
        const start = i * per;
        for (let j = start; j < start + per && j < data.length; j += 4) {
          const v = Math.abs(data[j]);
          if (v > peak) peak = v;
        }
        out.push(peak);
        if (peak > max) max = peak;
      }
      void ctx.close();
      return max > 0 ? out.map((p) => p / max) : out;
    } catch {
      return null;
    }
  })();
  decodeCache.set(url, job);
  return job;
}

/** Downsample an envelope to a fixed bar count, keeping peaks. */
export function downsamplePeaks(peaks: number[], bars: number): number[] {
  if (!peaks.length) return new Array(bars).fill(0);
  if (peaks.length === bars) return peaks.slice();
  const out = new Array(bars).fill(0);
  const step = peaks.length / bars;
  for (let i = 0; i < bars; i++) {
    const start = Math.floor(i * step);
    const end = Math.max(start + 1, Math.floor((i + 1) * step));
    let peak = 0;
    for (let j = start; j < end && j < peaks.length; j++) {
      if (peaks[j] > peak) peak = peaks[j];
    }
    out[i] = peak;
  }
  return out;
}

export function drawAudioSpectrum(canvas: HTMLCanvasElement, peaks: number[] | null) {
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const cssW = Math.max(1, canvas.clientWidth || 160);
  const cssH = Math.max(1, canvas.clientHeight || 90);
  const pixelW = Math.max(1, Math.round(cssW * dpr));
  const pixelH = Math.max(1, Math.round(cssH * dpr));
  if (canvas.width !== pixelW) canvas.width = pixelW;
  if (canvas.height !== pixelH) canvas.height = pixelH;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  ctx.clearRect(0, 0, pixelW, pixelH);
  ctx.fillStyle = '#071018';
  ctx.fillRect(0, 0, pixelW, pixelH);

  const bars = Math.min(48, Math.max(24, Math.floor(cssW / 3.4)));
  const values = downsamplePeaks(peaks && peaks.length ? peaks : new Array(bars).fill(0.08), bars);
  const gap = Math.max(1, Math.round(dpr));
  const barW = pixelW / bars;
  const gradient = ctx.createLinearGradient(0, 0, 0, pixelH);
  gradient.addColorStop(0, 'rgba(61, 214, 198, 0.95)');
  gradient.addColorStop(1, 'rgba(61, 214, 198, 0.28)');
  ctx.fillStyle = gradient;

  for (let i = 0; i < bars; i++) {
    const v = Math.max(0.04, Math.min(1, values[i] || 0));
    const h = Math.max(2 * dpr, v * pixelH * 0.9);
    const x = i * barW + gap;
    const w = Math.max(1, barW - gap * 2);
    ctx.fillRect(x, pixelH - h, w, h);
  }
}
