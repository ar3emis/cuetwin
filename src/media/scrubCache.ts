import { useRef, useSyncExternalStore } from 'react';
import type { MediaAsset, ThumbnailStrip, TimelineClip } from '../types';
import {
  WINDOW_SECONDS,
  listStillWindows,
  lookaheadWindows,
  pickNextStillWindow,
  stillWindowKey,
  videoAssetsNeedingProxy,
  sourceSeeksFast,
  sourceBuildFailed,
  sectionSegments,
  type CacheScope,
  type PreviewSegment,
  type StillWindow,
} from './previewCachePlan';
import { lastPictureSeconds, playheadPaintFrame } from './clipFrameRange';
import { nearestFilmstripUrl, subscribeFilmstrips } from './timelinePreview';
import { fileUrlFromPath } from './timelineAudioClock';

/**
 * Pre-decoded stills for the preview, so dragging the playhead shows the
 * footage instead of black.
 *
 * The player seeks a real <video>, and a seek to an arbitrary position has to
 * find a keyframe and decode forward. During a drag the pointer moves far
 * faster than that: the decoder is still working on a position the user has
 * already left, so the picture goes black (nothing decoded yet) or sticks on a
 * stale frame (the last one that finished). Throttling the seeks only trades
 * black for stale - it cannot make a decode finish sooner.
 *
 * So scrubbing does not use the decoder at all. ffmpeg has already written a
 * JPEG for every sampled moment (the same on-disk cache the filmstrip uses,
 * keyed by file+mtime), and showing one of those is a plain <img> swap: no
 * decode, no seek, nothing to wait for. The cache fills in the background
 * whenever the app is idle, working outward from the playhead, so by the time
 * a drag starts the frames are usually already there.
 */

/**
 * Grid the scrub stills land on. 0.25s is fine enough that a drag reads as
 * continuous motion, and it divides evenly into the filmstrip's own 0.5s
 * ladder so both share JPEGs where they overlap.
 */
const SCRUB_STEP_SECONDS = 0.25;

/** Tall enough to fill the preview pane without looking soft on HiDPI. */
const SCRUB_HEIGHT = 540;

/** How far a cached still may be from the wanted moment before it is useless. */
const MAX_DRIFT_SECONDS = SCRUB_STEP_SECONDS * 1.5;

type WindowState = 'loading' | 'done' | 'failed';

/** `${path}|${index}` -> url, one entry per sampled moment. */
const stills = new Map<string, string>();
/** `${path}|${windowIndex}` -> state, so a window is only fetched while it is not already done or in flight. */
const windows = new Map<string, WindowState>();
/**
 * When a window last failed and how often. A failure used to be final: the
 * window stayed 'failed' for the rest of the session, so one ffmpeg timeout on
 * a busy machine left a stretch of the bar red until the app was restarted.
 * It is retried after a pause instead, a few times, before it is given up on.
 */
const failures = new Map<string, { at: number; tries: number }>();
const RETRY_AFTER_MS = 20_000;
const MAX_TRIES = 3;
const listeners = new Set<() => void>();

function emit() {
  listeners.forEach((l) => l());
}

let emitSoonTimer: number | null = null;
function emitSoon() {
  if (typeof window === 'undefined') {
    emit();
    return;
  }
  if (emitSoonTimer != null) return;
  emitSoonTimer = window.setTimeout(() => {
    emitSoonTimer = null;
    emit();
  }, 300);
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function subscribeCover(listener: () => void) {
  const a = subscribe(listener);
  const b = subscribeFilmstrips(listener);
  return () => {
    a();
    b();
  };
}

function stillKey(path: string, index: number) {
  return `${path}|${index}`;
}

/**
 * One request at a time. Warming runs against the same ffmpeg the filmstrips
 * and proxies use. Playback and pointer gestures hold background warming.
 */
let inFlight = 0;
const MAX_INFLIGHT = 1;

/**
 * Why warming is currently held off, by holder.
 *
 * A set rather than a flag because there is more than one reason to stop, and
 * a plain boolean let whichever holder released last restart the warmer while
 * another still needed it quiet. The main process also caps all thumbnail
 * workers together, including filmstrip requests from other windows.
 */
const warmingHolds = new Set<string>();

export function holdScrubWarming(reason: string) {
  warmingHolds.add(reason);
}

export function releaseScrubWarming(reason: string) {
  if (!warmingHolds.delete(reason)) return;
  if (warmingHolds.size) return;
  pokePreviewCacheLoop();
  emit();
}

export function pauseScrubWarming() {
  holdScrubWarming('default');
}

export function resumeScrubWarming() {
  releaseScrubWarming('default');
}

export function waitForScrubIdle(timeoutMs = 2000) {
  const started = Date.now();
  return new Promise<void>((resolve) => {
    const tick = () => {
      if (inFlight <= 0 || Date.now() - started >= timeoutMs) {
        resolve();
        return;
      }
      window.setTimeout(tick, 50);
    };
    tick();
  });
}

const oneStillTried = new Set<string>();
/** Playhead JPEGs must not wait behind a 12s strip of 4K tiles. */
let stillInFlight = 0;
let pendingPlayheadStill: { path: string; seconds: number; extractPath?: string } | null = null;

async function fetchOneStill(path: string, seconds: number, extractPath?: string) {
  if (!path) return;
  const index = Math.round(Math.max(0, seconds) / SCRUB_STEP_SECONDS);
  const sKey = stillKey(path, index);
  if (stills.has(sKey) || oneStillTried.has(sKey)) return;
  if (stillInFlight > 0) {
    pendingPlayheadStill = { path, seconds, extractPath };
    return;
  }
  const bridge = window.cuetwin;
  if (!bridge?.thumbnailStrip) return;
  oneStillTried.add(sKey);
  stillInFlight++;
  try {
    const t = index * SCRUB_STEP_SECONDS;
    // Try the proxy first, then the original - a dead proxy URL must not cost
    // the playhead its frame.
    const candidates = extractPath ? [extractPath, ...extractPathsForFile(path)] : extractPathsForFile(path);
    for (const candidate of new Set(candidates)) {
      if (!candidate) continue;
      const result: ThumbnailStrip = await bridge.thumbnailStrip(candidate, {
        jobId: `scrub-now-${index}-${path.slice(-20)}`,
        height: SCRUB_HEIGHT,
        startSeconds: t,
        endSeconds: t + SCRUB_STEP_SECONDS,
        step: SCRUB_STEP_SECONDS,
        maxTiles: 1,
        concurrency: 4,
        timeoutMs: 12000,
      });
      if (result.ok && result.thumbs?.length) {
        for (const tile of result.thumbs) {
          if (!tile.url) continue;
          stills.set(stillKey(path, Math.round(tile.seconds / SCRUB_STEP_SECONDS)), tile.url);
        }
        emit();
        return;
      }
    }
  } catch {
    oneStillTried.delete(sKey);
  } finally {
    stillInFlight--;
    const next = pendingPlayheadStill;
    pendingPlayheadStill = null;
    if (next && (next.path !== path || Math.abs(next.seconds - seconds) > SCRUB_STEP_SECONDS / 2)) {
      void fetchOneStill(next.path, next.seconds, next.extractPath);
    }
  }
}

/**
 * True while this source is still waiting for its preview proxy.
 *
 * Stills are cut from the proxy (1080p, a keyframe every 8 frames) when there is
 * one. Cutting them from the 4K original in the meantime was both slow and
 * wasted: the proxy lands minutes later under a different file name, so every
 * one of those JPEGs was thrown away and redone - and the decode competed with
 * the proxy encode that was the thing actually holding the preview back.
 */
function awaitingProxy(path: string): boolean {
  // The scheduler asks this for every window of a source on every pass, so a
  // hundred-window recording would walk the scopes a hundred times a tick.
  const now = Date.now();
  const known = awaitingMemo.get(path);
  if (known && now - known.at < 400) return known.value;
  const value = computeAwaitingProxy(path);
  awaitingMemo.set(path, { at: now, value });
  return value;
}

const awaitingMemo = new Map<string, { at: number; value: boolean }>();

function computeAwaitingProxy(path: string): boolean {
  if (!isGpuCacheEnabled()) return false;
  for (const scope of cacheScopes) {
    const asset = scope.assets.find((a) => a.path === path);
    if (!asset) continue;
    if (asset.kind !== 'video') return false;
    return !sourceSeeksFast(asset) && !sourceBuildFailed(asset.path);
  }
  return false;
}

/**
 * How many windows one request may cover. Each request starts one ffmpeg
 * process, and on a long proxy starting it (process, 5 MB of index, a seek) costs
 * about as much as decoding a window, so a few neighbours go together.
 */
const MAX_SPAN = 4;

/** Length of the source in seconds, from the asset the open scopes know about. */
function sourceSeconds(path: string): number {
  for (const scope of cacheScopes) {
    const asset = scope.assets.find((a) => a.path === path);
    if (asset) return asset.durationFrames > 0 ? asset.durationFrames / Math.max(1, scope.fps) : Infinity;
  }
  return Infinity;
}

/** Windows from `index` on that are all still waiting, so one request can take them. */
function unsettledRun(path: string, index: number): number {
  const limit = Math.ceil(sourceSeconds(path) / WINDOW_SECONDS);
  let n = 1;
  while (n < MAX_SPAN && index + n < limit && !isWindowSettled(path, index + n)) n++;
  return n;
}

/**
 * Fetch `span` consecutive 12 s windows of stills in one request. Resolves to
 * how it went so a caller can tell a disk hit (instant, keep going) from real
 * extraction work (pace it).
 */
type WindowResult = 'cached' | 'built' | 'skipped' | 'failed';

async function fetchWindow(path: string, windowIndex: number, span = 1): Promise<WindowResult> {
  const key = `${path}|${windowIndex}`;
  const state = windows.get(key);
  if (state === 'done' || state === 'loading' || warmingHolds.size) return 'skipped';
  if (state === 'failed') {
    const f = failures.get(key);
    if (!f || f.tries >= MAX_TRIES || Date.now() - f.at < RETRY_AFTER_MS) return 'skipped';
  }
  if (awaitingProxy(path)) return 'skipped';
  const bridge = window.cuetwin;
  if (!bridge?.thumbnailStrip) return 'skipped';

  const keys = Array.from({ length: Math.max(1, span) }, (_, i) => `${path}|${windowIndex + i}`);
  for (const k of keys) windows.set(k, 'loading');
  inFlight++;
  try {
    const from = windowIndex * WINDOW_SECONDS;
    const seconds = keys.length * WINDOW_SECONDS;
    for (const candidate of extractPathsForFile(path)) {
      if (!candidate) continue;
      const result: ThumbnailStrip = await bridge.thumbnailStrip(candidate, {
        jobId: `scrub-${windowIndex}-${path.slice(-24)}`,
        height: SCRUB_HEIGHT,
        startSeconds: from,
        endSeconds: from + seconds,
        step: SCRUB_STEP_SECONDS,
        maxTiles: Math.ceil(seconds / SCRUB_STEP_SECONDS) + 2,
        concurrency: 4,
        timeoutMs: 15000,
      });
      if (result.ok && result.thumbs?.length) {
        for (const tile of result.thumbs) {
          if (!tile.url) continue;
          stills.set(stillKey(path, Math.round(tile.seconds / SCRUB_STEP_SECONDS)), tile.url);
        }
        for (const k of keys) {
          windows.set(k, 'done');
          failures.delete(k);
        }
        emitSoon();
        return result.cached ? 'cached' : 'built';
      }
    }
    for (const k of keys) markWindowFailed(k);
    return 'failed';
  } catch {
    for (const k of keys) markWindowFailed(k);
    return 'failed';
  } finally {
    inFlight--;
  }
}

function markWindowFailed(key: string) {
  windows.set(key, 'failed');
  failures.set(key, { at: Date.now(), tries: (failures.get(key)?.tries ?? 0) + 1 });
  emitSoon();
}

/** Which moment of which file the composition shows at a timeline frame. */
export interface SourceMoment {
  path: string;
  /** Preview proxy when one exists - grabbing a JPEG from 4K is too slow. */
  extractPath?: string;
  /** Direct URL for stills that need no extraction (images). */
  directUrl?: string;
  /** Playable URL for the live scrub video (proxy when the clip has one). */
  url?: string;
  /** Original file URL - fallback when the proxy URL is missing or unreadable. */
  sourceUrl?: string;
  /** Playhead source time - never the clip in-point unless the playhead is there. */
  seconds: number;
  /** Inclusive trim window for this clip (source seconds). */
  rangeMin?: number;
  rangeMax?: number;
}

/** `file://` preview URL  ->  path ffmpeg can open. */
function fileUrlToLocalPath(url?: string): string | null {
  if (!url || !/^file:/i.test(url)) return null;
  try {
    const parsed = new URL(url);
    let local = decodeURIComponent(parsed.pathname);
    if (/^\/[A-Za-z]:/.test(local)) local = local.slice(1);
    return local;
  } catch {
    return null;
  }
}

function extractPathForAsset(asset: MediaAsset, clipSrc?: string): string {
  return fileUrlToLocalPath(clipSrc) || fileUrlToLocalPath(asset.url) || asset.path;
}

/**
 * Extraction candidates for one source file, best first.
 *
 * A stored proxy URL can point at a file that was never finished (interrupted
 * ffmpeg run leaves `<name>.part.mp4`). ffmpeg then fails on every still at
 * that spot. Falling back to the original keeps the frames real - slower to
 * decode, but far better than the coarse filmstrip tile.
 */
function extractPathCandidates(asset: MediaAsset, clipSrc?: string): string[] {
  const primary = extractPathForAsset(asset, clipSrc);
  if (!asset.path || asset.path === primary) return primary ? [primary] : [];
  return [primary, asset.path];
}

function extractPathsForFile(filePath: string): string[] {
  for (const scope of cacheScopes) {
    const asset = scope.assets.find((a) => a.path === filePath);
    if (asset) return extractPathCandidates(asset);
  }
  return filePath ? [filePath] : [];
}

/**
 * Resolve a timeline frame to the source moment on screen.
 *
 * Later clips paint over earlier ones (the composition renders them in array
 * order), so the topmost picture is the *last* visual clip covering the frame.
 */
export function sourceMomentAt(
  frame: number,
  clips: TimelineClip[],
  assets: MediaAsset[],
  fps: number,
): SourceMoment | null {
  const paint = playheadPaintFrame(frame, clips);
  let found: TimelineClip | null = null;
  for (const clip of clips) {
    if (clip.kind !== 'video' && clip.kind !== 'image') continue;
    if (paint < clip.startFrame) continue;
    if (paint >= clip.startFrame + clip.durationFrames) continue;
    found = clip;
  }
  if (!found) return null;

  const asset = assets.find((a) => a.id === found!.assetId);
  if (found.kind === 'image') {
    const url = found.src || asset?.url;
    return url ? { path: asset?.path || url, directUrl: url, url, sourceUrl: url, seconds: 0 } : null;
  }
  if (!asset?.path) return null;

  // A freeze holds the frame `trimBefore` points at for its whole length.
  const local = found.freeze ? 0 : (paint - found.startFrame) * (found.playbackRate || 1);
  const raw = (found.trimBefore + local) / fps;
  const cap = asset.durationFrames > 0 ? lastPictureSeconds(asset.durationFrames / fps, fps) : raw;
  const seconds = Math.max(0, Math.min(raw, cap));
  const rate = found.playbackRate || 1;
  const rangeMin = found.trimBefore / fps;
  const rangeMax = found.freeze
    ? rangeMin + 1 / fps
    : (found.trimBefore + Math.max(1, found.durationFrames * rate)) / fps;
  return {
    path: asset.path,
    extractPath: extractPathForAsset(asset, found.src),
    url: found.src || asset.url,
    sourceUrl: fileUrlFromPath(asset.path),
    seconds,
    rangeMin,
    rangeMax,
  };
}

/** Nearest cached still for a moment, or null when nothing is close enough. */
export function stillFor(moment: SourceMoment | null, maxDriftSeconds = MAX_DRIFT_SECONDS): string | null {
  if (!moment) return null;
  if (moment.directUrl) return moment.directUrl;

  const exact = Math.round(moment.seconds / SCRUB_STEP_SECONDS);
  const maxSteps = Math.max(1, Math.round(maxDriftSeconds / SCRUB_STEP_SECONDS));
  const inTrim = (idx: number) => {
    const t = idx * SCRUB_STEP_SECONDS;
    if (moment.rangeMin != null && t < moment.rangeMin - 0.05) return false;
    if (moment.rangeMax != null && t > moment.rangeMax + 0.05) return false;
    return true;
  };
  for (let d = 0; d <= maxSteps; d++) {
    const beforeIdx = exact - d;
    if (inTrim(beforeIdx)) {
      const before = stills.get(stillKey(moment.path, beforeIdx));
      if (before) return before;
    }
    if (d > 0) {
      const afterIdx = exact + d;
      if (inTrim(afterIdx)) {
        const after = stills.get(stillKey(moment.path, afterIdx));
        if (after) return after;
      }
    }
  }
  return null;
}

/** JPEG for this shot only - never a leftover frame from the previous clip. */
function filmstripOpts(moment: SourceMoment) {
  return {
    minSeconds: moment.rangeMin,
    maxSeconds: moment.rangeMax,
    // Keep filmstrip fallback within ~one scrub step of the playhead. A 2–3s
    // drift looked "cached" (green bar) but painted the wrong frame until the
    // scrub decoder caught up seconds later.
    maxDriftSeconds: 0.4,
  };
}

export function previewCoverFor(moment: SourceMoment | null): string | null {
  if (!moment) return null;
  // Playhead source time only - never fall back to an untrimmed / other-cut tile.
  return stillFor(moment) || nearestFilmstripUrl(moment.path, moment.seconds, filmstripOpts(moment));
}

/**
 * Fast-scrub cover: wider still drift + filmstrip. Prefer this while the
 * playhead is dragged so Remotion never has to seek a cold decoder.
 */
export function scrubCoverFor(moment: SourceMoment | null): string | null {
  if (!moment) return null;
  if (moment.directUrl) return moment.directUrl;
  // Prefer an exact/near scrub JPEG. Never fall back to a multi-second-off
  // filmstrip tile — that is the "green bar but wrong frame" scrub bug.
  return (
    stillFor(moment) ||
    nearestFilmstripUrl(moment.path, moment.seconds, filmstripOpts(moment))
  );
}

/** Queue the window containing a moment, plus its neighbours. */
export function warmAround(moment: SourceMoment | null, radiusWindows = 1) {
  if (!moment || moment.directUrl) return;
  const centre = Math.floor(moment.seconds / WINDOW_SECONDS);
  for (let d = 0; d <= radiusWindows; d++) {
    for (const index of d === 0 ? [centre] : [centre + d, centre - d]) {
      if (index < 0) continue;
      const key = stillWindowKey(moment.path, index);
      if (windows.has(key)) continue;
      if (inFlight >= MAX_INFLIGHT) return;
      void fetchWindow(moment.path, index);
    }
  }
}

/** The still to paint for a timeline frame, re-rendering as the cache fills. */
export function useScrubStill(
  frame: number,
  clips: TimelineClip[],
  assets: MediaAsset[],
  fps: number,
): string | null {
  const argsRef = useRef({ frame, clips, assets, fps });
  argsRef.current = { frame, clips, assets, fps };
  return useSyncExternalStore(
    subscribeCover,
    () => {
      const a = argsRef.current;
      return previewCoverFor(sourceMomentAt(a.frame, a.clips, a.assets, a.fps));
    },
    () => null,
  );
}

type CacheTransport = {
  playing: boolean;
  playhead: number;
  activeScopeId: string;
  previewHeight: number;
};

let cacheScopes: CacheScope[] = [];
const cacheTransport: CacheTransport = {
  playing: false,
  playhead: 0,
  activeScopeId: '',
  previewHeight: 1080,
};
const proxyTried = new Set<string>();
let cacheLoopTimer: number | null = null;
let cacheLoopStarted = false;
let proxyHandler: ((assetId: string, path: string, scopeId: string) => Promise<void>) | null = null;

export function setPreviewProxyHandler(
  handler: ((assetId: string, path: string, scopeId: string) => Promise<void>) | null,
) {
  proxyHandler = handler;
}

export function setPreviewCacheScopes(scopes: CacheScope[]) {
  cacheScopes = scopes;
  // A proxy that just landed changes the answer; do not serve the old one.
  awaitingMemo.clear();
}

export function setPreviewCacheTransport(partial: Partial<CacheTransport>) {
  const wasPlaying = cacheTransport.playing;
  Object.assign(cacheTransport, partial);
  if (partial.playing !== undefined && partial.playing !== wasPlaying) {
    pokePreviewCacheLoop();
  }
}

/** The window's stills are loaded - what the readiness bar means by cached. */
function isWindowDone(path: string, index: number) {
  return windows.get(stillWindowKey(path, index)) === 'done';
}

/**
 * Nothing more for the scheduler to do with this window right now: it is done,
 * in flight, held back until its proxy exists, or failed too recently / too
 * often to try again. A failed window with retries left is NOT settled, which
 * is what lets it come round again instead of staying red for the session.
 */
function isWindowSettled(path: string, index: number) {
  const key = stillWindowKey(path, index);
  const state = windows.get(key);
  if (state === 'done' || state === 'loading') return true;
  if (state === 'failed') {
    const f = failures.get(key);
    return !f || f.tries >= MAX_TRIES || Date.now() - f.at < RETRY_AFTER_MS;
  }
  return awaitingProxy(path);
}

function currentLookahead() {
  const active =
    cacheScopes.find((s) => s.id === cacheTransport.activeScopeId) || cacheScopes[0];
  if (!active) return [];
  const here = sourceMomentAt(cacheTransport.playhead, active.clips, active.assets, active.fps);
  if (!here || here.directUrl) return [];
  return lookaheadWindows(here.path, here.seconds, cacheTransport.playing);
}

async function runBackgroundProxy() {
  if (!proxyHandler || cacheTransport.playing) return false;
  for (const scope of [...cacheScopes].sort((a, b) => a.rank - b.rank)) {
    for (const asset of videoAssetsNeedingProxy(scope.assets, cacheTransport.previewHeight)) {
      const key = `${asset.id}|${cacheTransport.previewHeight}`;
      if (proxyTried.has(key)) continue;
      proxyTried.add(key);
      try {
        await proxyHandler(asset.id, asset.path, scope.id);
      } catch {
        /* next asset */
      }
      return true;
    }
  }
  return false;
}

async function previewCacheTick() {
  cacheLoopTimer = null;
  if (warmingHolds.size) {
    cacheLoopTimer = window.setTimeout(() => void previewCacheTick(), 800);
    return;
  }

  if (isGpuCacheEnabled()) {
    const active =
      cacheScopes.find((s) => s.id === cacheTransport.activeScopeId) || cacheScopes[0];
    if (active && !cacheTransport.playing) {
      const here = sourceMomentAt(cacheTransport.playhead, active.clips, active.assets, active.fps);
      if (here && !here.directUrl) {
        const idx = Math.round(here.seconds / SCRUB_STEP_SECONDS);
        if (!stills.has(stillKey(here.path, idx))) {
          await fetchOneStill(here.path, here.seconds, here.extractPath);
          cacheLoopTimer = window.setTimeout(() => void previewCacheTick(), 40);
          return;
        }
      }
    }
    if (inFlight >= MAX_INFLIGHT) {
      cacheLoopTimer = window.setTimeout(() => void previewCacheTick(), 200);
      return;
    }
    const job = pickNextStillWindow({
      scopes: cacheScopes,
      hasWindow: isWindowSettled,
      playing: cacheTransport.playing,
      lookahead: currentLookahead(),
    });
    if (job) {
      const outcome = await fetchWindow(job.path, job.index, unsettledRun(job.path, job.index));
      // A window that was already on disk costs a few milliseconds, so walk the
      // rest of the section straight away: that is what turns a reopened project
      // green in seconds. Only real extraction needs pacing.
      cacheLoopTimer = window.setTimeout(
        () => void previewCacheTick(),
        outcome === 'cached' ? 6 : cacheTransport.playing ? 280 : 80,
      );
      return;
    }
  }

  cacheLoopTimer = window.setTimeout(
    () => void previewCacheTick(),
    cacheTransport.playing ? 800 : 2500,
  );
}

export function ensurePreviewCacheLoop() {
  if (cacheLoopStarted) return;
  cacheLoopStarted = true;
  cacheLoopTimer = window.setTimeout(() => void previewCacheTick(), 60);
}

function pokePreviewCacheLoop() {
  ensurePreviewCacheLoop();
  if (typeof window === 'undefined' || inFlight > 0) return;
  if (cacheLoopTimer != null) {
    window.clearTimeout(cacheLoopTimer);
    cacheLoopTimer = null;
  }
  cacheLoopTimer = window.setTimeout(() => void previewCacheTick(), 120);
}

/**
 * Point the background cache at the live playhead. Every open project and
 * timeline is published separately from App so this no longer starves when
 * the user is in another tab or Voice Studio.
 */
export function useScrubWarmer(
  clips: TimelineClip[],
  assets: MediaAsset[],
  fps: number,
  playhead: number,
  active: boolean,
  playing = false,
) {
  cacheTransport.playhead = playhead;
  cacheTransport.playing = playing;
  if (!active || playing || warmingHolds.size) return;
  const moment = sourceMomentAt(playhead, clips, assets, fps);
  if (!moment || moment.directUrl) return;
  void fetchOneStill(moment.path, moment.seconds, moment.extractPath);
}

/**
 * Readiness per span of the active section, recomputed whenever the timeline
 * or the cache changes - so an edit turns its own span red and leaves the rest
 * alone.
 */
export function useSectionSegments(
  clips: TimelineClip[],
  assets: MediaAsset[],
  fps: number,
): PreviewSegment[] {
  const cached = useRef<PreviewSegment[]>(EMPTY_SEGMENTS);
  return useSyncExternalStore(
    subscribe,
    () => {
      if (!isGpuCacheEnabled()) return EMPTY_SEGMENTS;
      const next = sectionSegments({ clips, assets, fps, hasWindow: isWindowDone });
      // Same identity when nothing moved: a fresh array every call makes
      // useSyncExternalStore treat the store as permanently dirty (React #185).
      if (sameSegments(cached.current, next)) return cached.current;
      cached.current = next;
      return next;
    },
    () => EMPTY_SEGMENTS,
  );
}

const EMPTY_SEGMENTS: PreviewSegment[] = [];

function sameSegments(a: PreviewSegment[], b: PreviewSegment[]) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i].startFrame !== b[i].startFrame || a[i].endFrame !== b[i].endFrame) return false;
    if (a[i].ready !== b[i].ready || a[i].empty !== b[i].empty) return false;
    if (a[i].missingProxies !== b[i].missingProxies || a[i].missingWindows !== b[i].missingWindows) return false;
  }
  return true;
}

/**
 * Build the still windows the given spans are missing.
 *
 * Used by the Cache button, which is the one time this work is worth doing
 * ahead of the user rather than while the app is idle - they pressed it and
 * are watching the bar.
 */
export async function warmMissingWindows(
  clips: TimelineClip[],
  assets: MediaAsset[],
  fps: number,
  signal: AbortSignal,
  onProgress?: (done: number, total: number) => void,
): Promise<number> {
  const needed: StillWindow[] = [];
  const seen = new Set<string>();
  for (const w of listStillWindows(clips, assets, fps)) {
    const key = stillWindowKey(w.path, w.index);
    if (seen.has(key) || isWindowDone(w.path, w.index)) continue;
    seen.add(key);
    needed.push(w);
  }
  let done = 0;
  onProgress?.(0, needed.length);
  for (const w of needed) {
    if (signal.aborted) break;
    // fetchWindow does nothing while the editor is being used. Walking the list
    // anyway used to "finish" the whole job having fetched nothing, so wait.
    while (!signal.aborted && warmingHolds.size) {
      await new Promise<void>((resolve) => window.setTimeout(resolve, 500));
    }
    if (signal.aborted) break;
    const n = unsettledRun(w.path, w.index);
    await fetchWindow(w.path, w.index, n);
    done += 1;
    onProgress?.(Math.min(done, needed.length), needed.length);
  }
  return done;
}

/** Drop cached stills for one file, or all of them. */
export function invalidateScrubCache(path?: string) {
  if (path) {
    const prefix = `${path}|`;
    for (const key of [...stills.keys()]) if (key.startsWith(prefix)) stills.delete(key);
    for (const key of [...windows.keys()]) if (key.startsWith(prefix)) windows.delete(key);
    for (const key of [...failures.keys()]) if (key.startsWith(prefix)) failures.delete(key);
    for (const key of [...oneStillTried]) if (key.startsWith(prefix)) oneStillTried.delete(key);
  } else {
    stills.clear();
    windows.clear();
    failures.clear();
    oneStillTried.clear();
  }
  emit();
}

/** localStorage flag - default ON. */
export const GPU_CACHE_ENABLED_KEY = 'cuetwin_gpu_cache_auto';

export function isGpuCacheEnabled(): boolean {
  try {
    const v = localStorage.getItem(GPU_CACHE_ENABLED_KEY);
    if (v === null) return true;
    return v !== '0' && v !== 'false';
  } catch {
    return true;
  }
}

export function setGpuCacheEnabled(on: boolean) {
  try {
    localStorage.setItem(GPU_CACHE_ENABLED_KEY, on ? '1' : '0');
  } catch {
    /* ignore */
  }
  pokePreviewCacheLoop();
  emit();
}

export interface GpuCacheProgress {
  /** 0..1, the WORSE of the two readiness measures below. */
  ratio: number;
  done: number;
  total: number;
  /** Video sources in this section that already have a fast preview proxy. */
  proxyDone: number;
  proxyTotal: number;
  /** Which measure is holding the bar back, for the label. */
  limiting: 'proxy' | 'stills' | 'none';
  state: 'off' | 'idle' | 'working' | 'done';
}

/** Stable empty snapshots - useSyncExternalStore requires getSnapshot to
 *  return the same reference when nothing changed (React #185 / blank UI). */
const GPU_PROGRESS_OFF: GpuCacheProgress = { ratio: 0, done: 0, total: 0, proxyDone: 0, proxyTotal: 0, limiting: 'none', state: 'off' };
const GPU_PROGRESS_IDLE: GpuCacheProgress = { ratio: 1, done: 0, total: 0, proxyDone: 0, proxyTotal: 0, limiting: 'none', state: 'idle' };

function sameGpuProgress(a: GpuCacheProgress, b: GpuCacheProgress): boolean {
  return a.ratio === b.ratio && a.done === b.done && a.total === b.total
    && a.proxyDone === b.proxyDone && a.proxyTotal === b.proxyTotal
    && a.limiting === b.limiting && a.state === b.state;
}

/**
 * How much of the active section's picture is GPU/scrub-cached.
 * Red bar underneath, green fill for the cached portion.
 */
export function sectionCacheProgress(
  clips: TimelineClip[],
  assets: MediaAsset[],
  fps: number,
): GpuCacheProgress {
  if (!isGpuCacheEnabled()) {
    return GPU_PROGRESS_OFF;
  }
  const seen = new Set<string>();
  let total = 0;
  let done = 0;
  // Meter the timeline the user is actually on. Counting every open project
  // section made the bar stay red forever on multi-hour showcases.
  const scopes = cacheScopes.length
    ? cacheScopes.filter((s) => s.rank === 0)
    : [{ id: 'live', rank: 0, clips, assets, fps }];
  const meterScopes = scopes.length
    ? scopes
    : cacheScopes.length
      ? [cacheScopes.slice().sort((a, b) => a.rank - b.rank)[0]]
      : [{ id: 'live', rank: 0, clips, assets, fps }];
  for (const scope of meterScopes) {
    for (const w of listStillWindows(scope.clips, scope.assets, scope.fps)) {
      const key = stillWindowKey(w.path, w.index);
      if (seen.has(key)) continue;
      seen.add(key);
      total++;
      if (windows.get(key) === 'done') done++;
    }
  }
  /*
   * Stills alone were a misleading thing to meter. They are the SCRUB cache,
   * and the bar went fully green while playback still decoded the original
   * media - which is why a green bar did not mean smooth playback. What decides
   * whether a section can play in realtime is whether its sources have a fast
   * preview proxy: measured on 3838x2158/60 captures, a timeline on originals
   * froze for a median 458ms at every cut, and the same timeline on proxies
   * froze for none of them. So the bar now shows the worse of the two and says
   * which one is holding it back.
   */
  let proxyTotal = 0;
  let proxyDone = 0;
  const countedAssets = new Set<string>();
  for (const scope of meterScopes) {
    for (const clip of scope.clips) {
      if (clip.kind !== 'video' || !clip.assetId) continue;
      if (countedAssets.has(clip.assetId)) continue;
      countedAssets.add(clip.assetId);
      const asset = scope.assets.find((a) => a.id === clip.assetId);
      if (!asset?.path) continue;
      proxyTotal++;
      if (sourceSeeksFast(asset)) proxyDone++;
    }
  }

  if (total === 0 && proxyTotal === 0) return GPU_PROGRESS_IDLE;
  const stillRatio = total === 0 ? 1 : done / total;
  const proxyRatio = proxyTotal === 0 ? 1 : proxyDone / proxyTotal;
  const ratio = Math.min(stillRatio, proxyRatio);
  const limiting: GpuCacheProgress['limiting'] =
    proxyRatio >= 1 && stillRatio >= 1 ? 'none' : proxyRatio <= stillRatio ? 'proxy' : 'stills';
  const state: GpuCacheProgress['state'] =
    ratio >= 1 ? 'done' : inFlight > 0 || done > 0 || proxyDone > 0 ? 'working' : 'idle';
  return { ratio, done, total, proxyDone, proxyTotal, limiting, state };
}

/** Subscribe to cache fill progress for the active section. */
export function useSectionGpuCacheProgress(
  clips: TimelineClip[],
  assets: MediaAsset[],
  fps: number,
): GpuCacheProgress {
  // Cache the last snapshot by value. Returning a fresh object from getSnapshot
  // on every call makes React 18 treat the store as constantly dirty and
  // infinite-loop (minified error #185  ->  empty #root).
  const cached = useRef<GpuCacheProgress>(GPU_PROGRESS_OFF);
  return useSyncExternalStore(
    subscribe,
    () => {
      const next = sectionCacheProgress(clips, assets, fps);
      if (sameGpuProgress(cached.current, next)) return cached.current;
      cached.current = next;
      return cached.current;
    },
    () => GPU_PROGRESS_OFF,
  );
}

/**
 * Drop windows that no longer belong to the section, and mark missing ones
 * so the warmer will refill. Call when the active section's clip set changes.
 */
export function invalidateSectionCachePaths(paths: string[]) {
  if (!paths.length) {
    invalidateScrubCache();
    return;
  }
  const set = new Set(paths);
  for (const key of [...stills.keys()]) {
    const path = key.slice(0, key.lastIndexOf('|'));
    if (set.has(path)) stills.delete(key);
  }
  for (const key of [...windows.keys()]) {
    const path = key.slice(0, key.lastIndexOf('|'));
    if (set.has(path)) windows.delete(key);
  }
  for (const key of [...failures.keys()]) {
    const path = key.slice(0, key.lastIndexOf('|'));
    if (set.has(path)) failures.delete(key);
  }
  for (const key of [...oneStillTried]) {
    const path = key.slice(0, key.lastIndexOf('|'));
    if (set.has(path)) oneStillTried.delete(key);
  }
  emit();
}
