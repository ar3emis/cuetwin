type TrackLike = { id: string; kind: string; name?: string };
type ClipLike = { trackId: string; kind?: string; sequenceId?: string };
type SequenceLike = {
  id: string;
  role?: string;
  parentSequenceId?: string;
  clips?: ClipLike[];
};

/**
 * Nested sections share track ids with the open timeline. A sibling timeline
 * may reuse default ids like `track-v2`, so only descendants count.
 */
export function nestedSequenceIds(
  liveClips: ClipLike[],
  sequences: SequenceLike[],
  activeSequenceId: string,
) {
  const nested = new Set<string>();
  for (const clip of liveClips) {
    if (clip.kind === 'compound' && clip.sequenceId) nested.add(clip.sequenceId);
  }
  let grew = true;
  while (grew) {
    grew = false;
    for (const seq of sequences) {
      if (nested.has(seq.id) || seq.id === activeSequenceId) continue;
      const parent = seq.parentSequenceId;
      if (parent && (parent === activeSequenceId || nested.has(parent))) {
        nested.add(seq.id);
        grew = true;
      }
    }
  }
  return nested;
}

/** Live clips plus clips inside nested sections of the open timeline. */
export function clipsOnAnyTimeline(
  liveClips: ClipLike[],
  sequences: SequenceLike[],
  activeSequenceId: string,
) {
  const nested = nestedSequenceIds(liveClips, sequences, activeSequenceId);
  const out = liveClips.slice();
  for (const seq of sequences) {
    if (seq.id === activeSequenceId) continue;
    if (!nested.has(seq.id)) continue;
    if (seq.clips?.length) out.push(...seq.clips);
  }
  return out;
}

export function trackHasClips(trackId: string, clips: ClipLike[]) {
  return clips.some((c) => c.trackId === trackId);
}

export type DeleteTrackBlock = 'missing' | 'has-clips' | 'last-of-kind';

function kindKeepRank(track: TrackLike, index: number) {
  const m = /(\d+)/.exec(String(track.name || ''));
  const n = m ? parseInt(m[1], 10) : 1e9;
  return n * 10000 + index;
}

export function canDeleteEmptyTrack(
  trackId: string,
  tracks: TrackLike[],
  clips: ClipLike[],
): { ok: true } | { ok: false; reason: DeleteTrackBlock } {
  const track = tracks.find((t) => t.id === trackId);
  if (!track) return { ok: false, reason: 'missing' };
  if (trackHasClips(trackId, clips)) return { ok: false, reason: 'has-clips' };
  if (tracks.filter((t) => t.kind === track.kind).length <= 1) {
    return { ok: false, reason: 'last-of-kind' };
  }
  return { ok: true };
}

/** Extra empty tracks only - never the last of a kind, never one that still has clips. */
export function emptyTrackIdsToDelete(tracks: TrackLike[], clips: ClipLike[]) {
  const drop: string[] = [];
  const byKind = new Map<string, Array<{ track: TrackLike; index: number }>>();
  tracks.forEach((track, index) => {
    const list = byKind.get(track.kind) || [];
    list.push({ track, index });
    byKind.set(track.kind, list);
  });
  for (const group of byKind.values()) {
    const occupied = group.filter((g) => trackHasClips(g.track.id, clips));
    const empty = group.filter((g) => !trackHasClips(g.track.id, clips));
    if (!empty.length) continue;
    if (occupied.length) {
      drop.push(...empty.map((g) => g.track.id));
      continue;
    }
    if (empty.length < 2) continue;
    const keep = empty.slice().sort((a, b) => kindKeepRank(a.track, a.index) - kindKeepRank(b.track, b.index))[0];
    drop.push(...empty.filter((g) => g.track.id !== keep.track.id).map((g) => g.track.id));
  }
  return drop;
}

export function deleteTrackBlockMessage(reason: DeleteTrackBlock, kind?: string) {
  if (reason === 'has-clips') return 'This track still has clips.';
  if (reason === 'last-of-kind') {
    const label = kind === 'audio' ? 'audio' : kind === 'text' ? 'text' : 'video';
    return `Keep at least one ${label} track.`;
  }
  return 'That track is gone.';
}
