/**
 * Before/after pictures of the open timeline.
 *
 * The agent loop takes one snapshot before the model's first tool call and
 * one after the last, and the diff is what the user is told - not what the
 * model claims it did. A tool that returned ok:true but changed nothing shows
 * up as "Timeline unchanged." instead of a confident "Done".
 */
import { useProjectStore } from '../store/projectStore';

export type TimelineSnapshot = {
  sequenceId: string;
  durationFrames: number;
  /** Needed to print the summary in seconds; consumers can ignore it. */
  fps: number;
  canvas: string;
  clips: Array<{
    id: string;
    trackId: string;
    startFrame: number;
    durationFrames: number;
    kind: string;
    name: string;
    trimBefore: number;
    volume: number;
    playbackRate: number;
  }>;
  transitions: number;
  playhead: number;
};

export type TimelineDiff = {
  changed: boolean;
  summary: string;
  added: number;
  removed: number;
  moved: number;
  trimmed: number;
  /** Volume, speed or rename edits that leave the clip where it was. */
  adjusted: number;
  /** Seconds. */
  durationBefore: number;
  durationAfter: number;
};

export function snapshotTimeline(): TimelineSnapshot {
  const s = useProjectStore.getState();
  return {
    sequenceId: s.activeSequenceId,
    durationFrames: s.totalDuration(),
    fps: s.settings.fps,
    canvas: `${s.settings.aspect} ${s.settings.resolution}`,
    clips: s.clips.map((c) => ({
      id: c.id,
      trackId: c.trackId,
      startFrame: c.startFrame,
      durationFrames: c.durationFrames,
      kind: c.kind,
      name: c.name,
      trimBefore: c.trimBefore,
      volume: c.volume,
      playbackRate: c.playbackRate || 1,
    })),
    transitions: s.transitions.length,
    playhead: s.playhead,
  };
}

function clock(frames: number, fps: number): string {
  const total = Math.max(0, Math.round(frames / Math.max(1, fps)));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const sec = total % 60;
  const ss = String(sec).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

const clips = (n: number) => `${n} clip${n === 1 ? '' : 's'}`;

/**
 * Compare two snapshots. The playhead is deliberately not a "change": moving
 * it edits nothing, and reporting it would let set_playhead pass for work.
 */
export function diffTimeline(before: TimelineSnapshot, after: TimelineSnapshot): TimelineDiff {
  const fps = after.fps || before.fps || 30;
  const beforeById = new Map(before.clips.map((c) => [c.id, c]));
  const afterById = new Map(after.clips.map((c) => [c.id, c]));

  let added = 0;
  let removed = 0;
  let moved = 0;
  let trimmed = 0;
  let adjusted = 0;
  for (const c of after.clips) if (!beforeById.has(c.id)) added += 1;
  for (const was of before.clips) {
    const now = afterById.get(was.id);
    if (!now) {
      removed += 1;
      continue;
    }
    const isTrimmed =
      now.durationFrames !== was.durationFrames ||
      now.trimBefore !== was.trimBefore ||
      now.playbackRate !== was.playbackRate;
    const isMoved = now.startFrame !== was.startFrame || now.trackId !== was.trackId;
    const isAdjusted = now.volume !== was.volume || now.name !== was.name || now.kind !== was.kind;
    if (isTrimmed) trimmed += 1;
    else if (isMoved) moved += 1;
    else if (isAdjusted) adjusted += 1;
  }

  const parts: string[] = [];
  if (before.sequenceId !== after.sequenceId) parts.push('switched to another sequence');
  if (added) parts.push(`added ${clips(added)}`);
  if (removed) parts.push(`removed ${clips(removed)}`);
  if (trimmed) parts.push(`trimmed ${clips(trimmed)}`);
  if (moved) parts.push(`moved ${clips(moved)}`);
  if (adjusted) parts.push(`changed ${clips(adjusted)}`);
  if (before.transitions !== after.transitions) {
    parts.push(`transitions ${before.transitions} → ${after.transitions}`);
  }
  if (before.canvas !== after.canvas) parts.push(`canvas ${before.canvas} → ${after.canvas}`);
  if (before.durationFrames !== after.durationFrames) {
    parts.push(`${clock(before.durationFrames, before.fps || fps)} → ${clock(after.durationFrames, fps)}`);
  }

  return {
    changed: parts.length > 0,
    summary: parts.length ? parts.join(', ') : 'no change',
    added,
    removed,
    moved,
    trimmed,
    adjusted,
    durationBefore: Number((before.durationFrames / (before.fps || fps)).toFixed(2)),
    durationAfter: Number((after.durationFrames / fps).toFixed(2)),
  };
}
