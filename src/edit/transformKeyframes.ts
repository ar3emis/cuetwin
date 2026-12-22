/**
 * Transform keyframes on a clip (Filmora-style scale / position animation).
 *
 * `at` is a frame offset inside the clip (0 = clip start). Values hold before
 * the first key and after the last; between keys they follow the curve set
 * on the earlier key (`ease`, linear when absent).
 */
import type { KeyEase, TimelineClip, TransformKeyframe } from '../types';
import { easeProgress } from './easing';

export type TransformProp =
  | 'scale' | 'posX' | 'posY'
  | 'rotation' | 'opacity' | 'cropL' | 'cropR' | 'cropT' | 'cropB';

/** Every keyable channel, in the order electron/transformKeys.cjs PROPS lists them. */
export const TRANSFORM_PROPS: readonly TransformProp[] = [
  'scale', 'posX', 'posY', 'rotation', 'opacity', 'cropL', 'cropR', 'cropT', 'cropB',
];

/** Rest value of each channel when the clip has neither a field nor keys. */
export const TRANSFORM_DEFAULTS: Record<TransformProp, number> = {
  scale: 1, posX: 0, posY: 0, rotation: 0, opacity: 1, cropL: 0, cropR: 0, cropT: 0, cropB: 0,
};

export type SampledTransform = Record<TransformProp, number>;

/** Every channel a key can carry: the picture transform plus the audio `gain` (volume keys). */
export type KeyChannel = TransformProp | 'gain';
export const KEY_CHANNELS: readonly KeyChannel[] = [...TRANSFORM_PROPS, 'gain'];

/** True when a key carries at least one channel value. */
export function keyHasChannel(k: TransformKeyframe): boolean {
  return KEY_CHANNELS.some((p) => typeof k[p] === 'number');
}

const EPS = 0.51; // half-frame: treat nearby playhead as "on" a key

export function clipLocalFrame(clip: TimelineClip, timelineFrame: number): number {
  return Math.max(0, Math.min(clip.durationFrames, Math.round(timelineFrame - clip.startFrame)));
}

export function sortedKeys(clip: TimelineClip): TransformKeyframe[] {
  const keys = clip.keyframes || [];
  return keys.slice().sort((a, b) => a.at - b.at || 0);
}

function lerp(a: number, b: number, t: number) {
  return a + (b - a) * t;
}

function sampleProp(
  keys: TransformKeyframe[],
  prop: TransformProp,
  at: number,
  fallback: number,
): number {
  const pts = keys
    .filter((k) => typeof k[prop] === 'number')
    .map((k) => ({ at: k.at, v: k[prop] as number, ease: k.ease }));
  if (!pts.length) return fallback;
  if (at <= pts[0].at) return pts[0].v;
  if (at >= pts[pts.length - 1].at) return pts[pts.length - 1].v;
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i];
    const b = pts[i + 1];
    if (at >= a.at && at <= b.at) {
      const span = b.at - a.at || 1;
      return lerp(a.v, b.v, easeProgress(a.ease, (at - a.at) / span));
    }
  }
  return fallback;
}

/** Resolve scale/pos at a local frame (with or without keyframes). */
export function sampleTransformAt(clip: TimelineClip, localFrame: number): SampledTransform {
  const keys = sortedKeys(clip);
  const at = Math.max(0, localFrame);
  const out = {} as SampledTransform;
  for (const p of TRANSFORM_PROPS) {
    const field = clip[p];
    out[p] = sampleProp(keys, p, at, typeof field === 'number' && Number.isFinite(field) ? field : TRANSFORM_DEFAULTS[p]);
  }
  return out;
}

export function hasKeyframeAt(
  clip: TimelineClip,
  localFrame: number,
  prop?: KeyChannel,
): boolean {
  const at = Math.round(localFrame);
  return (clip.keyframes || []).some((k) => {
    if (Math.abs(k.at - at) > EPS) return false;
    if (!prop) return true;
    return typeof k[prop] === 'number';
  });
}

/** Unique key times (for timeline diamonds), nearest-frame collapsed. */
export function keyframeMarks(clip: TimelineClip): number[] {
  const seen = new Set<number>();
  const out: number[] = [];
  for (const k of sortedKeys(clip)) {
    const at = Math.round(k.at);
    if (at < 0 || at > clip.durationFrames) continue;
    if (seen.has(at)) continue;
    seen.add(at);
    out.push(at);
  }
  return out;
}

export function upsertKeyframe(
  keys: TransformKeyframe[] | undefined,
  localFrame: number,
  patch: Partial<Pick<TransformKeyframe, KeyChannel>>,
): TransformKeyframe[] {
  const at = Math.max(0, Math.round(localFrame));
  const next = (keys || []).map((k) => ({ ...k }));
  const idx = next.findIndex((k) => Math.abs(k.at - at) <= EPS);
  if (idx >= 0) {
    next[idx] = { ...next[idx], ...patch, at: next[idx].at };
  } else {
    next.push({ at, ...patch });
  }
  return next.sort((a, b) => a.at - b.at);
}

export function removeKeyframeProp(
  keys: TransformKeyframe[] | undefined,
  localFrame: number,
  prop: KeyChannel,
): TransformKeyframe[] | undefined {
  const at = Math.round(localFrame);
  const next: TransformKeyframe[] = [];
  for (const k of keys || []) {
    if (Math.abs(k.at - at) <= EPS) {
      const copy = { ...k };
      delete copy[prop];
      if (keyHasChannel(copy)) next.push(copy);
      // else drop empty key
    } else {
      next.push(k);
    }
  }
  return next.length ? next : undefined;
}

/** Toggle one property key at localFrame using `value` when adding. */
export function toggleKeyframeProp(
  clip: TimelineClip,
  localFrame: number,
  prop: KeyChannel,
  value: number,
): TransformKeyframe[] | undefined {
  if (hasKeyframeAt(clip, localFrame, prop)) {
    return removeKeyframeProp(clip.keyframes, localFrame, prop);
  }
  return upsertKeyframe(clip.keyframes, localFrame, { [prop]: value });
}

/** Key times for one channel (the arrows in the Transform panel step through these). */
export function keyframeMarksForProp(clip: TimelineClip, prop: KeyChannel): number[] {
  const out: number[] = [];
  for (const k of sortedKeys(clip)) {
    if (typeof k[prop] !== 'number') continue;
    const at = Math.round(k.at);
    if (at < 0 || at > clip.durationFrames) continue;
    if (!out.includes(at)) out.push(at);
  }
  return out;
}

/**
 * Nearest key strictly before (dir < 0) or after (dir > 0) `localFrame`, or
 * null when there is none that way. Pass `prop` to step one channel only.
 */
export function neighbourKeyframe(
  clip: TimelineClip,
  localFrame: number,
  dir: -1 | 1,
  prop?: KeyChannel,
): number | null {
  const marks = prop ? keyframeMarksForProp(clip, prop) : keyframeMarks(clip);
  const at = localFrame;
  if (dir < 0) {
    const before = marks.filter((m) => m < at - EPS);
    return before.length ? before[before.length - 1]! : null;
  }
  const after = marks.filter((m) => m > at + EPS);
  return after.length ? after[0]! : null;
}

/**
 * Move a whole key (every channel on it) to another frame. Dropping it onto an
 * existing key merges the two, with the dragged key's channels winning, so a
 * drag can never silently leave two keys on one frame.
 */
export function moveKeyframe(
  keys: TransformKeyframe[] | undefined,
  fromAt: number,
  toAt: number,
): TransformKeyframe[] | undefined {
  const from = Math.round(fromAt);
  const to = Math.max(0, Math.round(toAt));
  const list = (keys || []).map((k) => ({ ...k }));
  const moving = list.find((k) => Math.abs(k.at - from) <= EPS);
  if (!moving) return keys;
  const rest = list.filter((k) => k !== moving);
  const landing = rest.find((k) => Math.abs(k.at - to) <= EPS);
  if (landing) {
    for (const p of KEY_CHANNELS) {
      const v = moving[p];
      if (typeof v === 'number') landing[p] = v;
    }
    if (moving.ease) landing.ease = moving.ease;
  } else {
    rest.push({ ...moving, at: to });
  }
  const next = rest.sort((a, b) => a.at - b.at);
  return next.length ? next : undefined;
}

/** Drop a whole key, every channel on it, at that frame. */
export function removeKeyframeAt(
  keys: TransformKeyframe[] | undefined,
  at: number,
): TransformKeyframe[] | undefined {
  const frame = Math.round(at);
  const next = (keys || []).filter((k) => Math.abs(k.at - frame) > EPS);
  return next.length ? next : undefined;
}

export function clipHasAnimation(clip: TimelineClip): boolean {
  return (clip.keyframes || []).some(keyHasChannel);
}

/** Curve on the key at `localFrame` (undefined when there is no key there). */
export function keyEaseAt(clip: TimelineClip, localFrame: number): KeyEase | undefined | null {
  const at = Math.round(localFrame);
  const key = (clip.keyframes || []).find((k) => Math.abs(k.at - at) <= EPS && keyHasChannel(k));
  if (!key) return null;
  return key.ease || 'linear';
}

/** Set the curve for the segment that starts at the key on `localFrame`. */
export function setKeyEase(
  keys: TransformKeyframe[] | undefined,
  localFrame: number,
  ease: KeyEase,
): TransformKeyframe[] | undefined {
  const at = Math.round(localFrame);
  let hit = false;
  const next = (keys || []).map((k) => {
    if (Math.abs(k.at - at) > EPS || !keyHasChannel(k)) return k;
    hit = true;
    const copy = { ...k };
    if (ease === 'linear') delete copy.ease;
    else copy.ease = ease;
    return copy;
  });
  return hit ? next : keys;
}

/**
 * Keys re-based so local frame 0 is `offset` frames into the old clip - the
 * right half of a split, say. Every key is kept (ones before the new start or
 * past the end simply fall off-screen), so sampling gives exactly the values
 * the uncut clip had and extending the half again brings the motion back.
 */
export function shiftKeyframes(
  keys: TransformKeyframe[] | undefined,
  offset: number,
): TransformKeyframe[] | undefined {
  if (!keys || !keys.length) return keys;
  if (!offset) return keys.map((k) => ({ ...k }));
  return keys.map((k) => ({ ...k, at: k.at - offset }));
}

/**
 * Keys after a speed change. A key sits on a source frame (trim + at * rate);
 * at the new rate that same source frame is `at * oldRate / newRate` frames in.
 */
export function retimeKeyframes(
  keys: TransformKeyframe[] | undefined,
  oldRate: number,
  newRate: number,
): TransformKeyframe[] | undefined {
  if (!keys || !keys.length) return keys;
  const from = oldRate > 0 ? oldRate : 1;
  const to = newRate > 0 ? newRate : 1;
  if (Math.abs(from - to) < 1e-9) return keys.map((k) => ({ ...k }));
  const factor = from / to;
  // Keys live on whole frames (the key UI toggles at the playhead frame); two
  // keys that land on one frame after a speed-up merge, the later one winning.
  const out: TransformKeyframe[] = [];
  for (const k of [...keys].sort((a, b) => a.at - b.at)) {
    const at = Math.round(k.at * factor);
    const same = out.find((o) => o.at === at);
    if (same) Object.assign(same, { ...k, at });
    else out.push({ ...k, at });
  }
  return out;
}

/**
 * How far a clip's keys move when its in-point is trimmed or extended, so the
 * motion stays on the same picture. Media with a source moves by the source
 * frames cut (at the clip's speed); stills and text, which have no source
 * timeline, keep their motion pinned to the out-point that the head trim holds.
 * Returns the offset for `shiftKeyframes` (positive = head cut off).
 */
export function headTrimKeyShift(
  before: { startFrame: number; durationFrames: number; trimBefore?: number; playbackRate?: number },
  after: { startFrame: number; durationFrames: number; trimBefore?: number },
  hasSource: boolean,
): number {
  if (hasSource) {
    const rate = before.playbackRate && before.playbackRate > 0 ? before.playbackRate : 1;
    const cut = (after.trimBefore || 0) - (before.trimBefore || 0);
    if (cut) return Math.round(cut / rate);
  }
  return Math.round(before.durationFrames - after.durationFrames);
}

/**
 * Transform of a compound's child once it is flattened onto the parent
 * timeline. `childOffset` is the child-local frame at the flattened clip's
 * first frame, `rate` the compound's speed (child frames per parent frame) and
 * `parentOffset` the compound-local frame at that same instant.
 *
 * Framing composes like the static case in flattenCompounds: scale multiplies,
 * and the child's offset is measured in the parent's (scaled) frame. With keys
 * on only one side the result is still piecewise linear, so keys at the union
 * of both sides' key times reproduce it exactly; when both sides animate scale
 * the product is curved and extra samples keep it within a hair of the preview
 * of the nested timeline.
 */
export function composeFlattenedTransform(
  child: TimelineClip,
  parent: TimelineClip,
  childOffset: number,
  rate: number,
  parentOffset: number,
): { scale: number; posX: number; posY: number; keyframes?: TransformKeyframe[] } {
  const r = rate > 0 ? rate : 1;
  const childAnimated = clipHasAnimation(child);
  const parentAnimated = clipHasAnimation(parent);
  const at = (f: number) => {
    const c = sampleTransformAt(child, childOffset + f * r);
    const p = sampleTransformAt(parent, parentOffset + f);
    return {
      scale: c.scale * p.scale,
      posX: p.posX + c.posX * p.scale,
      posY: p.posY + c.posY * p.scale,
    };
  };
  if (!childAnimated && !parentAnimated) {
    const s = at(0);
    return { scale: s.scale, posX: s.posX, posY: s.posY };
  }
  if (childAnimated && !parentAnimated) {
    // Only the child moves: map each of its keys channel by channel (exact,
    // curves included) through the section's fixed framing.
    const p = sampleTransformAt(parent, parentOffset);
    const keyframes: TransformKeyframe[] = [];
    for (const k of child.keyframes || []) {
      if (!keyHasChannel(k)) continue;
      const next: TransformKeyframe = { at: (k.at - childOffset) / r };
      for (const prop of KEY_CHANNELS) {
        const v = k[prop];
        if (typeof v !== 'number') continue;
        next[prop] = prop === 'scale' ? v * p.scale
          : prop === 'posX' ? p.posX + v * p.scale
          : prop === 'posY' ? p.posY + v * p.scale
          : v;
      }
      if (k.ease) next.ease = k.ease;
      keyframes.push(next);
    }
    keyframes.sort((a, b) => a.at - b.at);
    const first = at(0);
    return { scale: first.scale, posX: first.posX, posY: first.posY, keyframes };
  }
  const times = new Set<number>();
  for (const k of child.keyframes || []) times.add((k.at - childOffset) / r);
  for (const k of parent.keyframes || []) times.add(k.at - parentOffset);
  let sorted = [...times].filter((t) => Number.isFinite(t)).sort((a, b) => a - b);
  if (childAnimated && parentAnimated && sorted.length > 1) {
    // Product of two moving curves: subdivide each span so the lerp tracks it.
    const dense: number[] = [];
    for (let i = 0; i < sorted.length - 1; i++) {
      const a = sorted[i]!;
      const b = sorted[i + 1]!;
      const steps = Math.min(16, Math.max(1, Math.ceil(b - a)));
      for (let j = 0; j < steps; j++) dense.push(a + ((b - a) * j) / steps);
    }
    dense.push(sorted[sorted.length - 1]!);
    sorted = dense;
  }
  // With only one side moving, the composition is affine in that side's
  // values, so copying its key curves keeps the motion exact. (Both sides
  // moving is sampled densely above and stays linear between samples.)
  // Section-only motion: its key curves carry over where every channel shares
  // the key times (zoom regions always do).
  const easeAt = new Map<number, KeyEase>();
  if (!childAnimated) {
    for (const k of parent.keyframes || []) {
      if (!k.ease || k.ease === 'linear') continue;
      if (typeof k.scale !== 'number' || typeof k.posX !== 'number' || typeof k.posY !== 'number') continue;
      easeAt.set(k.at - parentOffset, k.ease);
    }
  }
  const keyframes: TransformKeyframe[] = sorted.map((t) => {
    const ease = easeAt.get(t);
    return { at: t, ...at(t), ...(ease ? { ease } : {}) };
  });
  // Rotation, opacity and crop are the child's own (sections do not carry
  // them): its keys for those channels ride along, re-based, curves intact.
  for (const k of child.keyframes || []) {
    const extra: TransformKeyframe = { at: (k.at - childOffset) / r };
    let any = false;
    for (const p of KEY_CHANNELS) {
      if (p === 'scale' || p === 'posX' || p === 'posY') continue;
      const v = k[p];
      if (typeof v === 'number') { extra[p] = v; any = true; }
    }
    if (!any) continue;
    if (k.ease) extra.ease = k.ease;
    keyframes.push(extra);
  }
  keyframes.sort((a, b) => a.at - b.at);
  // Static fields: the pose where the flattened clip starts, for readers that
  // ignore keys (the keys themselves are what the preview and export sample).
  const first = at(0);
  return { ...first, keyframes };
}
