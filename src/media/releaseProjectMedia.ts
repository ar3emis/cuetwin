/**
 * Drop Chromium / ffmpeg holds on a project folder so Windows will allow rename.
 */
import { useProjectStore } from '../store/projectStore';
import { pauseScrubWarming, resumeScrubWarming, waitForScrubIdle } from './scrubCache';
import { releaseScratchMedia } from './mediaThumbs';

const listeners = new Set<() => void>();
let held = 0;

export function isMediaHeld() {
  return held > 0;
}

export function subscribeMediaHold(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function emit() {
  listeners.forEach((fn) => fn());
}

function pathMatchesDir(url: string, dir: string) {
  if (!url || !dir) return false;
  let decoded = url;
  try {
    decoded = decodeURIComponent(url);
  } catch {
    /* keep raw */
  }
  const needle = dir.replace(/\\/g, '/').toLowerCase();
  return decoded.replace(/\\/g, '/').toLowerCase().includes(needle);
}

function unloadDomMedia(dir: string) {
  document.querySelectorAll('video, audio, img').forEach((node) => {
    const el = node as HTMLMediaElement & HTMLImageElement;
    const src = String(el.currentSrc || el.src || el.getAttribute('src') || '');
    if (dir && !pathMatchesDir(src, dir)) return;
    if (!src || src.startsWith('data:') || src.startsWith('blob:')) return;
    try {
      if ('pause' in el) el.pause();
    } catch {
      /* ignore */
    }
    el.removeAttribute('src');
    if ('srcObject' in el) el.srcObject = null;
    if (typeof el.load === 'function') {
      try {
        el.load();
      } catch {
        /* ignore */
      }
    }
  });
}

function waitFrames(n: number) {
  return new Promise<void>((resolve) => {
    const step = (left: number) => {
      if (left <= 0) {
        resolve();
        return;
      }
      requestAnimationFrame(() => step(left - 1));
    };
    step(n);
  });
}

export async function withReleasedProjectMedia<T>(dir: string, fn: () => Promise<T>): Promise<T> {
  held += 1;
  emit();
  useProjectStore.getState().setPlaying(false);
  useProjectStore.getState().clearSelectedAssets?.();
  pauseScrubWarming();
  releaseScratchMedia();
  unloadDomMedia(dir);
  await waitFrames(2);
  await new Promise((r) => setTimeout(r, 120));
  await waitForScrubIdle(2000);
  try {
    return await fn();
  } finally {
    held = Math.max(0, held - 1);
    resumeScrubWarming();
    emit();
  }
}
