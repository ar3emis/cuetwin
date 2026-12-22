/**
 * Zoom regions (screen-recording style "zoom in on this part").
 *
 * A region is stored as four transform keys on the clip, all tagged with the
 * region's `zoomId`:
 *
 *   start --ease in--> in ====== hold ====== out --ease out--> end
 *
 * `start`/`end` hold the clip's own transform (what it would show without the
 * zoom), `in`/`out` hold the zoomed framing. Because it is ordinary keyframe
 * data, the preview (sampleTransformAt) and the export (transformKeys.cjs)
 * already draw it identically, and split / trim / fps change / copy-paste /
 * compound flattening all carry it along. The `in` key also records the
 * region's parameters (zoom, target) so the Zoom panel can edit it later.
 *
 * Framing maths (same model as the renderer): the picture is fitted to the
 * frame, scaled by `scale` about the frame centre, then moved by
 * (posX, posY) frame fractions. A frame point f (fraction offset from centre)
 * shows picture point p = (f - pos) / scale. To centre target f at zoom z on
 * top of the base transform (bs, bp): scale = bs * z, pos = -(f - bp) * z,
 * clamped so the picture always covers the frame (no black edges).
 */
import type { KeyEase, TimelineClip, TransformKeyframe } from '../types';
import { sampleTransformAt } from './transformKeyframes';

export interface ZoomRegion {
  id: string;
  /** Clip-local frames. start < end. */
  start: number;
  end: number;
  /** 1 = no zoom. */
  zoom: number;
  /** Target centre, 0..1 of the frame (0.5, 0.5 = middle). */
  x: number;
  y: number;
  /** Frames spent zooming in / out (inside [start, end]). */
  easeIn: number;
  easeOut: number;
  ease: KeyEase;
}

export const ZOOM_LIMITS = { min: 1.05, max: 5 } as const;

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const num = (v: unknown, d: number) => (typeof v === 'number' && Number.isFinite(v) ? v : d);

export function newZoomId(): string {
  return `zoom-${Math.random().toString(36).slice(2, 10)}`;
}

/** Complete regions on a clip (a group missing keys - e.g. cut by a split - is not editable). */
export function zoomRegionsOf(clip: Pick<TimelineClip, 'keyframes'>): ZoomRegion[] {
  const groups = new Map<string, TransformKeyframe[]>();
  for (const k of clip.keyframes || []) {
    if (!k.zoomId) continue;
    const list = groups.get(k.zoomId) || [];
    list.push(k);
    groups.set(k.zoomId, list);
  }
  const out: ZoomRegion[] = [];
  for (const [id, keys] of groups) {
    const role = (r: string) => keys.find((k) => k.zoomRole === r);
    const s = role('start'), i = role('in'), o = role('out'), e = role('end');
    if (!s || !i || !o || !e) continue;
    out.push({
      id,
      start: s.at,
      end: e.at,
      zoom: num(i.zoom, num(i.scale, 2)),
      x: num(i.zoomX, 0.5),
      y: num(i.zoomY, 0.5),
      easeIn: Math.max(0, i.at - s.at),
      easeOut: Math.max(0, e.at - o.at),
      ease: s.ease || 'in-out',
    });
  }
  return out.sort((a, b) => a.start - b.start);
}

/** Keys of `clip` without the given region (or without any region when id is omitted). */
export function stripZoomKeys(keys: TransformKeyframe[] | undefined, id?: string): TransformKeyframe[] {
  return (keys || []).filter((k) => !k.zoomId || (id !== undefined && k.zoomId !== id));
}

/** Sanitise a region against the clip length; keeps at least 2 frames of hold when possible. */
export function normalizeZoomRegion(r: ZoomRegion, clipFrames: number): ZoomRegion {
  const maxEnd = Math.max(2, Math.round(clipFrames));
  const start = clamp(Math.round(r.start), 0, maxEnd - 2);
  const end = clamp(Math.round(Math.max(r.end, start + 2)), start + 2, maxEnd);
  const len = end - start;
  let easeIn = clamp(Math.round(r.easeIn), 0, len);
  let easeOut = clamp(Math.round(r.easeOut), 0, len);
  if (easeIn + easeOut > len) {
    const k = len / (easeIn + easeOut);
    easeIn = Math.floor(easeIn * k);
    easeOut = Math.floor(easeOut * k);
  }
  return {
    ...r,
    start,
    end,
    easeIn,
    easeOut,
    zoom: clamp(num(r.zoom, 2), ZOOM_LIMITS.min, ZOOM_LIMITS.max),
    x: clamp(num(r.x, 0.5), 0, 1),
    y: clamp(num(r.y, 0.5), 0, 1),
    ease: r.ease || 'in-out',
  };
}

/** Scale/pos that centre (x, y) at `zoom` on top of a base pose, never exposing the edges. */
export function zoomFraming(
  base: { scale: number; posX: number; posY: number },
  zoom: number,
  x: number,
  y: number,
): { scale: number; posX: number; posY: number } {
  const scale = base.scale * zoom;
  const limit = Math.max(0, (scale - 1) / 2);
  const posX = clamp(-((x - 0.5) - base.posX) * zoom, -limit, limit);
  const posY = clamp(-((y - 0.5) - base.posY) * zoom, -limit, limit);
  return { scale, posX, posY };
}

/**
 * Write (or rewrite) one region's four keys on a clip. Base framing is what the
 * clip shows at the region edges without any zoom keys, so a region on a clip
 * with its own Ken Burns keys returns to that motion afterwards.
 */
export function applyZoomRegion(clip: TimelineClip, region: ZoomRegion): TransformKeyframe[] {
  const r = normalizeZoomRegion(region, clip.durationFrames);
  const others = stripZoomKeys(clip.keyframes, r.id);
  const baseClip = { ...clip, keyframes: stripZoomKeys(clip.keyframes) } as TimelineClip;
  const baseIn = sampleTransformAt(baseClip, r.start);
  const baseOut = sampleTransformAt(baseClip, r.end);
  const zoomIn = zoomFraming(sampleTransformAt(baseClip, r.start + r.easeIn), r.zoom, r.x, r.y);
  const zoomOut = zoomFraming(sampleTransformAt(baseClip, r.end - r.easeOut), r.zoom, r.x, r.y);
  const tag = { zoomId: r.id };
  const keys: TransformKeyframe[] = [
    { at: r.start, ...baseIn, ease: r.ease, ...tag, zoomRole: 'start' },
    { at: r.start + r.easeIn, ...zoomIn, ease: 'linear', ...tag, zoomRole: 'in', zoom: r.zoom, zoomX: r.x, zoomY: r.y },
    { at: r.end - r.easeOut, ...zoomOut, ease: r.ease, ...tag, zoomRole: 'out' },
    { at: r.end, ...baseOut, ...tag, zoomRole: 'end' },
  ];
  // Other keys that fall strictly inside the region would pull the zoom off its
  // framing, so the region owns its span.
  const outside = others.filter((k) => k.zoomId || k.at < r.start || k.at > r.end);
  return [...outside, ...keys].sort((a, b) => a.at - b.at);
}

export function removeZoomRegion(clip: TimelineClip, id: string): TransformKeyframe[] | undefined {
  const next = stripZoomKeys(clip.keyframes, id);
  return next.length ? next : undefined;
}

/** Regions overlapping `[start, end]` other than `ignoreId`. */
export function zoomRegionOverlaps(clip: TimelineClip, start: number, end: number, ignoreId?: string): boolean {
  return zoomRegionsOf(clip).some((r) => r.id !== ignoreId && r.start < end && start < r.end);
}

/** A default region at a clip-local frame, fitted into the free space around it. */
export function defaultZoomRegion(clip: TimelineClip, localFrame: number, fps: number): ZoomRegion | null {
  const len = Math.round(clip.durationFrames);
  if (len < 6) return null;
  const want = Math.min(len, Math.round(fps * 2.5));
  const taken = zoomRegionsOf(clip);
  let start = clamp(Math.round(localFrame), 0, Math.max(0, len - 2));
  // Step past a region the playhead sits in.
  const inside = taken.find((r) => start >= r.start && start < r.end);
  if (inside) start = inside.end;
  const nextStart = taken.filter((r) => r.start >= start).reduce((m, r) => Math.min(m, r.start), len);
  const end = Math.min(nextStart, start + want);
  if (end - start < 4) return null;
  const ramp = Math.max(1, Math.min(Math.round(fps * 0.4), Math.floor((end - start) / 3)));
  return { id: newZoomId(), start, end, zoom: 2, x: 0.5, y: 0.5, easeIn: ramp, easeOut: ramp, ease: 'in-out' };
}

// ------------------------------------------------------------ cursor auto zoom

/** [seconds from recording start, x 0..1, y 0..1] */
export type CursorSample = [number, number, number];

export interface AutoZoomOptions {
  fps: number;
  /** Cursor must stay within this radius (frame fraction) ... */
  dwellRadius?: number;
  /** ... for at least this long to count as "working here". */
  dwellSeconds?: number;
  zoom?: number;
  leadSeconds?: number;
  tailSeconds?: number;
  mergeGapSeconds?: number;
  maxRegions?: number;
}

/**
 * Regions from a recorded cursor track: zoom where the cursor settles (typing,
 * reading, clicking around one spot) after moving, and leave the wide shot
 * while it travels. Times are mapped through the clip's trim and speed.
 */
export function autoZoomFromCursor(
  samples: CursorSample[],
  clip: Pick<TimelineClip, 'durationFrames' | 'trimBefore' | 'playbackRate'>,
  opts: AutoZoomOptions,
): ZoomRegion[] {
  const fps = opts.fps;
  const radius = opts.dwellRadius ?? 0.05;
  const dwell = opts.dwellSeconds ?? 0.8;
  const lead = opts.leadSeconds ?? 0.45;
  const tail = opts.tailSeconds ?? 0.5;
  const mergeGap = opts.mergeGapSeconds ?? 1.2;
  const zoom = opts.zoom ?? 1.8;
  const rate = clip.playbackRate && clip.playbackRate > 0 ? clip.playbackRate : 1;
  const toLocal = (sec: number) => (sec * fps - (clip.trimBefore || 0)) / rate;
  const pts = (samples || [])
    .filter((s) => Array.isArray(s) && s.length >= 3 && s.every((v) => Number.isFinite(v)))
    .sort((a, b) => a[0] - b[0]);
  type Dwell = { t0: number; t1: number; x: number; y: number; n: number };
  const dwells: Dwell[] = [];
  let i = 0;
  while (i < pts.length) {
    let j = i;
    let sx = 0, sy = 0, n = 0;
    const cx = pts[i][1], cy = pts[i][2];
    while (j < pts.length && Math.hypot(pts[j][1] - cx, pts[j][2] - cy) <= radius) {
      sx += pts[j][1]; sy += pts[j][2]; n++; j++;
    }
    const t0 = pts[i][0];
    const t1 = pts[Math.max(i, j - 1)][0];
    if (t1 - t0 >= dwell && n > 0) {
      dwells.push({ t0, t1, x: sx / n, y: sy / n, n });
      i = j;
    } else {
      i++;
    }
  }
  // Merge dwells that are close in time and place into one continuous zoom.
  const merged: Dwell[] = [];
  for (const d of dwells) {
    const last = merged[merged.length - 1];
    if (last && d.t0 - last.t1 <= mergeGap && Math.hypot(d.x - last.x, d.y - last.y) <= radius * 3) {
      const n = last.n + d.n;
      last.x = (last.x * last.n + d.x * d.n) / n;
      last.y = (last.y * last.n + d.y * d.n) / n;
      last.n = n;
      last.t1 = d.t1;
    } else merged.push({ ...d });
  }
  const len = clip.durationFrames;
  const ramp = Math.max(1, Math.round(fps * 0.4));
  const out: ZoomRegion[] = [];
  for (const d of merged) {
    const start = Math.round(toLocal(d.t0 - lead));
    const end = Math.round(toLocal(d.t1 + tail));
    const prev = out[out.length - 1];
    // Never overlap: a zoom that starts before the previous one ends starts at its end.
    const s = clamp(Math.max(start, prev ? prev.end : 0), 0, len);
    const e = clamp(end, 0, len);
    if (e - s < ramp * 2 + 2) continue;
    out.push(normalizeZoomRegion({ id: newZoomId(), start: s, end: e, zoom, x: d.x, y: d.y, easeIn: ramp, easeOut: ramp, ease: 'in-out' }, len));
    if (opts.maxRegions && out.length >= opts.maxRegions) break;
  }
  return out;
}
