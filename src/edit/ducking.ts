/**
 * Audio ducking: a clip that lowers everything else while it plays.
 *
 * The duck lives on the clip that should be heard - narration, usually - and
 * says how far to pull the rest down while it runs. Both the preview and the
 * exporter read these spans, so what you hear is what gets written.
 *
 * Rules, deliberately few:
 *   - a clip never ducks itself;
 *   - a clip that ducks is never ducked (two narrations do not fight);
 *   - where two duckers overlap the same clip, the deeper one wins.
 */
import type { TimelineClip } from '../types';

/** Leaving a little signal is kinder than a hole; 95% is the deepest duck. */
export const DUCK_MAX = 0.95;

export type DuckSpan = { startFrame: number; endFrame: number; gain: number };

export function duckAmount(clip: Pick<TimelineClip, 'duck'>): number {
  const raw = Number(clip.duck);
  if (!Number.isFinite(raw) || raw <= 0) return 0;
  return Math.min(DUCK_MAX, raw);
}

export function isDucker(clip: Pick<TimelineClip, 'duck'>): boolean {
  return duckAmount(clip) > 0;
}

const endFrame = (clip: TimelineClip) => clip.startFrame + clip.durationFrames;

/**
 * When, and by how much, `clip` is pulled down by the other clips. Spans are
 * in timeline frames and never overlap: the deepest duck wins any overlap.
 */
export function duckSpansFor(clip: TimelineClip, clips: TimelineClip[]): DuckSpan[] {
  if (isDucker(clip)) return [];
  const raw: DuckSpan[] = [];
  for (const other of clips) {
    if (other.id === clip.id) continue;
    const amount = duckAmount(other);
    if (!amount) continue;
    const start = Math.max(clip.startFrame, other.startFrame);
    const end = Math.min(endFrame(clip), endFrame(other));
    if (end <= start) continue;
    raw.push({ startFrame: start, endFrame: end, gain: 1 - amount });
  }
  if (raw.length < 2) return raw;

  // Flatten overlaps by walking the boundaries, keeping the lowest gain in
  // force at each step, so the result is a simple ordered envelope.
  const edges = [...new Set(raw.flatMap((s) => [s.startFrame, s.endFrame]))].sort((a, b) => a - b);
  const out: DuckSpan[] = [];
  for (let i = 0; i < edges.length - 1; i++) {
    const start = edges[i];
    const end = edges[i + 1];
    let gain = 1;
    for (const span of raw) {
      if (span.startFrame <= start && span.endFrame >= end) gain = Math.min(gain, span.gain);
    }
    if (gain >= 1) continue;
    const last = out[out.length - 1];
    if (last && last.endFrame === start && Math.abs(last.gain - gain) < 1e-6) last.endFrame = end;
    else out.push({ startFrame: start, endFrame: end, gain });
  }
  return out;
}

/** The multiplier on `clip`'s volume at one timeline frame. */
export function duckGainAt(clip: TimelineClip, clips: TimelineClip[], frame: number): number {
  for (const span of duckSpansFor(clip, clips)) {
    if (frame >= span.startFrame && frame < span.endFrame) return span.gain;
  }
  return 1;
}

/** True when anything on the timeline ducks - lets callers skip the work. */
export function timelineHasDucking(clips: TimelineClip[]): boolean {
  return clips.some(isDucker);
}
