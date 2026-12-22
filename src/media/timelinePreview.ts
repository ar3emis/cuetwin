import { useSyncExternalStore } from 'react';
import type { MediaAsset, ThumbnailStrip, WaveformData } from '../types';

/**
 * Filmstrip tiles and audio envelopes for the timeline, cached per source file.
 *
 * Both are expensive to produce (ffmpeg has to seek or decode) and completely
 * determined by the file on disk, so they belong to the *asset*, not to any one
 * clip: splitting a recording into thirty clips must not mean thirty ffmpeg
 * runs. Results are kept out of the project store deliberately - they are
 * derived data that would bloat every autosave and every undo snapshot, and
 * they can always be rebuilt from the file.
 *
 * The store is a plain module-level map plus a subscriber set so components can
 * read it through useSyncExternalStore; a Zustand slice would give the same
 * behaviour at the cost of re-rendering the whole editor on every tile.
 */

export interface Filmstrip {
  /** Source width / height, so tiles can be sized before any image loads. */
  aspect: number;
  /** Sampled moments, ascending. Covers only the range that was requested. */
  tiles: Array<{ seconds: number; url: string }>;
}

/** The span of source a clip shows, in seconds. */
export interface SourceRange {
  startSeconds: number;
  endSeconds: number;
}

export interface Waveform {
  durationSeconds: number;
  /** 0-1 amplitude per equal slice of the source. */
  peaks: number[];
}

export type PreviewJob<T> =
  | { status: 'loading' }
  | { status: 'ready'; value: T }
  | { status: 'failed'; error?: string };

type Entry<T> = PreviewJob<T>;

const filmstrips = new Map<string, Entry<Filmstrip>>();
const lastReadyByPath = new Map<string, Filmstrip>();
const MAX_CACHED_FILMSTRIPS = 128;
const waveforms = new Map<string, Entry<Waveform>>();
const waveformQueue: Array<{ key: string; run: () => Promise<void> }> = [];
const waveformAttempts = new Map<string, number>();
const waveformRetries = new Map<string, ReturnType<typeof setTimeout>>();
let waveformRunning = 0;
const listeners = new Set<() => void>();

function emit() {
  listeners.forEach((l) => l());
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function subscribeFilmstrips(listener: () => void) {
  return subscribe(listener);
}

export type FilmstripPickOpts = {
  /** Inclusive source-time window the caller is allowed to show (clip trim). */
  minSeconds?: number;
  maxSeconds?: number;
  /** Reject tiles farther than this from the wanted moment (seconds). */
  maxDriftSeconds?: number;
};

/**
 * Nearest filmstrip tile for a source moment.
 * Prefer strips whose range covers the moment, never return a tile outside the
 * clip's trimmed window (that flashed start-of-file / other-cut frames).
 */
export function nearestFilmstripUrl(
  path: string,
  seconds: number,
  opts?: FilmstripPickOpts,
): string | null {
  if (!path || !Number.isFinite(seconds)) return null;
  const minS = opts?.minSeconds;
  const maxS = opts?.maxSeconds;
  const maxDrift = opts?.maxDriftSeconds ?? 2.5;
  const inTrim = (t: number) => {
    if (minS != null && t < minS - 0.05) return false;
    if (maxS != null && t > maxS + 0.05) return false;
    return true;
  };

  const best: { tile: { seconds: number; url: string } | null; score: number } = {
    tile: null,
    score: Infinity,
  };
  const considerTiles = (tiles: Filmstrip['tiles'] | undefined, prefer: number) => {
    if (!tiles?.length) return;
    // Tiles are sorted. Only the samples bracketing the requested time can win.
    const lowerBound = (time: number) => {
      let lo = 0;
      let hi = tiles.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (tiles[mid].seconds < time) lo = mid + 1;
        else hi = mid;
      }
      return lo;
    };
    const first = minS == null ? 0 : lowerBound(minS - 0.05);
    const last = maxS == null ? tiles.length : lowerBound(maxS + 0.05 + Number.EPSILON);
    const at = Math.max(first, Math.min(last - 1, lowerBound(seconds)));
    for (const index of [at - 1, at]) {
      if (index < first || index >= last) continue;
      const tile = tiles[index];
      if (!tile?.url || !inTrim(tile.seconds)) continue;
      const score = Math.abs(tile.seconds - seconds) - prefer * 1000;
      if (score < best.score) {
        best.tile = tile;
        best.score = score;
      }
    }
  };

  // Prefer keyed strips whose snapped range contains this moment.
  for (const [key, entry] of filmstrips) {
    if (entry.status !== 'ready') continue;
    if (key !== path && !key.startsWith(`${path}|`)) continue;
    const parts = key.split('|');
    let prefer = 0;
    if (parts.length >= 4) {
      const from = Number(parts[2]) * Number(parts[1]);
      const to = Number(parts[3]) * Number(parts[1]);
      // key is path|step|first|last where from=first*step, to=last*step
      const step = Number(parts[1]);
      const first = Number(parts[2]);
      const last = Number(parts[3]);
      const lo = first * step;
      const hi = last * step;
      if (Number.isFinite(lo) && Number.isFinite(hi) && seconds >= lo - step && seconds <= hi + step) {
        prefer = 2;
      }
    }
    considerTiles(entry.value.tiles, prefer);
  }
  considerTiles(lastReadyByPath.get(path)?.tiles, 0);

  if (!best.tile) return null;
  if (Math.abs(best.tile.seconds - seconds) > maxDrift) return null;
  return best.tile.url || null;
}

/**
 * ffmpeg jobs run two at a time. Each thumbnail strip already fans out to four
 * concurrent ffmpeg processes internally, so letting every clip on the timeline
 * start at once would leave the machine with nothing left for playback.
 */
const MAX_CONCURRENT_JOBS = 2;
const queue: Array<() => Promise<void>> = [];
let running = 0;

function pump() {
  while (running < MAX_CONCURRENT_JOBS && queue.length) {
    const job = queue.shift()!;
    running++;
    job().finally(() => {
      running--;
      pump();
    });
  }
}

function enqueue(job: () => Promise<void>) {
  queue.push(job);
  pump();
}

/** Best-guess frame shape before ffmpeg has reported the real one. */
function assetAspect(asset: MediaAsset): number {
  if (asset.width && asset.height) return asset.width / asset.height;
  return 16 / 9;
}

// ---------------------------------------------------------------------------
// Filmstrips
// ---------------------------------------------------------------------------

/**
 * Height the tiles are rasterised at. Generous relative to the ~37px the
 * timeline draws them at, so they stay sharp on a HiDPI display and survive a
 * taller track without a re-extract.
 */
const TILE_HEIGHT = 72;

/**
 * Sampling intervals, mirroring THUMBNAIL_STEPS_SECONDS in electron/media.cjs.
 *
 * Both ends have to agree: the renderer snaps its request to this ladder so the
 * cache key it computes describes exactly the strip the main process will
 * return. Were they to drift, every request would miss and re-extract.
 */
const THUMBNAIL_STEPS_SECONDS = [0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 1800, 3600];
const MAX_THUMBNAILS = 48;

/** Snap a clip's source range onto the shared sampling grid. */
function snapRange(range: SourceRange) {
  const from = Math.max(0, range.startSeconds);
  // A freeze frame has no span at all; give it something to sample.
  const to = Math.max(from + 0.1, range.endSeconds);
  const span = to - from;
  const step =
    THUMBNAIL_STEPS_SECONDS.find((s) => span / s <= MAX_THUMBNAILS)  ?? 
    THUMBNAIL_STEPS_SECONDS[THUMBNAIL_STEPS_SECONDS.length - 1];
  // Grid-aligned bounds, so nudging a trim by a frame reuses the same strip.
  const first = Math.floor(from / step);
  const last = Math.ceil(to / step);
  return { step, first, last, from: first * step, to: last * step };
}

function requestFilmstrip(asset: MediaAsset, key: string, range: { from: number; to: number }) {
  const cached = filmstrips.get(key);
  if (cached) {
    filmstrips.delete(key);
    filmstrips.set(key, cached);
    return;
  }

  // A still image is its own filmstrip - no point spawning ffmpeg to learn that
  // every frame of it looks the same.
  if (asset.kind === 'image') {
    filmstrips.set(key, {
      status: 'ready',
      value: { aspect: assetAspect(asset), tiles: [{ seconds: 0, url: asset.url }] },
    });
    return;
  }

  if (asset.kind !== 'video') return;

  const bridge = window.cuetwin;
  if (!bridge?.thumbnailStrip) return;

  filmstrips.set(key, { status: 'loading' });
  enqueue(async () => {
    let result: ThumbnailStrip;
    try {
      result = await bridge.thumbnailStrip!(asset.path, {
        jobId: `film-${asset.id}`,
        height: TILE_HEIGHT,
        startSeconds: range.from,
        endSeconds: range.to,
      });
    } catch (err) {
      result = { ok: false, error: err instanceof Error ? err.message : String(err) };
    }

    const tiles = (result.thumbs || [])
      .filter((t) => t.url)
      .map((t) => ({ seconds: t.seconds, url: t.url as string }))
      .sort((a, b) => a.seconds - b.seconds);

    filmstrips.set(
      key,
      result.ok && tiles.length
        ? { status: 'ready', value: { aspect: result.aspect || assetAspect(asset), tiles } }
        : { status: 'failed', error: result.error },
    );
    if (result.ok && tiles.length) {
      lastReadyByPath.set(asset.path, { aspect: result.aspect || assetAspect(asset), tiles });
    }
    // Trimming can visit hundreds of distinct source windows. Keep recent
    // strips, but release old base64 thumbnails instead of growing forever.
    while (filmstrips.size > MAX_CACHED_FILMSTRIPS) {
      const oldest = [...filmstrips].find(([, entry]) => entry.status !== 'loading');
      if (!oldest) break;
      filmstrips.delete(oldest[0]);
    }
    emit();
  });
}

/**
 * Filmstrip covering the span of source a clip shows, requesting it on first
 * use. Returns null until the tiles exist, so the caller draws its plain clip
 * body in the meantime.
 *
 * Keyed by range rather than by file: a thirty-second cut out of a two-hour
 * recording needs samples from those thirty seconds, and spreading a fixed
 * budget over the whole file would give it a single frame repeated end to end.
 */
/** Kick off a filmstrip extract without a React hook (compounds, priming). */
export function primeFilmstrip(asset: MediaAsset, range: SourceRange): void {
  const snapped = snapRange(range);
  const key = `${asset.path}|${snapped.step}|${snapped.first}|${snapped.last}`;
  requestFilmstrip(asset, key, snapped);
}

export function useFilmstrip(asset: MediaAsset | undefined, range: SourceRange, pauseRequests = false): Filmstrip | null {
  const snapped = snapRange(range);
  const key = asset ? `${asset.path}|${snapped.step}|${snapped.first}|${snapped.last}` : '';
  if (asset && !pauseRequests) requestFilmstrip(asset, key, snapped);
  return useSyncExternalStore(
    subscribe,
    () => {
      const entry = filmstrips.get(key);
      if (entry?.status === 'ready') {
        if (asset) lastReadyByPath.set(asset.path, entry.value);
        return entry.value;
      }
      // Keep the previous strip on screen while a trim changes the range key.
      // Returning null here is what blanks the last tile until mouseup.
      return asset ? lastReadyByPath.get(asset.path) || null : null;
    },
    () => null,
  );
}

// ---------------------------------------------------------------------------
// Waveforms
// ---------------------------------------------------------------------------

function pumpWaveforms() {
  // Audio must not wait behind long video thumbnail extracts.
  while (waveformRunning < 2 && waveformQueue.length) {
    const job = waveformQueue.shift()!;
    waveformRunning++;
    void job.run().finally(() => {
      waveformRunning--;
      pumpWaveforms();
    });
  }
}

export function requestWaveform(asset: MediaAsset, priority = false) {
  const key = asset.path;
  if (waveforms.has(key)) {
    if (priority) {
      const queued = waveformQueue.findIndex((job) => job.key === key);
      if (queued > 0) waveformQueue.unshift(waveformQueue.splice(queued, 1)[0]);
    }
    return;
  }
  if (asset.kind !== 'audio' && !(asset.kind === 'video' && asset.hasAudio)) return;

  const bridge = window.cuetwin;
  if (!bridge?.waveform) return;

  const pending: Entry<Waveform> = { status: 'loading' };
  waveforms.set(key, pending);
  const attempt = (waveformAttempts.get(key) || 0) + 1;
  waveformAttempts.set(key, attempt);
  const run = async () => {
    if (waveforms.get(key) !== pending) return;
    let result: WaveformData;
    try {
      result = await bridge.waveform!(asset.path, { jobId: `wave-${asset.id}` });
    } catch (err) {
      result = { ok: false, error: err instanceof Error ? err.message : String(err) };
    }

    if (waveforms.get(key) !== pending) return;
    const ready = result.ok && !!result.peaks?.length;
    waveforms.set(
      key,
      ready
        ? {
            status: 'ready',
            value: { durationSeconds: result.durationSeconds || 0, peaks: result.peaks! },
          }
        : { status: 'failed', error: result.error || 'Could not read audio levels.' },
    );
    if (!ready && attempt < 3) {
      waveformRetries.set(key, setTimeout(() => {
        waveformRetries.delete(key);
        waveforms.delete(key);
        requestWaveform(asset, priority);
        emit();
      }, attempt * 1500));
    }
    emit();
  };
  const job = { key, run };
  if (priority) waveformQueue.unshift(job);
  else waveformQueue.push(job);
  pumpWaveforms();
}

export function retryWaveform(asset: MediaAsset) {
  clearTimeout(waveformRetries.get(asset.path));
  waveformRetries.delete(asset.path);
  waveformAttempts.delete(asset.path);
  waveforms.delete(asset.path);
  requestWaveform(asset, true);
  emit();
}

function waveformSnapshot(asset: MediaAsset | undefined): Waveform | null {
  if (!asset) return null;
  const entry = waveforms.get(asset.path);
  return entry?.status === 'ready' ? entry.value : null;
}

function waveformEntrySnapshot(asset: MediaAsset | undefined): Entry<Waveform> | undefined {
  if (!asset?.path) return undefined;
  return waveforms.get(asset.path);
}

/** Amplitude envelope for an asset, requesting it on first use. */
export function useWaveform(asset: MediaAsset | undefined): Waveform | null {
  if (asset) requestWaveform(asset);
  return useSyncExternalStore(
    subscribe,
    () => waveformSnapshot(asset),
    () => null,
  );
}

/** Loading / ready / failed for a media-bin spectrum, including ffmpeg misses. */
export function useWaveformEntry(asset: MediaAsset | undefined, priority = false): PreviewJob<Waveform> | undefined {
  if (asset) requestWaveform(asset, priority);
  return useSyncExternalStore(
    subscribe,
    () => waveformEntrySnapshot(asset),
    () => undefined,
  );
}

/**
 * Drop everything for one file, or the whole cache. Used when a source is
 * replaced on disk - the ffmpeg-side cache is keyed by mtime, so re-requesting
 * genuinely re-extracts.
 */
export function invalidatePreview(path?: string) {
  if (path) {
    // Filmstrips are keyed by file *and* range, so drop every range for it.
    for (const key of filmstrips.keys()) {
      if (key === path || key.startsWith(`${path}|`)) filmstrips.delete(key);
    }
    lastReadyByPath.delete(path);
    waveforms.delete(path);
    clearTimeout(waveformRetries.get(path));
    waveformRetries.delete(path);
    waveformAttempts.delete(path);
  } else {
    filmstrips.clear();
    lastReadyByPath.clear();
    waveforms.clear();
    waveformRetries.forEach(clearTimeout);
    waveformRetries.clear();
    waveformAttempts.clear();
    waveformQueue.length = 0;
  }
  emit();
}
