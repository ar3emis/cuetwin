/**
 * "Expand Full" (clip right-click menu): give a trimmed video clip back its
 * whole recording so it can be re-cut.
 *
 * Placement: the clip keeps its timeline start and the restored head plays
 * from there - the clip becomes the full recording starting where it starts
 * now, and only frames AFTER it move (magnet ripple) or it steps to a free
 * layer (magnet off). The alternative, growing the head to the left so the
 * visible picture stays put, would have to push earlier clips left (the
 * magnet never moves what is before an edit, and packTrack keeps the first
 * clip's start) or run past frame 0 - two new rules for one command. Keeping
 * the start is also what a speed change and an out-point trim already do,
 * so every length change on the timeline ripples the same way.
 *
 * Pure helpers only; the store action lives in projectStore.expandClipsFull.
 */
import type { MediaAsset, TimelineClip, TransformKeyframe } from '../types';
import { shiftKeyframes } from './transformKeyframes';

export type ExpandFullBlock = 'not-video' | 'freeze' | 'offline' | 'already-full';

const rateOf = (clip: Pick<TimelineClip, 'playbackRate'>) =>
  clip.playbackRate && clip.playbackRate > 0 ? clip.playbackRate : 1;

/**
 * Length of the clip's recording in project frames, or 0 when it cannot be
 * trusted: the file is not in the media library, is still being recorded or
 * converted, or has not been probed yet (its duration is a placeholder).
 */
export function expandSourceFrames(clip: TimelineClip, assets: MediaAsset[]): number {
  const asset = clip.assetId ? assets.find((a) => a.id === clip.assetId) : undefined;
  if (!asset) return 0;
  if (asset.recordingStatus) return 0;
  if (asset.probed === false) return 0;
  const n = Math.floor(Number(asset.durationFrames) || 0);
  return n > 0 ? n : 0;
}

/** Timeline length of the full recording at the clip's speed. */
export function fullTimelineFrames(sourceFrames: number, playbackRate?: number): number {
  return Math.max(1, Math.floor(sourceFrames / rateOf({ playbackRate })));
}

/** Why the clip cannot be expanded, or null when it can. */
export function expandFullBlock(clip: TimelineClip | undefined, assets: MediaAsset[]): ExpandFullBlock | null {
  if (!clip || clip.kind !== 'video') return 'not-video';
  const asset = clip.assetId ? assets.find((a) => a.id === clip.assetId) : undefined;
  if (asset && asset.kind !== 'video') return 'not-video';
  if (clip.freeze) return 'freeze';
  const source = expandSourceFrames(clip, assets);
  if (!source) return 'offline';
  const trim = Math.max(0, clip.trimBefore || 0);
  if (trim <= 0 && clip.durationFrames >= fullTimelineFrames(source, clip.playbackRate)) return 'already-full';
  return null;
}

export function expandFullBlockText(block: ExpandFullBlock | null): string {
  switch (block) {
    case 'not-video': return 'Only video clips can be expanded';
    case 'freeze': return 'A freeze frame holds one picture - unfreeze it first';
    case 'offline': return 'The source file is offline or still being prepared';
    case 'already-full': return 'This clip already shows its whole recording';
    default: return 'Restore the whole recording so you can re-cut this clip';
  }
}

/**
 * The clip over its whole source. Keys stay on the same source frames: the
 * restored head pushes them later by trimBefore / speed (the same shift an
 * in-point trim applies in settleResizeKeys, in reverse).
 */
export function expandClipFull(clip: TimelineClip, sourceFrames: number, startFrame = clip.startFrame): TimelineClip {
  const rate = rateOf(clip);
  const head = Math.round(Math.max(0, clip.trimBefore || 0) / rate);
  const next: TimelineClip = {
    ...clip,
    startFrame: Math.max(0, Math.round(startFrame)),
    trimBefore: 0,
    durationFrames: fullTimelineFrames(sourceFrames, rate),
  };
  delete next.trimAfter;
  if (clip.keyframes?.length && head) next.keyframes = shiftKeyframes(clip.keyframes, -head) as TransformKeyframe[];
  return next;
}

/**
 * Where a companion (linked audio) starts once both it and its picture are
 * expanded, so the two stay in sync. Each clip's "source zero" is the
 * timeline frame where its recording's first frame would sit
 * (start - trimBefore / speed); the companion keeps its source-zero offset
 * from the picture, which is 0 for a clip's own soundtrack.
 */
export function companionExpandedStart(
  picture: Pick<TimelineClip, 'startFrame' | 'trimBefore' | 'playbackRate'>,
  pictureNewStart: number,
  companion: Pick<TimelineClip, 'startFrame' | 'trimBefore' | 'playbackRate'>,
): number {
  const zero = (c: Pick<TimelineClip, 'startFrame' | 'trimBefore' | 'playbackRate'>) =>
    c.startFrame - Math.max(0, c.trimBefore || 0) / rateOf(c);
  return Math.round(pictureNewStart + (zero(companion) - zero(picture)));
}
