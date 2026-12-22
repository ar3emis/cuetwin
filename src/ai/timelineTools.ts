/**
 * Selection-aware timeline tools.
 *
 * Every tool here takes the same targeting vocabulary, so "this", "these",
 * "the selected clips", "everything after two minutes" and "the clips on V2"
 * all resolve the same way. A small local model copes far better with one
 * targeting grammar repeated across tools than with a bespoke parameter set
 * per tool.
 */
import { useProjectStore, idsInLinkedGroup, maxTransitionFrames, MIN_TRANSITION_FRAMES } from '../store/projectStore';
import {
  canDeleteEmptyTrack,
  clipsOnAnyTimeline,
  deleteTrackBlockMessage,
  emptyTrackIdsToDelete,
} from '../edit/trackMaintenance';
import type { TimelineClip, Track, Transition, TransitionKind } from '../types';
import { planFitToSpan } from '../edit/syncToAudio';
import { visibleVoiceScript, voiceGenerationOf } from '../media/voiceGeneration';

const TRANSITION_KINDS: TransitionKind[] = ['fade', 'dissolve', 'morph', 'box', 'wipe', 'slide', 'zoom', 'fastzoom'];

/** Parameters shared by every tool that acts on clips. */
export const TARGET_PARAMS = {
  clip_ids: {
    type: 'array',
    items: { type: 'string' },
    description: 'Exact clips, from inspect_timeline.',
  },
  clip_id: { type: 'string', description: 'One exact clip.' },
  target: {
    type: 'string',
    enum: ['selection', 'all'],
    description:
      '"selection" = what the user has selected in the timeline (the default when they say "this"/"these"). "all" = every clip.',
  },
  track_id: { type: 'string', description: 'Every clip on this track (e.g. track-v1, track-a1).' },
  start_seconds: { type: 'number', description: 'With end_seconds: every clip overlapping this timeline range.' },
  end_seconds: { type: 'number' },
  name_query: { type: 'string', description: 'Every clip whose name contains this text.' },
} as const;

export type TargetResolution = {
  clips: TimelineClip[];
  /** How the set was chosen - echoed back so the model can say so. */
  how: string;
};

/** Timeline order, then track order (V1 above V2 above A1), as the UI draws them. */
const sortByTime = (clips: TimelineClip[]) => {
  const rank = new Map(useProjectStore.getState().tracks.map((t, i) => [t.id, i]));
  return [...clips].sort(
    (a, b) => a.startFrame - b.startFrame || (rank.get(a.trackId) ?? 99) - (rank.get(b.trackId) ?? 99),
  );
};

/**
 * Resolve which clips a tool call means.
 *
 * Precedence: explicit ids  ->  time range  ->  track  ->  "all"  ->  name  ->  the user's
 * selection  ->  `fallback`. The selection comes late on purpose: when the model
 * names a range or a track it means that, even if something else is selected.
 */
export function resolveTargetClips(
  args: Record<string, unknown>,
  fallback: 'selection' | 'all' | 'none' = 'selection',
): TargetResolution {
  const store = useProjectStore.getState();
  const fps = store.settings.fps;
  const clips = store.clips;

  const ids = new Set<string>();
  if (Array.isArray(args.clip_ids)) for (const id of args.clip_ids) ids.add(String(id));
  if (typeof args.clip_id === 'string' && args.clip_id) ids.add(args.clip_id);
  if (ids.size) {
    const found = clips.filter((c) => ids.has(c.id));
    return { clips: sortByTime(found), how: `${found.length} clip(s) by id` };
  }

  const start = Number(args.start_seconds);
  const end = Number(args.end_seconds);
  if (Number.isFinite(start) && Number.isFinite(end) && end > start) {
    const s = Math.round(start * fps);
    const e = Math.round(end * fps);
    const trackFilter = typeof args.track_id === 'string' ? args.track_id : null;
    const found = clips.filter(
      (c) =>
        (!trackFilter || c.trackId === trackFilter) &&
        c.startFrame < e &&
        c.startFrame + c.durationFrames > s,
    );
    return { clips: sortByTime(found), how: `${found.length} clip(s) between ${fmt(start)} and ${fmt(end)}` };
  }

  if (typeof args.track_id === 'string' && args.track_id) {
    const found = clips.filter((c) => c.trackId === args.track_id);
    return { clips: sortByTime(found), how: `${found.length} clip(s) on ${trackName(args.track_id)}` };
  }

  if (args.target === 'all') {
    return { clips: sortByTime(clips), how: `all ${clips.length} clip(s)` };
  }

  if (typeof args.name_query === 'string' && args.name_query.trim()) {
    const q = args.name_query.toLowerCase();
    const found = clips.filter((c) => c.name.toLowerCase().includes(q));
    return { clips: sortByTime(found), how: `${found.length} clip(s) named like "${args.name_query}"` };
  }

  const selected = selectedClips();
  if (selected.length || args.target === 'selection' || fallback === 'selection') {
    return { clips: sortByTime(selected), how: `the selection (${selected.length} clip(s))` };
  }
  if (fallback === 'all') {
    return { clips: sortByTime(clips), how: `all ${clips.length} clip(s) (nothing was selected)` };
  }
  return { clips: [], how: 'nothing (no target given and nothing selected)' };
}

export function selectedClips(): TimelineClip[] {
  const store = useProjectStore.getState();
  const ids = store.selectedClipIds.length
    ? store.selectedClipIds
    : store.selectedClipId
      ? [store.selectedClipId]
      : [];
  const set = new Set(ids);
  return store.clips.filter((c) => set.has(c.id));
}

function trackName(trackId: string): string {
  return useProjectStore.getState().tracks.find((t) => t.id === trackId)?.name || trackId;
}

function fmt(seconds: number): string {
  const s = Math.max(0, seconds);
  const m = Math.floor(s / 60);
  const sec = s - m * 60;
  return `${m}:${sec.toFixed(1).padStart(4, '0')}`;
}

const r1 = (n: number) => Number(n.toFixed(1));
const r2 = (n: number) => Number(n.toFixed(2));

// ---------------------------------------------------------------------------
// Describing the timeline
// ---------------------------------------------------------------------------

export function clipRow(clip: TimelineClip, fps: number, selected: Set<string>) {
  const rate = clip.playbackRate || 1;
  const srcIn = clip.trimBefore / fps;
  const mapped = voiceGenerationOf(clip, useProjectStore.getState().assets);
  const script = visibleVoiceScript(clip, useProjectStore.getState().assets, fps)?.trim();
  return {
    id: clip.id,
    name: clip.name,
    kind: clip.kind,
    track: trackName(clip.trackId),
    track_id: clip.trackId,
    start: r2(clip.startFrame / fps),
    end: r2((clip.startFrame + clip.durationFrames) / fps),
    duration: r2(clip.durationFrames / fps),
    ...(clip.kind === 'text' ? { text: clip.text } : { src_in: r2(srcIn), src_out: r2(srcIn + (clip.durationFrames * rate) / fps) }),
    ...(rate !== 1 ? { speed: rate } : {}),
    ...(clip.volume !== 1 ? { volume: r2(clip.volume) } : {}),
    ...(clip.freeze ? { freeze: true } : {}),
    ...(clip.audioDetached ? { audio_detached: true } : {}),
    ...(selected.has(clip.id) ? { selected: true } : {}),
    ...(script
      ? {
          generated_voice: true,
          voice_script: script,
          voice_id: mapped?.voiceId,
          voice_name: mapped?.voiceName,
        }
      : {}),
  };
}

function transitionRow(t: Transition, clips: TimelineClip[], fps: number) {
  const from = clips.find((c) => c.id === t.fromClipId);
  return {
    id: t.id,
    kind: t.kind,
    at: from ? r2((from.startFrame + from.durationFrames) / fps) : null,
    duration: r2(t.durationFrames / fps),
    from_clip_id: t.fromClipId,
    to_clip_id: t.toClipId,
  };
}

function formatSelectionLines(clips: TimelineClip[], fps: number): string {
  const assets = useProjectStore.getState().assets;
  return clips
    .slice(0, 8)
    .map((c) => {
      const start = c.startFrame / fps;
      const end = (c.startFrame + c.durationFrames) / fps;
      const script = visibleVoiceScript(c, assets, fps)?.trim();
      const scriptNote = script
        ? ` voice_script=${JSON.stringify(script.length > 140 ? `${script.slice(0, 137)}...` : script)}`
        : '';
      return `- ${c.kind} "${c.name}" id=${c.id} on ${trackName(c.trackId)} ${fmt(start)}-${fmt(end)}${scriptNote}`;
    })
    .join('\n');
}

/** A one-paragraph picture of the selection for the system prompt. */
export function describeSelection(): string {
  const store = useProjectStore.getState();
  const fps = store.settings.fps;
  const sel = sortByTime(selectedClips());
  if (!sel.length) {
    return 'Selection: none. If they said "this" or "the selected clip", inspect_timeline with selected_only. Do not ask them which clip is selected.';
  }
  const extra = sel.length > 8 ? `\n+${sel.length - 8} more` : '';
  return [
    'SELECTED NOW - this is the target. Do not ask the user to confirm which clip.',
    formatSelectionLines(sel, fps) + extra,
    'Clip tools default to this selection when called with no target. If the selected clip is already kind:audio, it is already a voiceover - do not detach_audio, and do not ask about detaching.',
    'If they asked to edit or sync this selection, do it on these clips. Do not add_media_to_timeline.',
  ].join('\n');
}

/** Appended to the user turn so CLI models cannot miss the live selection. */
export function annotateUserTextWithSelection(userText: string): string {
  const body = userText.trim();
  const store = useProjectStore.getState();
  const fps = store.settings.fps;
  const sel = sortByTime(selectedClips());
  if (!sel.length) return `${body}\n\n[Timeline selection: none.]`;
  return [
    body,
    '',
    '[Timeline selection - this is the clip they mean. Do not ask which clip. Call tools with no target so they use this selection. Do not add another copy of these files.]',
    formatSelectionLines(sel, fps),
  ].join('\n');
}

const INSPECT_ROW_CAP = 120;

export function inspectTimelineTool(args: Record<string, unknown>): string {
  const store = useProjectStore.getState();
  const fps = store.settings.fps;
  const selected = new Set(selectedClips().map((c) => c.id));

  let clips: TimelineClip[];
  if (args.selected_only === true) clips = selectedClips();
  else if (
    Number.isFinite(Number(args.start_seconds)) ||
    Number.isFinite(Number(args.end_seconds)) ||
    typeof args.track_id === 'string'
  ) {
    const start = Number.isFinite(Number(args.start_seconds)) ? Number(args.start_seconds) : 0;
    const end = Number.isFinite(Number(args.end_seconds))
      ? Number(args.end_seconds)
      : store.totalDuration() / fps + 1;
    clips = resolveTargetClips({ start_seconds: start, end_seconds: end, track_id: args.track_id }).clips;
  } else clips = store.clips;

  clips = sortByTime(clips);
  const truncated = clips.length > INSPECT_ROW_CAP;
  const rows = clips.slice(0, INSPECT_ROW_CAP).map((c) => clipRow(c, fps, selected));
  const clipIds = new Set(clips.map((c) => c.id));
  const transitions = store.transitions
    .filter((t) => clipIds.has(t.fromClipId) || clipIds.has(t.toClipId))
    .map((t) => transitionRow(t, store.clips, fps));

  const occupancy = clipsOnAnyTimeline(store.clips, store.sequences, store.activeSequenceId);
  return JSON.stringify({
    ok: true,
    fps,
    duration_seconds: r1(store.totalDuration() / fps),
    playhead_seconds: r2(store.playhead / fps),
    tracks: store.tracks.map((t) => {
      const clipCount = store.clips.filter((c) => c.trackId === t.id).length;
      const canDelete = canDeleteEmptyTrack(t.id, store.tracks, occupancy).ok;
      return {
        id: t.id,
        name: t.name,
        kind: t.kind,
        clips: clipCount,
        ...(clipCount === 0 ? { empty: true } : {}),
        ...(canDelete ? { can_delete: true } : {}),
        ...(t.locked ? { locked: true } : {}),
        ...(t.muted ? { muted: true } : {}),
        ...(t.hidden ? { hidden: true } : {}),
      };
    }),
    selected_count: selected.size,
    clip_count: clips.length,
    clips: rows,
    ...(truncated
      ? {
          truncated: true,
          hint: `Only the first ${INSPECT_ROW_CAP} of ${clips.length} clips are listed - narrow with start_seconds/end_seconds or track_id.`,
        }
      : {}),
    transitions,
  });
}

// ---------------------------------------------------------------------------
// Selection
// ---------------------------------------------------------------------------

export function selectClipsTool(args: Record<string, unknown>): string {
  const store = useProjectStore.getState();
  const mode = args.mode === 'add' ? 'add' : args.mode === 'clear' ? 'clear' : 'replace';

  if (mode === 'clear') {
    store.setSelectedClips([]);
    return JSON.stringify({ ok: true, selected: 0 });
  }

  const { clips, how } = resolveTargetClips(args, 'none');
  if (!clips.length) {
    return JSON.stringify({ ok: false, error: `Nothing matched (${how}). Call inspect_timeline to see what is there.` });
  }
  const ids = clips.map((c) => c.id);
  const next = mode === 'add' ? Array.from(new Set([...store.selectedClipIds, ...ids])) : ids;
  store.setSelectedClips(next, ids[ids.length - 1]);
  return JSON.stringify({
    ok: true,
    selected: next.length,
    how,
    names: clips.slice(0, 12).map((c) => c.name),
  });
}

// ---------------------------------------------------------------------------
// Clip edits
// ---------------------------------------------------------------------------

export function deleteClipsTool(args: Record<string, unknown>): string {
  const store = useProjectStore.getState();
  const { clips, how } = resolveTargetClips(args, 'selection');
  if (!clips.length) {
    return JSON.stringify({ ok: false, error: `Nothing to delete - ${how}. Ask which clips, or pass a range/track.` });
  }
  const fps = store.settings.fps;
  store.setSelectedClips(clips.map((c) => c.id));
  store.deleteSelected();
  const after = useProjectStore.getState();
  return JSON.stringify({
    ok: true,
    removed: clips.length,
    how,
    names: clips.slice(0, 12).map((c) => c.name),
    clip_count: after.clips.length,
    duration_seconds: r1(after.totalDuration() / fps),
  });
}

export function deleteEmptyTracksTool(args: Record<string, unknown>): string {
  const store = useProjectStore.getState();
  const trackId = typeof args.track_id === 'string' ? args.track_id.trim() : '';
  if (trackId) {
    const kind = store.tracks.find((t) => t.id === trackId)?.kind;
    const res = store.removeEmptyTrack(trackId);
    if (!res.ok) {
      return JSON.stringify({
        ok: false,
        error: res.error || deleteTrackBlockMessage(res.reason, kind),
      });
    }
    return JSON.stringify({ ok: true, removed: 1, track_id: trackId });
  }
  const occupancy = clipsOnAnyTimeline(store.clips, store.sequences, store.activeSequenceId);
  const planned = emptyTrackIdsToDelete(store.tracks, occupancy);
  const res = store.removeEmptyTracks();
  if (!res.removed) {
    return JSON.stringify({
      ok: false,
      removed: 0,
      error: 'No empty track to delete - every track still has clips, or is the last of its kind.',
      tracks: store.tracks.map((t) => `${t.name} (${t.kind}, ${store.clips.filter((c) => c.trackId === t.id).length} clips)`),
    });
  }
  return JSON.stringify({
    ok: true,
    removed: res.removed,
    track_ids: planned,
  });
}

export function detachAudioTool(args: Record<string, unknown>): string {
  const store = useProjectStore.getState();
  const fps = store.settings.fps;
  const { clips, how } = resolveTargetClips(args, 'all');
  const candidates = clips.filter((c) => c.kind === 'video');
  if (!candidates.length) {
    return JSON.stringify({ ok: false, error: `No video clips in ${how} - only video clips carry audio to detach.` });
  }
  const assets = new Map(store.assets.map((a) => [a.id, a]));
  const skipped = candidates
    .filter((c) => c.audioDetached || assets.get(c.assetId || '')?.hasAudio === false)
    .map((c) => ({ name: c.name, reason: c.audioDetached ? 'already detached' : 'source has no audio' }));

  const created = store.detachAudio(candidates.map((c) => c.id));
  const after = useProjectStore.getState();
  return JSON.stringify({
    ok: created.length > 0,
    how,
    detached: created.map((c) => ({
      audio_clip_id: c.id,
      name: c.name,
      track: trackName(c.trackId),
      start: r2(c.startFrame / fps),
      end: r2((c.startFrame + c.durationFrames) / fps),
    })),
    skipped,
    tracks: after.tracks.filter((t) => t.kind === 'audio').map((t) => t.name),
    ...(created.length ? {} : { error: 'Nothing was detached.' }),
  });
}

export function setClipVolumeTool(args: Record<string, unknown>): string {
  const store = useProjectStore.getState();
  const { clips, how } = resolveTargetClips(args, 'selection');
  if (!clips.length) return JSON.stringify({ ok: false, error: `No clips targeted - ${how}.` });

  const duckArg = args.duck === undefined ? null : Number(args.duck);
  if (duckArg !== null && (!Number.isFinite(duckArg) || duckArg < 0 || duckArg > 0.95)) {
    return JSON.stringify({ ok: false, error: 'duck must be 0 (off) to 0.95: how far the other audio is pulled down while these clips play.' });
  }
  if (duckArg !== null && args.volume === undefined && args.mute === undefined) {
    store.updateClips(clips.map((c) => c.id), { duck: duckArg || undefined });
    return JSON.stringify({ ok: true, how, duck: duckArg, clips: clips.length });
  }
  let volume: number;
  if (args.mute === true) volume = 0;
  else if (args.mute === false) volume = 1;
  else {
    const v = Number(args.volume);
    if (!Number.isFinite(v)) return JSON.stringify({ ok: false, error: 'Pass volume (0-2, 1 = original) or mute:true/false.' });
    volume = v > 2 && v <= 200 ? v / 100 : v; // tolerate "80" meaning 80 %
  }
  store.setClipsVolume(clips.map((c) => c.id), volume);
  if (duckArg !== null) store.updateClips(clips.map((c) => c.id), { duck: duckArg || undefined });
  return JSON.stringify({ ok: true, how, volume: r2(Math.max(0, Math.min(2, volume))), ...(duckArg !== null ? { duck: duckArg } : {}), clips: clips.length });
}

export function splitClipTool(args: Record<string, unknown>): string {
  const store = useProjectStore.getState();
  const fps = store.settings.fps;
  const wantedId = typeof args.clip_id === 'string' && args.clip_id.trim() ? args.clip_id.trim() : null;
  const wanted = wantedId ? store.clips.find((c) => c.id === wantedId) : undefined;
  if (wantedId && !wanted) {
    return JSON.stringify({ ok: false, error: `No clip with id ${wantedId} on the open timeline. Call inspect_timeline for ids.` });
  }
  if (Number.isFinite(Number(args.seconds)) && Number(args.seconds) >= 0) {
    store.setPlayhead(Math.round(Number(args.seconds) * fps));
  }

  const live = useProjectStore.getState();
  const at = live.playhead;
  // A named clip must actually contain the point. Falling back to whatever
  // else sits there would cut the wrong clip and report success.
  if (wanted && !(at > wanted.startFrame && at < wanted.startFrame + wanted.durationFrames)) {
    return JSON.stringify({
      ok: false,
      error: `clip ${wanted.id} does not span ${fmt(at / fps)} - it runs ${fmt(wanted.startFrame / fps)} to ${fmt((wanted.startFrame + wanted.durationFrames) / fps)}. Nothing was split.`,
      clip_span: [r2(wanted.startFrame / fps), r2((wanted.startFrame + wanted.durationFrames) / fps)],
    });
  }
  // Topmost first: V1 before V2 before the audio tracks. "Split the video at
  // 15s" with a music bed running underneath means the picture, not the bed.
  const rank = new Map(live.tracks.map((t, i) => [t.id, i]));
  const under = live.clips
    .filter((c) => at > c.startFrame && at < c.startFrame + c.durationFrames)
    .sort((a, b) => (rank.get(a.trackId) ?? 99) - (rank.get(b.trackId) ?? 99) || a.startFrame - b.startFrame);
  if (!under.length) {
    return JSON.stringify({
      ok: false,
      error: `No clip spans ${fmt(at / fps)} - the split point must fall inside a clip, not on a cut or in a gap.`,
    });
  }
  // The store blades the selected clip (or the topmost clip under the playhead).
  // Overlapping audio is not cut unless that clip is selected too.
  const chosen = wanted || under.find((c) => c.id === live.selectedClipId) || under[0];
  live.setSelectedClip(chosen.id);
  const beforeIds = new Set(live.clips.map((c) => c.id));
  useProjectStore.getState().splitClipAtPlayhead();
  const after = useProjectStore.getState();
  const created = after.clips.filter((c) => !beforeIds.has(c.id));
  return JSON.stringify({
    ok: created.length > 0,
    at_seconds: r2(at / fps),
    split: created.map((c) => c.name.replace(/ \([AB]\)$/, '')),
    new_clip_ids: created.map((c) => c.id),
    ...(under.length > created.length
      ? { also_under_point: under.filter((c) => c.id !== chosen.id).map((c) => c.name) }
      : {}),
  });
}

// ---------------------------------------------------------------------------
// Transitions
// ---------------------------------------------------------------------------

type Cut = { from: TimelineClip; to: TimelineClip; track: Track };

/** Every place two visual clips touch on the same track, in timeline order. */
function cutsOnTimeline(filter?: (c: TimelineClip) => boolean): Cut[] {
  const store = useProjectStore.getState();
  const cuts: Cut[] = [];
  for (const track of store.tracks) {
    if (track.kind !== 'video') continue;
    const onTrack = store.clips
      .filter((c) => c.trackId === track.id && c.kind !== 'audio' && c.kind !== 'text')
      .sort((a, b) => a.startFrame - b.startFrame);
    for (let i = 0; i + 1 < onTrack.length; i++) {
      const from = onTrack[i];
      const to = onTrack[i + 1];
      if (Math.abs(from.startFrame + from.durationFrames - to.startFrame) > 1) continue;
      if (filter && !(filter(from) || filter(to))) continue;
      cuts.push({ from, to, track });
    }
  }
  return cuts.sort((a, b) => a.from.startFrame + a.from.durationFrames - (b.from.startFrame + b.from.durationFrames));
}

/**
 * Which cuts a transition tool means. Explicit pair  ->  nearest cut to a time  -> 
 * cuts between the targeted clips (selection by default)  ->  every cut.
 */
function resolveCuts(args: Record<string, unknown>): { cuts: Cut[]; how: string } {
  const store = useProjectStore.getState();
  const fps = store.settings.fps;

  if (typeof args.from_clip_id === 'string' && typeof args.to_clip_id === 'string') {
    const cut = cutsOnTimeline().find((c) => c.from.id === args.from_clip_id && c.to.id === args.to_clip_id);
    return cut
      ? { cuts: [cut], how: 'the cut between the two clips given' }
      : { cuts: [], how: 'those two clips do not touch on the same track' };
  }

  if (Number.isFinite(Number(args.at_seconds))) {
    const at = Number(args.at_seconds) * fps;
    const all = cutsOnTimeline();
    if (!all.length) return { cuts: [], how: 'there are no cuts on the timeline' };
    const nearest = all.reduce((best, c) =>
      Math.abs(c.from.startFrame + c.from.durationFrames - at) <
      Math.abs(best.from.startFrame + best.from.durationFrames - at)
        ? c
        : best,
    );
    const where = (nearest.from.startFrame + nearest.from.durationFrames) / fps;
    return { cuts: [nearest], how: `the cut nearest ${fmt(Number(args.at_seconds))} (at ${fmt(where)})` };
  }

  if (args.target === 'all') {
    const all = cutsOnTimeline();
    return { cuts: all, how: `every cut (${all.length})` };
  }

  const targeted = resolveTargetClips(args, 'none');
  if (targeted.clips.length) {
    const ids = new Set(targeted.clips.map((c) => c.id));
    // Both sides must be in the set: "add dissolves to these three clips" means
    // the two joins between them, not the joins to their neighbours outside.
    const between = cutsOnTimeline().filter((c) => ids.has(c.from.id) && ids.has(c.to.id));
    if (between.length || targeted.clips.length > 1) {
      return { cuts: between, how: `the ${between.length} cut(s) inside ${targeted.how}` };
    }
    // A single targeted clip: its cuts on either side.
    const either = cutsOnTimeline().filter((c) => ids.has(c.from.id) || ids.has(c.to.id));
    return { cuts: either, how: `the ${either.length} cut(s) touching "${targeted.clips[0].name}"` };
  }

  const all = cutsOnTimeline();
  return { cuts: all, how: `every cut (${all.length}) - nothing was selected` };
}

export function addTransitionTool(args: Record<string, unknown>): string {
  const store = useProjectStore.getState();
  const fps = store.settings.fps;

  const kindRaw = String(args.kind || 'dissolve').toLowerCase().replace(/[\s_-]+/g, '');
  const kind = (TRANSITION_KINDS.find((k) => k === kindRaw) ||
    (kindRaw.includes('fast') || kindRaw.includes('zip') || kindRaw.includes('whip') ? 'fastzoom' : null) ||
    (kindRaw.includes('cross') || kindRaw.includes('mix') ? 'dissolve' : null) ||
    (kindRaw.includes('black') ? 'fade' : null)) as TransitionKind | null;
  if (!kind) {
    return JSON.stringify({ ok: false, error: `Unknown transition "${args.kind}". Kinds: ${TRANSITION_KINDS.join(', ')}.` });
  }

  const { cuts, how } = resolveCuts(args);
  if (!cuts.length) {
    return JSON.stringify({
      ok: false,
      error: `No cut to put a transition on - ${how}. Transitions sit where two video clips touch on the same track.`,
    });
  }

  const wantedSec = Number(args.duration_seconds);
  const wantedFrames = Number.isFinite(wantedSec) && wantedSec > 0 ? Math.round(wantedSec * fps) : null;

  const added: Array<Record<string, unknown>> = [];
  const skipped: Array<Record<string, unknown>> = [];
  for (const cut of cuts) {
    const cap = maxTransitionFrames(cut.from, cut.to, store.assets, store.sequences);
    const at = r2((cut.from.startFrame + cut.from.durationFrames) / fps);
    if (cap < MIN_TRANSITION_FRAMES) {
      skipped.push({
        at,
        between: [cut.from.name, cut.to.name],
        reason:
          'no spare source on one side - a transition needs unused footage beyond the cut on both clips (trim them in a little first)',
      });
      continue;
    }
    store.addTransition(cut.from.id, cut.to.id, kind);
    const live = useProjectStore.getState();
    const t = live.transitions.find((x) => x.fromClipId === cut.from.id && x.toClipId === cut.to.id);
    if (!t) {
      skipped.push({ at, between: [cut.from.name, cut.to.name], reason: 'could not be placed' });
      continue;
    }
    if (wantedFrames) live.setTransitionDuration(t.id, wantedFrames);
    const final = useProjectStore.getState().transitions.find((x) => x.id === t.id) || t;
    added.push({
      id: final.id,
      at,
      between: [cut.from.name, cut.to.name],
      duration: r2(final.durationFrames / fps),
      ...(wantedFrames && final.durationFrames < wantedFrames
        ? { note: `clamped from ${r2(wantedFrames / fps)}s - the clips only have ${r2(cap / fps)}s of handles` }
        : {}),
    });
  }

  return JSON.stringify({ ok: added.length > 0, kind, how, added, skipped, total_transitions: useProjectStore.getState().transitions.length });
}

export function removeTransitionsTool(args: Record<string, unknown>): string {
  const store = useProjectStore.getState();
  const fps = store.settings.fps;
  let targets: Transition[];
  let how: string;

  if (typeof args.transition_id === 'string') {
    targets = store.transitions.filter((t) => t.id === args.transition_id);
    how = 'by id';
  } else {
    const cuts = resolveCuts(args);
    const pairs = new Set(cuts.cuts.map((c) => `${c.from.id}>${c.to.id}`));
    targets = store.transitions.filter((t) => pairs.has(`${t.fromClipId}>${t.toClipId}`));
    how = cuts.how;
  }
  if (!targets.length) return JSON.stringify({ ok: false, error: `No transitions on ${how}.` });

  for (const t of targets) useProjectStore.getState().removeTransition(t.id);
  return JSON.stringify({
    ok: true,
    removed: targets.map((t) => transitionRow(t, store.clips, fps)),
    remaining: useProjectStore.getState().transitions.length,
  });
}

// ---------------------------------------------------------------------------
// Sync picture to audio
// ---------------------------------------------------------------------------

function isPicture(clip: TimelineClip): boolean {
  return clip.kind === 'video' || clip.kind === 'image';
}

function spanOf(clips: TimelineClip[]): { start: number; end: number; duration: number } {
  const start = Math.min(...clips.map((c) => c.startFrame));
  const end = Math.max(...clips.map((c) => c.startFrame + c.durationFrames));
  return { start, end, duration: Math.max(0, end - start) };
}

function resolveAudioForSync(
  args: Record<string, unknown>,
  picture: TimelineClip[],
): { clips: TimelineClip[]; how: string } {
  const store = useProjectStore.getState();
  const audio = store.clips.filter((c) => c.kind === 'audio');

  if (typeof args.audio_clip_id === 'string' && args.audio_clip_id) {
    const found = audio.find((c) => c.id === args.audio_clip_id);
    if (found) return { clips: [found], how: `audio "${found.name}"` };
  }

  const selectedAudio = selectedClips().filter((c) => c.kind === 'audio');
  if (selectedAudio.length) {
    return { clips: sortByTime(selectedAudio), how: `the selected audio (${selectedAudio.length})` };
  }

  if (typeof args.audio_track_id === 'string' && args.audio_track_id) {
    const onTrack = audio.filter((c) => c.trackId === args.audio_track_id);
    if (onTrack.length) return { clips: sortByTime(onTrack), how: `audio on ${trackName(args.audio_track_id)}` };
  }

  if (picture.length) {
    const { start, end } = spanOf(picture);
    const overlap = audio.filter((c) => c.startFrame < end && c.startFrame + c.durationFrames > start);
    if (overlap.length) {
      return { clips: sortByTime(overlap), how: 'audio overlapping the selected video' };
    }
  }

  if (!audio.length) return { clips: [], how: 'no audio on the timeline' };
  const longest = [...audio].sort((a, b) => b.durationFrames - a.durationFrames || a.startFrame - b.startFrame)[0];
  return { clips: [longest], how: `the longest audio ("${longest.name}")` };
}

function resolvePictureForSync(args: Record<string, unknown>): { clips: TimelineClip[]; how: string } {
  const store = useProjectStore.getState();
  const targeted = resolveTargetClips(args, 'selection');
  const picture = targeted.clips.filter(isPicture);
  if (picture.length) return { clips: sortByTime(picture), how: targeted.how };

  const audioFromTarget = targeted.clips.filter((c) => c.kind === 'audio');
  if (audioFromTarget.length) {
    const { start, end } = spanOf(audioFromTarget);
    const overlap = store.clips.filter(
      (c) => isPicture(c) && c.startFrame < end && c.startFrame + c.durationFrames > start,
    );
    if (overlap.length) {
      return { clips: sortByTime(overlap), how: 'video overlapping the selected audio' };
    }
  }

  const selectedPic = selectedClips().filter(isPicture);
  if (selectedPic.length) {
    return { clips: sortByTime(selectedPic), how: `the selection (${selectedPic.length} clip(s))` };
  }

  return { clips: [], how: 'no video/image clips in the selection' };
}

function plansForFit(
  followers: TimelineClip[],
  leaders: TimelineClip[],
): { ok: boolean; error?: string; updates: ReturnType<typeof planFitToSpan>['updates']; exact: boolean } {
  if (!followers.length) return { ok: false, error: 'Nothing to retime.', updates: [], exact: false };
  if (!leaders.length) return { ok: false, error: 'Nothing to fit to.', updates: [], exact: false };

  const follow = sortByTime(followers);
  const lead = sortByTime(leaders);
  const pair = follow.length === lead.length && follow.length > 1;
  const groups = pair
    ? follow.map((clip, i) => ({ followers: [clip], span: spanOf([lead[i]]) }))
    : [{ followers: follow, span: spanOf(lead) }];

  const updates: ReturnType<typeof planFitToSpan>['updates'] = [];
  let exact = true;
  for (const group of groups) {
    const plan = planFitToSpan(group.followers, group.span.start, group.span.duration);
    if (!plan.ok) return { ok: false, error: plan.error || 'Could not retime those clips.', updates: [], exact: false };
    updates.push(...plan.updates);
    exact = exact && plan.exact;
  }
  return { ok: true, updates, exact };
}

function finishSync(opts: {
  updates: ReturnType<typeof planFitToSpan>['updates'];
  exact: boolean;
  pictureHow: string;
  audioHow: string;
  playhead: number;
  reason: string;
  noteExact: string;
  noteClose: string;
}): string {
  const store = useProjectStore.getState();
  const fps = store.settings.fps;
  store.applyRetimePlan(opts.updates, opts.reason);
  store.setPlayhead(opts.playhead);
  const after = useProjectStore.getState();
  const changed = opts.updates.map((u) => {
    const clip = after.clips.find((c) => c.id === u.id);
    return {
      name: clip?.name || u.id,
      kind: clip?.kind,
      start: r2(u.startFrame / fps),
      duration: r2(u.durationFrames / fps),
      speed: r2(u.playbackRate),
    };
  });
  return JSON.stringify({
    ok: true,
    added: false,
    exact: opts.exact,
    picture: opts.pictureHow,
    audio: opts.audioHow,
    clips: changed,
    note: opts.exact ? opts.noteExact : opts.noteClose,
  });
}

/**
 * Retime selected picture clips so they start with the audio and fill its
 * duration exactly. Linked soundtracks ride along; the target audio does not.
 * Never adds clips.
 */
export function syncClipsToAudioTool(args: Record<string, unknown>): string {
  const store = useProjectStore.getState();
  const picture = resolvePictureForSync(args);
  if (!picture.clips.length) {
    return JSON.stringify({
      ok: false,
      error: 'Select the video clips you want synced, or name them. Nothing to retime.',
    });
  }

  const audio = resolveAudioForSync(args, picture.clips);
  if (!audio.clips.length) {
    return JSON.stringify({ ok: false, error: `No audio to sync to (${audio.how}).` });
  }

  const planned = plansForFit(picture.clips, audio.clips);
  if (!planned.ok) {
    return JSON.stringify({ ok: false, error: planned.error || 'Could not retime those clips.' });
  }

  const audioIds = new Set(audio.clips.map((c) => c.id));
  const updates = [...planned.updates];
  const layoutById = new Map(planned.updates.map((u) => [u.id, u]));
  if (store.relink) {
    for (const clip of picture.clips) {
      const layout = layoutById.get(clip.id);
      if (!layout) continue;
      for (const id of idsInLinkedGroup(clip, store.clips, true)) {
        if (id === clip.id || audioIds.has(id)) continue;
        if (updates.some((u) => u.id === id)) continue;
        const companion = store.clips.find((c) => c.id === id);
        if (!companion || companion.kind === 'text') continue;
        updates.push({
          id,
          startFrame: layout.startFrame,
          durationFrames: layout.durationFrames,
          playbackRate: layout.playbackRate,
        });
      }
    }
  }

  const span = spanOf(audio.clips);
  return finishSync({
    updates,
    exact: planned.exact,
    pictureHow: picture.how,
    audioHow: audio.how,
    playhead: span.start,
    reason: 'Synced picture to audio',
    noteExact: 'Edited the selected video in place so it starts with the audio and fills it. No clips were added.',
    noteClose:
      'Closest fit within supported speed. Edited in place - no clips were added. Some leftover remains because a clip would have to play outside a sane rate range.',
  });
}

/**
 * Retime selected audio so it starts with the selected video and fills those
 * frames. Use when they say "sync the audio to the video", "match the picture",
 * or "edit these clips with this audio". Never adds or duplicates clips.
 */
export function syncAudioToVideoTool(args: Record<string, unknown>): string {
  const picture = resolvePictureForSync(args);
  if (!picture.clips.length) {
    return JSON.stringify({
      ok: false,
      error: 'Select the video you want the audio locked to. Nothing to fit to.',
    });
  }

  const audio = resolveAudioForSync(args, picture.clips);
  if (!audio.clips.length) {
    return JSON.stringify({ ok: false, error: `No audio to retime (${audio.how}).` });
  }

  const planned = plansForFit(audio.clips, picture.clips);
  if (!planned.ok) {
    return JSON.stringify({ ok: false, error: planned.error || 'Could not retime that audio.' });
  }

  const span = spanOf(picture.clips);
  return finishSync({
    updates: planned.updates,
    exact: planned.exact,
    pictureHow: picture.how,
    audioHow: audio.how,
    playhead: span.start,
    reason: 'Synced audio to video',
    noteExact: 'Edited the selected audio in place so it starts with the video and covers those frames. No clips were added.',
    noteClose:
      'Closest fit within supported speed. Edited the selected audio in place - no clips were added.',
  });
}
