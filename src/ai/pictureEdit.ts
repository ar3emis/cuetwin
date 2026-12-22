import { v4 as uuid } from 'uuid';
import { useProjectStore, syncSectionHolders } from '../store/projectStore';
import type { TimelineClip } from '../types';

export const pictureEditTool = {
  name: 'replace_picture_range',
  description: 'Apply a reviewed shot list as one undoable edit on a picture track. Uses exact source ranges and timeline frame lengths. Preserves narration within the range. If ripple is true, shift ALL following tracks together to close the changed duration. Requires exact IDs for every replaced clip; refuses partial overlaps, linked clips and transitions.',
  parameters: { type: 'object', properties: {
    track_id: { type: 'string' }, start_frame: { type: 'integer', minimum: 0 }, end_frame: { type: 'integer', minimum: 1 },
    clip_ids: { type: 'array', items: { type: 'string' }, minItems: 1 }, ripple: { type: 'boolean' }, dry_run: { type: 'boolean' },
    shots: { type: 'array', minItems: 1, maxItems: 100, items: { type: 'object', properties: {
      name: { type: 'string' }, asset_id: { type: 'string' }, source_in_seconds: { type: 'number', minimum: 0 }, source_out_seconds: { type: 'number', minimum: 0 }, duration_frames: { type: 'integer', minimum: 1 },
    }, required: ['name', 'asset_id', 'source_in_seconds', 'source_out_seconds', 'duration_frames'] } },
  }, required: ['track_id', 'start_frame', 'end_frame', 'clip_ids', 'shots', 'ripple'] },
};

export function planPictureEdit(s: ReturnType<typeof useProjectStore.getState>, args: any) {
  const track = s.tracks.find(t => t.id === args.track_id);
  if (!track || track.locked || track.kind !== 'video') throw new Error('Choose an unlocked picture track.');
  const start = args.start_frame, end = args.end_frame;
  if (!(end > start)) throw new Error('Invalid range.');
  const old = s.clips.filter(c => c.trackId === track.id && c.startFrame < end && c.startFrame + c.durationFrames > start);
  const ids = new Set<string>(args.clip_ids);
  // A link is only in the way when its partner stays behind: replacing every clip of a group leaves nothing orphaned.
  if (!old.length || old.length !== ids.size || old.some(c => !ids.has(c.id) || c.kind !== 'video' || (c.linkId && s.clips.some(other => other.id !== c.id && !ids.has(other.id) && other.linkId === c.linkId)) || c.startFrame < start || c.startFrame + c.durationFrames > end)) throw new Error('Range must contain exactly the named complete unlinked video clips.');
  if (s.transitions.some(t => ids.has(t.fromClipId) || ids.has(t.toClipId))) throw new Error('Remove transitions on the replaced shots first.');
  let cursor = start;
  const shots: TimelineClip[] = args.shots.map((shot: any) => {
    const asset = s.assets.find(a => a.id === shot.asset_id);
    if (!asset || asset.kind !== 'video') throw new Error('Shot source must be an existing video asset.');
    const trim = Math.round(shot.source_in_seconds * s.settings.fps);
    const sourceEnd = Math.round(shot.source_out_seconds * s.settings.fps);
    const rate = (sourceEnd - trim) / shot.duration_frames;
    if (!(Number.isFinite(rate) && rate > 0) || sourceEnd > asset.durationFrames) throw new Error('Shot exceeds its source or needs a positive playback rate.');
    const clip: TimelineClip = { id: uuid(), assetId: asset.id, kind: 'video', trackId: track.id, name: shot.name, startFrame: cursor, durationFrames: shot.duration_frames, trimBefore: trim, playbackRate: rate, src: asset.url, volume: 0, audioDetached: true, freeze: false, color: old[0].color, speedReason: 'Matched to spoken cue' };
    cursor += clip.durationFrames; return clip;
  });
  const delta = cursor - end;
  if (!args.ripple && delta !== 0) throw new Error('Without ripple, shots must fill the exact original range.');
  const remaining = s.clips.filter(c => !ids.has(c.id));
  // Do not truncate a voice/music clip or move a locked track behind the caller's back.
  if (delta && remaining.some(c => (c.startFrame < end && c.startFrame + c.durationFrames > Math.min(end, cursor)) || (c.startFrame >= end && s.tracks.find(t => t.id === c.trackId)?.locked))) throw new Error('Ripple would cut through an existing clip or move a locked track.');
  const clips = remaining.map(c => delta && c.startFrame >= end ? { ...c, startFrame: c.startFrame + delta } : c).concat(shots);
  const synced = syncSectionHolders(s.sequences.map(seq => seq.id === s.activeSequenceId ? { ...seq, clips } : seq), s.activeSequenceId, clips);
  const sequences = synced.map(seq => {
    const original = s.sequences.find(oldSeq => oldSeq.id === seq.id)!;
    const resized = original.clips.filter(c => c.kind === 'compound' && c.sequenceId === s.activeSequenceId)
      .map(c => ({ id: c.id, end: c.startFrame + c.durationFrames, delta: (seq.clips.find(next => next.id === c.id)?.durationFrames ?? c.durationFrames) - c.durationFrames }));
    if (!resized.some(c => c.delta)) return seq;
    return { ...seq, clips: seq.clips.map(c => {
      const shift = resized.filter(r => r.id !== c.id && c.startFrame >= r.end).reduce((sum, r) => sum + r.delta, 0);
      return shift ? { ...c, startFrame: c.startFrame + shift } : c;
    }) };
  });
  return { clips, sequences, removedIds: [...ids], shots, delta, startFrame: start, endFrame: cursor };
}

export function replacePictureRange(args: any) {
  const s = useProjectStore.getState();
  const plan = planPictureEdit(s, args);
  if (!args.dry_run) {
    s.commit('Match picture cuts to narration');
    useProjectStore.setState({ clips: plan.clips, sequences: plan.sequences, selectedClipId: plan.shots[0].id, selectedClipIds: [plan.shots[0].id], playhead: plan.startFrame, isPlaying: false });
  }
  return { ok: true, dryRun: args.dry_run === true, removedIds: plan.removedIds, shots: plan.shots, deltaFrames: plan.delta, startFrame: plan.startFrame, endFrame: plan.endFrame };
}
