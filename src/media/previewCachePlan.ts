import type { MediaAsset, Sequence, TimelineClip } from '../types';
import { flattenCompounds } from '../store/projectStore';

/** Same grid the scrub stills land on. */
export const WINDOW_SECONDS = 12;

export type StillWindow = { path: string; index: number };

export type CacheScope = {
  id: string;
  rank: number;
  clips: TimelineClip[];
  assets: MediaAsset[];
  fps: number;
};

export function stillWindowKey(path: string, index: number) {
  return `${path}|${index}`;
}

/** Unique source windows a timeline needs cached, in clip order. */
export function listStillWindows(clips: TimelineClip[], assets: MediaAsset[], fps: number): StillWindow[] {
  const out: StillWindow[] = [];
  const seen = new Set<string>();
  const rateOf = (clip: TimelineClip) => (clip.playbackRate && clip.playbackRate > 0 ? clip.playbackRate : 1);
  for (const clip of clips) {
    if (clip.kind !== 'video') continue;
    const asset = assets.find((a) => a.id === clip.assetId);
    if (!asset?.path) continue;
    const startS = clip.trimBefore / Math.max(1, fps);
    const endS = (clip.trimBefore + clip.durationFrames * rateOf(clip)) / Math.max(1, fps);
    const first = Math.floor(startS / WINDOW_SECONDS);
    const last = Math.max(first, Math.floor(endS / WINDOW_SECONDS));
    for (let index = first; index <= last; index++) {
      if (index < 0) continue;
      const key = stillWindowKey(asset.path, index);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ path: asset.path, index });
    }
  }
  return out;
}

export function lookaheadWindows(path: string, seconds: number, playing: boolean): StillWindow[] {
  const centre = Math.floor(seconds / WINDOW_SECONDS);
  const order = playing
    ? [centre + 1, centre + 2, centre, centre - 1]
    : [centre, centre + 1, centre - 1, centre + 2];
  const out: StillWindow[] = [];
  const seen = new Set<number>();
  for (const index of order) {
    if (index < 0 || seen.has(index)) continue;
    seen.add(index);
    out.push({ path, index });
  }
  return out;
}

/**
 * Next JPEG window to fetch.
 *
 * While playing, only the playhead neighbourhood - ffmpeg must not fight the
 * decoder. When idle, walk every scope from the current timeline outward.
 */
export function pickNextStillWindow(opts: {
  scopes: CacheScope[];
  hasWindow: (path: string, index: number) => boolean;
  playing: boolean;
  lookahead: StillWindow[];
}): StillWindow & { kind: 'lookahead' | 'background' } | null {
  // Nothing while the user is watching. Each window runs ffmpeg at concurrency
  // 4 and up to three windows go at once, so warming during playback puts a
  // dozen 4K JPEG extractions against the decoder that is trying to keep up
  // with the timeline. It used to be worth that: the cached stills covered the
  // monitor whenever the player had no frame. They no longer do - the player
  // owns the picture during playback now - so this only ever served a later
  // scrub, and it can wait for the pause.
  if (opts.playing) return null;
  for (const w of opts.lookahead) {
    if (!opts.hasWindow(w.path, w.index)) return { ...w, kind: 'lookahead' };
  }
  const ranked = [...opts.scopes].sort((a, b) => a.rank - b.rank || a.id.localeCompare(b.id));
  for (const scope of ranked) {
    for (const w of listStillWindows(scope.clips, scope.assets, scope.fps)) {
      if (!opts.hasWindow(w.path, w.index)) return { ...w, kind: 'background' };
    }
  }
  return null;
}

/**
 * Keyframe spacing the proxy builder writes, mirrored from electron/media.cjs
 * (`PROXY_GOP`). It is part of the proxy filename, so the renderer can tell a
 * fast-seeking proxy from an older long-GOP one without opening the file.
 */
export const PROXY_GOP = 8;

const PROXY_URL_HEIGHT = /-p(\d+)(?:g(\d+))?\.mp4(?:\?|#|$)/i;

export function proxyHeightFromUrl(url?: string): number | null {
  if (!url) return null;
  const m = String(url).match(PROXY_URL_HEIGHT);
  return m ? Number(m[1]) : null;
}

/**
 * Keyframe spacing of the proxy behind this url, or null when the url is not a
 * proxy at all. A proxy written before the short-GOP change has no `g` tag, so
 * it reads as Infinity and is treated as due for a rebuild - which is what we
 * want: those are the ones that scrub at ~15 seeks a second.
 */
export function proxyGopFromUrl(url?: string): number | null {
  if (!url) return null;
  const m = String(url).match(PROXY_URL_HEIGHT);
  if (!m) return null;
  return m[2] ? Number(m[2]) : Infinity;
}

/** Whether this url already points at a proxy that seeks at the current policy. */
export function proxySeeksFast(url?: string): boolean {
  const gop = proxyGopFromUrl(url);
  return gop != null && gop <= PROXY_GOP;
}

/**
 * Sources the proxy builder looked at and declined to encode, because the file
 * is already small and dense with keyframes.
 *
 * Such a source never gets a proxy url, so judging readiness by the url alone
 * left it "not cached" for good: the readiness bar stayed red on it and the
 * background builder re-probed it forever. It seeks fine as it is, so it counts
 * as ready. Session memory only - the builder re-derives the answer in about a
 * second the next time it visits the file.
 */
const fastSourcePaths = new Set<string>();
/** Sources the builder tried and failed on, so they are not retried in a loop. */
const failedSourcePaths = new Set<string>();

export function markSourceSeeksFast(path: string) {
  if (path) fastSourcePaths.add(path);
}

export function markSourceFailed(path: string) {
  if (path) failedSourcePaths.add(path);
}

export function sourceBuildFailed(path?: string): boolean {
  return Boolean(path) && failedSourcePaths.has(path as string);
}

/** Whether playback can read this asset without stuttering at cuts. */
export function sourceSeeksFast(asset: { path?: string; url?: string }): boolean {
  return proxySeeksFast(asset.url) || Boolean(asset.path && fastSourcePaths.has(asset.path));
}

/** Video files that still need a preview proxy before scrubbing stays realtime. */
export function videoAssetsNeedingProxy(assets: MediaAsset[], previewHeight: number): MediaAsset[] {
  return assets.filter((asset) => {
    if (asset.kind !== 'video' || !asset.path) return false;
    if (sourceSeeksFast(asset) && (proxyHeightFromUrl(asset.url) == null || (proxyHeightFromUrl(asset.url) as number) >= previewHeight)) return false;
    const have = proxyHeightFromUrl(asset.url);
    if (have != null && have >= previewHeight && proxySeeksFast(asset.url)) return false;
    // Being small is no longer a reason to skip: what costs a scrub is keyframe
    // spacing, and a 1080p screen recording with a 2-second GOP is the worst
    // case in the app. Only the builder can see the source's own spacing, so
    // let it decide - it skips sources that already seek fast.
    return true;
  });
}

/**
 * One slice of the readiness bar.
 *
 * A single ratio for the whole section could not answer the question the bar is
 * actually asked - "is the bit I just edited ready?" - so readiness is measured
 * per span of timeline instead. A span is ready when everything the preview
 * needs to show it already exists: a fast proxy for every source it plays, and
 * the cached stills for the source moments it lands on. Editing changes which
 * source moments a span needs, so a trim into a part of a recording that was
 * never cached turns that span - and only that span - red again.
 */
export type PreviewSegment = {
  startFrame: number;
  endFrame: number;
  ready: boolean;
  /** Distinct sources in this span still decoding from the original. */
  missingProxies: number;
  /** Still windows this span needs that are not on disk yet. */
  missingWindows: number;
  /** Nothing to show here (a gap), so nothing to cache. */
  empty: boolean;
};

export const SEGMENT_SECONDS = 2;

export function sectionSegments(opts: {
  clips: TimelineClip[];
  assets: MediaAsset[];
  fps: number;
  hasWindow: (path: string, index: number) => boolean;
  segmentSeconds?: number;
  maxSegments?: number;
}): PreviewSegment[] {
  const fps = Math.max(1, opts.fps || 30);
  const span = Math.max(0.5, opts.segmentSeconds ?? SEGMENT_SECONDS);
  const picture = opts.clips.filter((c) => c.kind === 'video' || c.kind === 'image');
  const end = picture.reduce((m, c) => Math.max(m, c.startFrame + c.durationFrames), 0);
  if (end <= 0) return [];
  const step = Math.max(1, Math.round(span * fps));
  // A long section must not turn the bar into thousands of divs; widen the
  // slices instead so the bar stays the same shape whatever the duration.
  const cap = opts.maxSegments ?? 240;
  const width = Math.ceil(end / step) > cap ? Math.ceil(end / cap) : step;

  const out: PreviewSegment[] = [];
  for (let start = 0; start < end; start += width) {
    const stop = Math.min(end, start + width);
    const sources = new Set<string>();
    const wanted = new Set<string>();
    let missingProxies = 0;
    let missingWindows = 0;
    for (const clip of picture) {
      const from = Math.max(start, clip.startFrame);
      const to = Math.min(stop, clip.startFrame + clip.durationFrames);
      if (to <= from) continue;
      const asset = opts.assets.find((a) => a.id === clip.assetId);
      if (!asset?.path) continue;
      if (!sources.has(asset.id)) {
        sources.add(asset.id);
        // Images decode instantly; only moving pictures need a proxy.
        if (clip.kind === 'video' && !sourceSeeksFast(asset)) missingProxies++;
      }
      if (clip.kind !== 'video') continue;
      // The source moments this span actually lands on, which is what moves
      // when the clip is trimmed or slipped.
      const rate = clip.playbackRate && clip.playbackRate > 0 ? clip.playbackRate : 1;
      const startS = (clip.trimBefore + (from - clip.startFrame) * rate) / fps;
      const endS = (clip.trimBefore + (to - clip.startFrame) * rate) / fps;
      const first = Math.floor(startS / WINDOW_SECONDS);
      const last = Math.max(first, Math.floor(Math.max(startS, endS - 0.001) / WINDOW_SECONDS));
      for (let index = first; index <= last; index++) {
        if (index < 0) continue;
        const key = stillWindowKey(asset.path, index);
        if (wanted.has(key)) continue;
        wanted.add(key);
        if (!opts.hasWindow(asset.path, index)) missingWindows++;
      }
    }
    const empty = sources.size === 0;
    out.push({
      startFrame: start,
      endFrame: stop,
      empty,
      missingProxies,
      missingWindows,
      ready: empty || (missingProxies === 0 && missingWindows === 0),
    });
  }
  return out;
}

/** One cache scope per timeline in a project, current timeline ranked first. */
export function scopesFromProject(opts: {
  tabId: string;
  rankBase: number;
  sequences: Sequence[];
  assets: MediaAsset[];
  fps: number;
  activeSequenceId: string;
  liveClips: TimelineClip[];
}): CacheScope[] {
  const sequences: Sequence[] = opts.sequences.length
    ? opts.sequences
    : [
        {
          id: opts.activeSequenceId || 'sequence-root',
          name: 'Timeline',
          tracks: [],
          clips: opts.liveClips,
          transitions: [],
        },
      ];
  return sequences.map((seq, i) => {
    const raw = seq.id === opts.activeSequenceId ? opts.liveClips : seq.clips || [];
    const current = seq.id === opts.activeSequenceId;
    return {
      id: `${opts.tabId}:${seq.id}`,
      rank: opts.rankBase + (current ? 0 : 10 + i),
      clips: flattenCompounds(raw, sequences),
      assets: opts.assets,
      fps: Math.max(1, opts.fps || 30),
    };
  });
}
