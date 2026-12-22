/**
 * Right-clicking a clip that is already part of a multi-selection must keep
 * the whole set. Collapsing to the target made "Normalize selected" and other
 * group actions run on one clip.
 */
export function selectionAfterContextClick(clipId: string, selectedIds: string[]) {
  if (selectedIds.includes(clipId)) return selectedIds.slice();
  return [clipId];
}

/**
 * Ids to feed Normalize. One clip -> that clip (level to the Audio-tab target).
 * Nothing selected -> undefined (every clip with sound). Several -> those clips.
 */
export function loudnessMatchClipIds(selectedIds: string[]) {
  if (!selectedIds.length) return undefined;
  return selectedIds.slice();
}

type PlayableClip = {
  id: string;
  kind: string;
  startFrame: number;
  durationFrames: number;
  sequenceId?: string;
};

type SequenceLike = {
  id: string;
  clips?: PlayableClip[];
};

export type PlaybackArmPlan =
  | { action: 'none' }
  | { action: 'seek', frame: number }
  | { action: 'switch', sequenceId: string, clipId: string, frame: number };

const PLAYABLE = new Set(['video', 'audio', 'image', 'text', 'compound']);

function primarySelectedId(selectedClipId: string | null | undefined, selectedClipIds: string[]): string | null {
  if (selectedClipId) return selectedClipId;
  if (selectedClipIds.length) return selectedClipIds[selectedClipIds.length - 1] ?? null;
  return null;
}


/**
 * Where transport should land before play, given the current selection.
 *
 * Cross-sequence selection: switch into that sequence/section and seek to the
 * clip so Play covers the right content (fixes "always plays current section").
 * Same-sequence selection: leave the playhead alone - never snap to the
 * selected clip start on Play/Space (user rejected that jump).
 * No selection keeps playhead as-is.
 */
export function planPlaybackFromSelection(input: {
  clips: PlayableClip[];
  sequences: SequenceLike[];
  activeSequenceId: string;
  selectedClipId: string | null | undefined;
  selectedClipIds: string[];
  playhead: number;
}): PlaybackArmPlan {
  const id = primarySelectedId(input.selectedClipId ?? null, input.selectedClipIds);
  if (!id) return { action: 'none' };

  let clip = input.clips.find((c) => c.id === id);
  let ownerId = input.activeSequenceId;

  if (!clip) {
    for (const seq of input.sequences) {
      if (seq.id === input.activeSequenceId) continue;
      const found = (seq.clips || []).find((c) => c.id === id);
      if (found) {
        clip = found;
        ownerId = seq.id;
        break;
      }
    }
  }

  if (!clip || !PLAYABLE.has(clip.kind)) return { action: 'none' };

  // Only jump when the selection lives on another sequence/section. Seeking
  // on the open timeline made Play snap to the selected clip start - rejected.
  if (ownerId !== input.activeSequenceId) {
    const frame = Math.max(0, Math.round(clip.startFrame));
    return { action: 'switch', sequenceId: ownerId, clipId: clip.id, frame };
  }

  return { action: 'none' };
}