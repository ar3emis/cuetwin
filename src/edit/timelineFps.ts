/**
 * Timeline frame rate helpers.
 *
 * Every position in a project (clip start/length/trim, transition length,
 * keyframe, divider, asset length, playhead) is counted in timeline frames at
 * `settings.fps`. Changing the rate without converting those numbers would
 * change the timing of everything, so a rate change rescales them all by
 * newFps / oldFps. Pure functions - no store import - so tests can load this.
 */
import type { MediaAsset, Sequence, TimelineClip, TrackDivider, Transition } from '../types';

export const TIMELINE_FPS_CHOICES = [24, 25, 30, 50, 60] as const;

/**
 * Snap a probed rate to a timeline rate. `nominal` is ffprobe's r_frame_rate
 * (the rate the file was recorded at); `average` is avg_frame_rate, which for
 * variable-frame-rate screen recordings is far below the recorded rate (a 60
 * fps capture of a mostly static screen averages ~20), so it is only trusted
 * when there is no usable nominal rate and it looks like a real camera rate.
 */
export function snapTimelineFps(nominal?: number, average?: number): number | null {
  const usable = (r?: number, min = 10) => (typeof r === 'number' && Number.isFinite(r) && r >= min && r <= 241 ? r : null);
  const rate = usable(nominal) ?? usable(average, 23);
  if (rate == null) return null;
  if (rate >= 55) return 60; // 59.94, 60, and high-refresh captures (120/144) edit at 60
  let best: number = TIMELINE_FPS_CHOICES[0];
  for (const c of TIMELINE_FPS_CHOICES) if (Math.abs(c - rate) < Math.abs(best - rate)) best = c;
  return best;
}

const scaleFrame = (f: number | undefined, k: number) =>
  typeof f === 'number' && Number.isFinite(f) ? Math.round(f * k) : f;

/** Rescale one clip. Start and END are rounded (not start and length) so clips that touched still touch. */
export function rescaleClip<T extends Partial<TimelineClip>>(clip: T, k: number): T {
  if (!(k > 0) || k === 1) return clip;
  const start = Number(clip.startFrame) || 0;
  const dur = Number(clip.durationFrames) || 0;
  const s = Math.round(start * k);
  const e = Math.max(s + 1, Math.round((start + dur) * k));
  const next: T = { ...clip, startFrame: s, durationFrames: e - s };
  if (typeof clip.trimBefore === 'number') next.trimBefore = Math.max(0, Math.round(clip.trimBefore * k));
  if (typeof clip.trimAfter === 'number') next.trimAfter = Math.max(0, Math.round(clip.trimAfter * k));
  if (typeof clip.animationFrames === 'number') next.animationFrames = Math.max(1, Math.round(clip.animationFrames * k));
  if (typeof clip.fadeIn === 'number') next.fadeIn = Math.max(0, Math.round(clip.fadeIn * k));
  if (typeof clip.fadeOut === 'number') next.fadeOut = Math.max(0, Math.round(clip.fadeOut * k));
  if (Array.isArray(clip.keyframes)) next.keyframes = clip.keyframes.map((kf) => ({ ...kf, at: Math.max(0, Math.round(kf.at * k)) }));
  return next;
}

export function rescaleClips<T extends Partial<TimelineClip>>(clips: T[] | undefined, k: number): T[] {
  return Array.isArray(clips) ? clips.map((c) => rescaleClip(c, k)) : [];
}

/** Transitions must stay even (each side lends half) and at least 2 frames. */
export function rescaleTransitions<T extends Pick<Transition, 'durationFrames'>>(list: T[] | undefined, k: number): T[] {
  if (!Array.isArray(list)) return [];
  if (!(k > 0) || k === 1) return list;
  return list.map((t) => ({ ...t, durationFrames: Math.max(2, Math.round((t.durationFrames * k) / 2) * 2) }));
}

export function rescaleDividers(list: TrackDivider[] | undefined, k: number): TrackDivider[] | undefined {
  if (!Array.isArray(list) || !(k > 0) || k === 1) return list;
  return list.map((d) => ({ ...d, frame: Math.round(d.frame * k) }));
}

export function rescaleSequences(list: Sequence[] | undefined, k: number): Sequence[] {
  if (!Array.isArray(list)) return [];
  if (!(k > 0) || k === 1) return list;
  return list.map((seq) => ({
    ...seq,
    clips: rescaleClips(seq.clips, k),
    transitions: rescaleTransitions(seq.transitions, k),
    dividers: rescaleDividers(seq.dividers, k),
    view: seq.view ? { ...seq.view, playhead: Math.round(seq.view.playhead * k), zoom: seq.view.zoom / k } : seq.view,
  }));
}

export function rescaleAssets(list: MediaAsset[] | undefined, k: number): MediaAsset[] {
  if (!Array.isArray(list)) return [];
  if (!(k > 0) || k === 1) return list;
  return list.map((a) => ({ ...a, durationFrames: Math.max(1, Math.round((a.durationFrames || 0) * k)) }));
}

export { scaleFrame };
