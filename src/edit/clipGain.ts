/**
 * Audio fades and volume keyframes on a clip.
 *
 * `fadeIn` / `fadeOut` are timeline frames at the clip's edges (linear ramps).
 * Volume keys are the `gain` channel of the clip's keyframes (clip-local
 * frames, multiplier on top of the clip's volume, curve from `ease`), so
 * split, trim, speed and fps changes move them exactly like transform keys.
 * An edge that a transition owns keeps the transition's curve instead of the
 * fade. The export draws the same curve (electron/clipGain.cjs).
 */
import type { TimelineClip, TransformKeyframe } from '../types';
import { easeProgress } from './easing';

export const GAIN_MAX = 4;

/** Gain keys in time order. */
export function gainKeys(clip: Pick<TimelineClip, 'keyframes'>): TransformKeyframe[] {
  return (clip.keyframes || [])
    .filter((k) => k && Number.isFinite(k.at) && typeof k.gain === 'number' && Number.isFinite(k.gain))
    .slice()
    .sort((a, b) => a.at - b.at);
}

/** The keyed gain multiplier at a clip-local frame (1 when there are no keys). */
export function sampleGain(clip: Pick<TimelineClip, 'keyframes'>, localFrame: number): number {
  const pts = gainKeys(clip);
  if (!pts.length) return 1;
  const at = localFrame;
  if (at <= pts[0]!.at) return pts[0]!.gain!;
  const last = pts[pts.length - 1]!;
  if (at >= last.at) return last.gain!;
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i]!;
    const b = pts[i + 1]!;
    if (at >= a.at && at <= b.at) {
      const span = b.at - a.at || 1;
      return a.gain! + (b.gain! - a.gain!) * easeProgress(a.ease, (at - a.at) / span);
    }
  }
  return 1;
}

export function fadeFrames(clip: Pick<TimelineClip, 'fadeIn' | 'fadeOut' | 'durationFrames'>): { fadeIn: number; fadeOut: number } {
  const d = Math.max(0, clip.durationFrames || 0);
  const f = (v: number | undefined) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.min(v, d) : 0);
  return { fadeIn: f(clip.fadeIn), fadeOut: f(clip.fadeOut) };
}

export function hasAudioEnvelope(clip: Pick<TimelineClip, 'fadeIn' | 'fadeOut' | 'durationFrames' | 'keyframes'>): boolean {
  const { fadeIn, fadeOut } = fadeFrames(clip);
  return fadeIn > 0 || fadeOut > 0 || gainKeys(clip).length > 0;
}

/**
 * Envelope multiplier at a clip-local frame (fractional frames are fine):
 * fade-in ramp x fade-out ramp x keyed gain. `skipIn` / `skipOut` drop a fade
 * on an edge a transition already shapes.
 */
export function clipEnvelopeGain(
  clip: Pick<TimelineClip, 'fadeIn' | 'fadeOut' | 'durationFrames' | 'keyframes'>,
  localFrame: number,
  opts: { skipIn?: boolean; skipOut?: boolean } = {},
): number {
  const d = Math.max(0, clip.durationFrames || 0);
  const { fadeIn, fadeOut } = fadeFrames(clip);
  let g = 1;
  if (fadeIn > 0 && !opts.skipIn) g *= Math.max(0, Math.min(1, localFrame / fadeIn));
  if (fadeOut > 0 && !opts.skipOut) g *= Math.max(0, Math.min(1, (d - localFrame) / fadeOut));
  return g * sampleGain(clip, Math.max(0, Math.min(d, localFrame)));
}

/**
 * Clip-local seconds where the envelope bends, densely inside fades and eased
 * key spans, so a scheduled Web Audio ramp follows the curve closely.
 */
export function envelopeBreakpoints(clip: Pick<TimelineClip, 'fadeIn' | 'fadeOut' | 'durationFrames' | 'keyframes'>, fps: number): number[] {
  const out: number[] = [];
  const dense = (a: number, b: number, n: number) => {
    for (let i = 0; i <= n; i++) out.push((a + ((b - a) * i) / n) / fps);
  };
  const d = Math.max(0, clip.durationFrames || 0);
  const { fadeIn, fadeOut } = fadeFrames(clip);
  if (fadeIn > 0) dense(0, fadeIn, 24);
  if (fadeOut > 0) dense(d - fadeOut, d, 24);
  const keys = gainKeys(clip);
  for (let i = 0; i < keys.length; i++) {
    const a = keys[i]!;
    const b = keys[i + 1];
    if (!b) { out.push(a.at / fps); break; }
    dense(a.at, b.at, a.ease && a.ease !== 'linear' ? 24 : 1);
  }
  return out;
}

/** Export payload fields (seconds), or {} when the clip has no envelope. */
export function envelopeExportFields(clip: TimelineClip, fps: number) {
  if (!hasAudioEnvelope(clip)) return {};
  const { fadeIn, fadeOut } = fadeFrames(clip);
  const keys = gainKeys(clip).map((k) => ({ atSeconds: k.at / fps, gain: k.gain!, ...(k.ease && k.ease !== 'linear' ? { ease: k.ease } : {}) }));
  return {
    ...(fadeIn > 0 ? { fadeInSeconds: fadeIn / fps } : {}),
    ...(fadeOut > 0 ? { fadeOutSeconds: fadeOut / fps } : {}),
    ...(keys.length ? { gainKeys: keys } : {}),
  };
}
