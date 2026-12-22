/**
 * Recorded (nominal) frame rate of media, for the timeline-rate hint, the
 * first-clip auto rate and the export's "Same as video".
 *
 * New imports carry `frameRate` from ffprobe's r_frame_rate. Assets imported
 * before that field existed only have `fps` (avg_frame_rate), which for a
 * variable-rate 60 fps screen capture reads ~20, so those are re-probed here
 * once per file (read-only ffprobe) and cached for the session - nothing is
 * written back into the project.
 */
import { useSyncExternalStore } from 'react';
import type { MediaAsset, TimelineClip, Sequence } from '../types';
import { snapTimelineFps } from '../edit/timelineFps';

const probed = new Map<string, number | null>();
const queued = new Set<string>();
const queue: string[] = [];
const listeners = new Set<() => void>();
let version = 0;
let pumping = false;

const keyOf = (p: string) => p.replace(/\\/g, '/').toLowerCase();
const sane = (r: unknown): r is number => typeof r === 'number' && Number.isFinite(r) && r > 0 && r <= 241;

/** Exact NTSC rates, so 29.97 exports as 30000/1001 and not 2997/100. */
export function exactRate(r: number): number {
  for (const [approx, exact] of [[23.976, 24000 / 1001], [29.97, 30000 / 1001], [59.94, 60000 / 1001], [47.952, 48000 / 1001], [119.88, 120000 / 1001]]) {
    if (Math.abs(r - approx) < 0.01) return exact;
  }
  return Math.abs(r - Math.round(r)) < 0.001 ? Math.round(r) : r;
}

export function formatRate(r: number): string {
  const e = exactRate(r);
  return Number.isInteger(e) ? String(e) : e.toFixed(3).replace(/0+$/, '');
}

/** Nominal rate if known now; undefined while unknown (call requestNominalFps). */
export function nominalFpsOf(asset: Pick<MediaAsset, 'path' | 'frameRate'>): number | undefined {
  if (sane(asset.frameRate)) return asset.frameRate;
  const hit = asset.path ? probed.get(keyOf(asset.path)) : undefined;
  return sane(hit) ? hit : undefined;
}

/** True when a probe answered and had no usable rate. */
export function nominalFpsUnavailable(asset: Pick<MediaAsset, 'path' | 'frameRate'>): boolean {
  if (sane(asset.frameRate) || !asset.path) return false;
  const k = keyOf(asset.path);
  return probed.has(k) && probed.get(k) == null;
}

async function pump() {
  if (pumping) return;
  pumping = true;
  try {
    while (queue.length) {
      const path = queue.shift()!;
      const k = keyOf(path);
      let rate: number | null = null;
      try {
        const bridge = typeof window !== 'undefined' ? window.cuetwin : undefined;
        const res = await bridge?.probeMedia?.(path);
        rate = res?.ok && sane(res.frameRate) ? res.frameRate : null;
      } catch {
        rate = null;
      }
      probed.set(k, rate);
      queued.delete(k);
      version++;
      listeners.forEach((fn) => fn());
    }
  } finally {
    pumping = false;
  }
}

export function requestNominalFps(asset: Pick<MediaAsset, 'path' | 'frameRate' | 'kind'>) {
  if (asset.kind !== 'video' || !asset.path || sane(asset.frameRate)) return;
  const k = keyOf(asset.path);
  if (probed.has(k) || queued.has(k)) return;
  queued.add(k);
  queue.push(asset.path);
  void pump();
}

export function subscribeFrameRates(fn: () => void) {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

const getVersion = () => version;
/** Re-render when a background probe lands. */
export function useFrameRateVersion() {
  return useSyncExternalStore(subscribeFrameRates, getVersion, getVersion);
}

/** Video assets used anywhere in the project (open timeline and parked ones). */
export function projectVideoAssets(
  clips: TimelineClip[],
  sequences: Sequence[],
  assets: MediaAsset[],
  activeSequenceId?: string,
): MediaAsset[] {
  const ids = new Set<string>();
  const add = (list?: TimelineClip[]) =>
    (list || []).forEach((c) => {
      if (c.kind === 'video' && c.assetId && !c.freeze) ids.add(c.assetId);
    });
  add(clips);
  sequences.forEach((s) => {
    if (s.id !== activeSequenceId) add(s.clips);
  });
  return assets.filter((a) => ids.has(a.id) && a.kind === 'video');
}

/**
 * Recorded rates of the given video clips, for export "Same as video".
 * `unknown` counts clips whose rate is not known yet (probe pending/failed).
 */
export function clipSourceRates(clips: TimelineClip[], assets: MediaAsset[]) {
  const byId = new Map(assets.map((a) => [a.id, a]));
  const rates: number[] = [];
  let unknown = 0;
  for (const c of clips) {
    if (c.kind !== 'video' || c.freeze || !c.assetId) continue;
    const a = byId.get(c.assetId);
    if (!a) continue;
    requestNominalFps(a);
    const r = nominalFpsOf(a);
    if (r == null) {
      unknown++;
      continue;
    }
    const e = exactRate(r);
    if (!rates.some((x) => Math.abs(x - e) < 0.01)) rates.push(e);
  }
  rates.sort((a, b) => a - b);
  return { rates, unknown };
}

/** Highest timeline rate the project's video wants (snapped to 24/25/30/50/60). */
export function preferredTimelineFps(videoAssets: MediaAsset[]): number | null {
  let best: number | null = null;
  for (const a of videoAssets) {
    requestNominalFps(a);
    const n = nominalFpsOf(a);
    if (n == null) continue;
    const snapped = snapTimelineFps(n, a.fps);
    if (snapped && (best == null || snapped > best)) best = snapped;
  }
  return best;
}
