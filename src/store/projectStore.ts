import { create } from 'zustand';
import { v4 as uuid } from 'uuid';
import type {
  AIMessage,
  AspectPreset,
  ClipKind,
  ClipMask,
  ExportJob,
  KeyEase,
  MediaAsset,
  MediaFolder,
  MediaKind,
  ProjectSettings,
  ResolutionPreset,
  PlanTier,
  Sequence,
  TimelineClip,
  TemplateClip,
  Track,
  TrackDivider,
  Transition,
  TransitionKind,
} from '../types';
import { isLiveInflightCapture, discardInflightCapture } from '../media/inflightRecordings';
import { scheduleAutoDetectScript, scheduleAutoDetectScripts } from '../media/autoDetectVoiceScript';
import { lastContentFrame, playheadPaintFrame } from '../media/clipFrameRange';
import { getTrimSilenceSettings } from '../media/trimSilenceSettings';
import { noDeadAirMessage } from '../edit/trimSilenceMessage';
import { getAudioMixSettings } from '../media/audioMixSettings';
import { openProjectPath } from '../media/voiceLibrary';
import { invalidatePreview } from '../media/timelinePreview';
import { sectionUnderPlayhead, recordingAppendFrame } from '../edit/recordingPlacement';
import { planPlaybackFromSelection } from '../edit/clipSelection';
import { companionExpandedStart, expandClipFull, expandFullBlock, expandSourceFrames, fullTimelineFrames } from '../edit/expandFull';
import { rescaleAssets, rescaleClips, rescaleDividers, rescaleSequences, rescaleTransitions } from '../edit/timelineFps';
import { adaptClipboardForPaste, clipboardMetaFor, type ClipboardMeta } from '../edit/clipboardTransfer';
import {
  applyZoomRegion,
  defaultZoomRegion,
  removeZoomRegion as removeZoomRegionKeys,
  stripZoomKeys,
  type ZoomRegion,
} from '../edit/zoomRegions';

/** Coalesces zoom-panel slider drags into one undo step. */
let lastZoomEdit: { key: string; at: number } = { key: '', at: 0 };
import {
  canDeleteEmptyTrack,
  clipsOnAnyTimeline,
  deleteTrackBlockMessage,
  emptyTrackIdsToDelete,
  type DeleteTrackBlock,
} from '../edit/trackMaintenance';
import {
  clipHasAnimation,
  clipLocalFrame,
  composeFlattenedTransform,
  sampleTransformAt,
  shiftKeyframes,
  retimeKeyframes,
  headTrimKeyShift,
  moveKeyframe,
  removeKeyframeAt,
  toggleKeyframeProp,
  upsertKeyframe,
  keyEaseAt,
  keyHasChannel,
  setKeyEase,
  TRANSFORM_PROPS,
  type KeyChannel,
  type TransformProp,
} from '../edit/transformKeyframes';
import { GAIN_MAX, sampleGain } from '../edit/clipGain';

/** Values the Transform panel can write; each is clamped to its range. */
export type TransformPatch = Partial<Record<TransformProp, number>>;

const TRANSFORM_RANGES: Record<TransformProp, [number, number]> = {
  scale: [0.05, 10], posX: [-10, 10], posY: [-10, 10], rotation: [-3600, 3600], opacity: [0, 1],
  cropL: [0, 0.45], cropR: [0, 0.45], cropT: [0, 0.45], cropB: [0, 0.45],
};

function clampTransformPatch(patch: TransformPatch): TransformPatch {
  const out: TransformPatch = {};
  for (const p of TRANSFORM_PROPS) {
    const v = patch[p];
    if (typeof v !== 'number' || !Number.isFinite(v)) continue;
    const [lo, hi] = TRANSFORM_RANGES[p];
    out[p] = Math.min(hi, Math.max(lo, v));
  }
  return out;
}
import {
  copyEffectsFrom,
  effectSpec,
  pasteEffectsOnto,
  takesEffects,
  withEffect,
  type CopiedEffects,
} from '../effects/catalog';
import { textClipFromLook, textLookSpec } from '../effects/textLooks';
import { sanitizeMask } from '../effects/mask';

export type { TrackDivider };

/**
 * The timeline every project starts with. Fixed rather than generated so a
 * project saved before sequences existed hydrates into this id instead of a
 * fresh uuid on every open.
 */
const ROOT_SEQUENCE_ID = 'sequence-root';

/**
 * The level Normalize and Improve bring takes to: the voice already in the
 * project, measured as it plays with the takes being processed left out, so
 * a fixed take sounds like its neighbours. Falls back to the Audio tab's
 * Voice level when matching is off, the project is unsaved, or it has no
 * other voice.
 */
async function resolveVoiceTarget(sequenceId: string, excludeClipIds: string[]) {
  const mix = getAudioMixSettings();
  const fallback = { targetLufs: mix.targetLufs, truePeakDb: mix.truePeakDb, matched: false };
  const projectPath = openProjectPath();
  const bridge = typeof window !== 'undefined' ? window.cuetwin : undefined;
  if (!mix.matchProject || !projectPath || !bridge?.projectVoiceLevel) return fallback;
  try {
    const level = await bridge.projectVoiceLevel({ projectPath, sequenceId, excludeClipIds });
    if (!level.ok) return fallback;
    return { targetLufs: level.lufs, truePeakDb: level.truePeakDb ?? mix.truePeakDb, matched: true };
  } catch {
    return fallback;
  }
}

export function normalizeMediaPath(filePath: string): string {
  return String(filePath || '')
    .trim()
    .replace(/^file:\/+/i, '')
    .replace(/\\/g, '/')
    .replace(/\/+$/, '')
    .toLowerCase();
}

export function mediaStem(filePath: string): string {
  const norm = normalizeMediaPath(filePath);
  const base = norm.split('/').pop() || '';
  return base.replace(/\.[^.]+$/, '');
}

function dismissedFromAssets(
  assets: MediaAsset[],
  prevPaths: string[] | undefined,
  prevIds: string[] | undefined,
): { dismissedMediaPaths: string[]; dismissedCaptureIds: string[] } {
  const paths = new Set(prevPaths || []);
  const ids = new Set(prevIds || []);
  for (const asset of assets) {
    if (asset.path) paths.add(normalizeMediaPath(asset.path));
    if (asset.url && /^file:/i.test(asset.url)) paths.add(normalizeMediaPath(asset.url));
    if (asset.captureId) {
      ids.add(asset.captureId);
      discardInflightCapture(asset.captureId);
    }
  }
  return { dismissedMediaPaths: [...paths], dismissedCaptureIds: [...ids] };
}

export function isDismissedRecording(
  dismissedPaths: Iterable<string> | undefined,
  dismissedIds: Iterable<string> | undefined,
  opts: { path?: string | null; captureId?: string | null; name?: string | null },
): boolean {
  const ids = new Set(
    [...(dismissedIds || [])].map((id) => String(id || '').toLowerCase()).filter(Boolean),
  );
  const paths = new Set([...(dismissedPaths || [])].map((p) => normalizeMediaPath(p)).filter(Boolean));
  const captureId = (opts.captureId || '').toLowerCase();
  if (captureId && ids.has(captureId)) return true;
  const path = opts.path ? normalizeMediaPath(opts.path) : '';
  if (path && paths.has(path)) return true;
  const stem = path ? mediaStem(path) : (opts.name || '').replace(/\.[^.]+$/, '').toLowerCase();
  if (stem && ids.has(stem)) return true;
  return false;
}

const ASPECT_SIZES: Record<AspectPreset, Record<ResolutionPreset, { width: number; height: number }>> = {
  '16:9': {
    '720p': { width: 1280, height: 720 },
    '1080p': { width: 1920, height: 1080 },
    '1440p': { width: 2560, height: 1440 },
    '4K': { width: 3840, height: 2160 },
  },
  '9:16': {
    '720p': { width: 720, height: 1280 },
    '1080p': { width: 1080, height: 1920 },
    '1440p': { width: 1440, height: 2560 },
    '4K': { width: 2160, height: 3840 },
  },
  '1:1': {
    '720p': { width: 720, height: 720 },
    '1080p': { width: 1080, height: 1080 },
    '1440p': { width: 1440, height: 1440 },
    '4K': { width: 2160, height: 2160 },
  },
  '4:5': {
    '720p': { width: 720, height: 900 },
    '1080p': { width: 1080, height: 1350 },
    '1440p': { width: 1440, height: 1800 },
    '4K': { width: 2160, height: 2700 },
  },
  '21:9': {
    '720p': { width: 1680, height: 720 },
    '1080p': { width: 2560, height: 1080 },
    '1440p': { width: 3440, height: 1440 },
    '4K': { width: 5120, height: 2160 },
  },
};

const COLORS = ['#3dd6c6', '#5b8cff', '#f0a05a', '#e86b9a', '#a78bfa', '#34d399', '#fbbf24'];

function pickColor(seed: string) {
  let hash = 0;
  for (let i = 0; i < seed.length; i++) hash = (hash + seed.charCodeAt(i) * 17) % COLORS.length;
  return COLORS[hash];
}

function kindFromExt(ext: string): MediaKind {
  const e = ext.replace('.', '').toLowerCase();
  if (['mp4', 'webm', 'mov', 'mkv'].includes(e)) return 'video';
  if (['mp3', 'wav', 'aac', 'm4a', 'ogg'].includes(e)) return 'audio';
  return 'image';
}

function defaultDuration(kind: MediaKind, fps: number) {
  if (kind === 'image') return fps * 3;
  if (kind === 'audio') return fps * 8;
  return fps * 5;
}

/**
 * Text overlays above video above audio. Enforced because a project
 * assembled outside the UI (an import writing straight into the autosave) can
 * otherwise leave a video track stranded below the audio.
 */
// Ship-verify marker (must remain a live string under minify).
export const TRACK_DRAG_ACROSS_MARKER = '__track_drag_across__';

const TRACK_KIND_RANK: Record<Track['kind'], number> = { text: 0, video: 1, audio: 2 };

/** Parse V12 / A3 / T1 style names; unknown names sort as 0. */
function trackNameNumber(name: string): number {
  const m = /^[VAT](\d+)/i.exec(name || '');
  return m ? parseInt(m[1], 10) : 0;
}

export function orderTracks(tracks: Track[]): Track[] {
  // Video: higher numbers stack above V1 (V3, V2, V1 top -> bottom).
  // Audio: A1 stays highest; A2, A3... stack under it.
  // Text: T1, T2... ascending. Kind blocks stay text  ->  video  ->  audio.
  return tracks
    .map((track, index) => ({ track, index }))
    .sort((a, b) => {
      const kind = TRACK_KIND_RANK[a.track.kind] - TRACK_KIND_RANK[b.track.kind];
      if (kind !== 0) return kind;
      const na = trackNameNumber(a.track.name);
      const nb = trackNameNumber(b.track.name);
      if (a.track.kind === 'video') return nb - na || a.index - b.index;
      return na - nb || a.index - b.index;
    })
    .map(({ track }) => track);
}


/**
 * Paint / scrub order: later entries cover earlier ones.
 * Video rows match the timeline stack (V1 bottom, higher V# on top). Text on top.
 * Audio is first so picture AbsoluteFills sit above it in the Remotion tree.
 */
export function sortClipsForPaint(clips: TimelineClip[], tracks: Track[]): TimelineClip[] {
  const orderedTracks = orderTracks(tracks);
  const rank = new Map(orderedTracks.map((track, index) => [track.id, index]));
  const kindRank = (kind: TimelineClip['kind']) =>
    kind === 'audio' ? 0 : kind === 'text' ? 2 : 1;
  return [...clips].sort((a, b) => {
    const ka = kindRank(a.kind);
    const kb = kindRank(b.kind);
    if (ka !== kb) return ka - kb;
    const ra = rank.has(a.trackId) ? rank.get(a.trackId)! : Number.MAX_SAFE_INTEGER;
    const rb = rank.has(b.trackId) ? rank.get(b.trackId)! : Number.MAX_SAFE_INTEGER;
    if (ra !== rb) {
      // Video/image/compound: orderTracks is top-first (V3,V2,V1), so reverse for paint.
      // Text/audio: orderTracks is already bottom-of-stack first (T1 then T2).
      return ka === 1 ? rb - ra : ra - rb;
    }
    return a.startFrame - b.startFrame || a.id.localeCompare(b.id);
  });
}

/** True when the name is still the auto A1/V2/T3 style for that kind. */
export function isDefaultChannelName(name: string, kind: Track['kind']): boolean {
  const letter = kind === 'video' ? 'V' : kind === 'audio' ? 'A' : 'T';
  return new RegExp(`^${letter}\\d+$`, 'i').test((name || '').trim());
}

/**
 * After a channel is deleted, renumber remaining auto-named tracks of each kind
 * so A2 becomes A1, V2 becomes V1, etc. Tracks with `customName` (or a non
 * default label like "Music") keep their name.
 */
export function renumberDefaultTracks(tracks: Track[]): Track[] {
  const next = tracks.map((t) => ({ ...t }));
  for (const kind of ['video', 'audio', 'text'] as Track['kind'][]) {
    const letter = kind === 'video' ? 'V' : kind === 'audio' ? 'A' : 'T';
    const ofKind = orderTracks(next.filter((t) => t.kind === kind));
    // Audio/text: first in list is A1/T1. Video: last in list is V1 (bottom).
    const numbered = kind === 'video' ? [...ofKind].reverse() : ofKind;
    let n = 1;
    for (const t of numbered) {
      if (t.customName) continue;
      if (!isDefaultChannelName(t.name, kind)) continue;
      const want = `${letter}${n}`;
      if (t.name !== want) {
        const idx = next.findIndex((x) => x.id === t.id);
        if (idx >= 0) next[idx] = { ...next[idx], name: want };
      }
      n += 1;
    }
  }
  return orderTracks(next);
}



function audioSpansOverlap(
  aStart: number,
  aDur: number,
  bStart: number,
  bDur: number,
): boolean {
  return aStart < bStart + bDur && aStart + aDur > bStart;
}

function isGeneratedVoiceClip(clip: TimelineClip, assets?: MediaAsset[]): boolean {
  if (clip.kind !== 'audio') return false;
  if (clip.voiceGeneration?.script) return true;
  if (clip.assetId && assets?.some((asset) => asset.id === clip.assetId && asset.voiceGeneration?.script)) {
    return true;
  }
  const color = (clip.color || '').toLowerCase();
  if (color === '#c084fc' || color === '#a18dc0' || color === '#f0a05a') return true;
  return /sameek|\bvoice\b|narrat|voiceover|tts/i.test(clip.name || '');
}

/**
 * Drop older generated-voice takes that cover the same span before a new one
 * lands. Music and detached video sound are left alone.
 */
export function removeOverlappingGeneratedVoice(
  clips: TimelineClip[],
  startFrame: number,
  durationFrames: number,
  assets?: MediaAsset[],
): { clips: TimelineClip[]; removed: TimelineClip[] } {
  const removed: TimelineClip[] = [];
  const next = clips.filter((clip) => {
    if (!isGeneratedVoiceClip(clip, assets)) return true;
    if (!audioSpansOverlap(clip.startFrame, clip.durationFrames, startFrame, durationFrames)) {
      return true;
    }
    removed.push(clip);
    return false;
  });
  return { clips: next, removed };
}

function makeAudioTrack(existing: Track[]): Track {
  let n = existing.filter((t) => t.kind === 'audio').length + 1;
  while (existing.some((t) => t.name === `A${n}`)) n++;
  return {
    id: `track-a${n}-${uuid().slice(0, 8)}`,
    name: `A${n}`,
    kind: 'audio',
    locked: false,
    muted: false,
  };
}

/**
 * The channels of one kind as lanes: index 0 is V1 / A1 / T1, then V2 / A2...
 * Lanes, not track ids, are what copy/paste keeps - every section has its own
 * track ids, so an id lookup fell back to one row and stacked every channel.
 */
function laneTracks(tracks: Track[], kind: Track['kind']): Track[] {
  const ofKind = orderTracks(tracks.filter((t) => t.kind === kind && !isChapterLabelTrack(t)));
  return kind === 'video' ? ofKind.reverse() : ofKind;
}

function makeKindTrack(existing: Track[], kind: Track['kind']): Track {
  if (kind === 'audio') return makeAudioTrack(existing);
  const letter = kind === 'video' ? 'V' : 'T';
  const idPrefix = kind === 'video' ? 'track-v' : 'track-t';
  let n = existing.filter((t) => t.kind === kind).length + 1;
  while (existing.some((t) => t.name === `${letter}${n}`)) n++;
  return {
    id: `${idPrefix}${n}-${uuid().slice(0, 8)}`,
    name: `${letter}${n}`,
    kind,
    locked: false,
    muted: false,
  };
}

function clipStartById(clips: TimelineClip[]) {
  return new Map(clips.map((c) => [c.id, c.startFrame]));
}

/** Clips whose timeline start changed between two layouts. */
function shiftedClipIds(before: TimelineClip[], after: TimelineClip[]) {
  const prev = clipStartById(before);
  const ids = new Set<string>();
  for (const clip of after) {
    const start = prev.get(clip.id);
    if (start !== undefined && start !== clip.startFrame) ids.add(clip.id);
  }
  return ids;
}

/** The dragged group plus anything a move shifted or put on another track. */
function movedClipIds(before: TimelineClip[], after: TimelineClip[], group: Set<string>) {
  const ids = shiftedClipIds(before, after);
  group.forEach((id) => ids.add(id));
  const prevTrack = new Map(before.map((c) => [c.id, c.trackId]));
  for (const clip of after) {
    if (prevTrack.has(clip.id) && prevTrack.get(clip.id) !== clip.trackId) ids.add(clip.id);
  }
  return ids;
}

/** Legacy ship-verify marker for the channel overlap resolver. */
export const CHANNEL_PREFER_GAP_MARKER = '__channel_prefer_gap_snapback__';

function clipMatchesLaneKind(clip: TimelineClip, kind: Track['kind']): boolean {
  if (kind === 'audio') return clip.kind === 'audio';
  if (kind === 'text') return clip.kind === 'text';
  return clip.kind === 'video' || clip.kind === 'image' || clip.kind === 'compound';
}

/**
 * Same-kind clips never stack on one channel.
 *
 * Keep each clip on its current channel. If that span is blocked,
 * `movableIds` may spill to a free lane and create one if needed.
 * Clips outside `movableIds` keep their channel, including overlaps.
 * Opening a gap on another channel never pulls a clip back there.
 * Omit `movableIds` to allow every clip to spill.
 */
function ensureNoSameTrackOverlap(
  tracks: Track[],
  clips: TimelineClip[],
  kind: Track['kind'],
  movableIds?: Set<string>,
): { tracks: Track[]; clips: TimelineClip[] } {
  if (CHANNEL_PREFER_GAP_MARKER.length < 0) return { tracks, clips };
  let nextTracks = tracks;
  const ofKind = clips.filter((c) => clipMatchesLaneKind(c, kind));
  if (!ofKind.length) return { tracks: nextTracks, clips };

  // Clips that may not spill claim their lanes first. In start order alone a
  // displaced take that now starts a frame earlier took the lane and left
  // the unmoved take stacked on top of it (it is not allowed to move down).
  const pinned = (c: TimelineClip) => (movableIds && !movableIds.has(c.id) ? 0 : 1);
  const ordered = ofKind
    .slice()
    .sort((a, b) => pinned(a) - pinned(b) || a.startFrame - b.startFrame || a.id.localeCompare(b.id));

  const conflicts = (
    occupancy: TimelineClip[],
    trackId: string,
    start: number,
    dur: number,
    ignoreId?: string,
  ) =>
    occupancy.some(
      (other) =>
        other.id !== ignoreId &&
        other.trackId === trackId &&
        audioSpansOverlap(other.startFrame, other.durationFrames, start, dur),
    );

  const reassigned = new Map<string, string>();
  const placed: TimelineClip[] = [];
  const occupancy: TimelineClip[] = [];

  for (const clip of ordered) {
    const canSpillDown = !movableIds || movableIds.has(clip.id);
    if (!canSpillDown) {
      occupancy.push(clip);
      placed.push(clip);
      continue;
    }
    const lanes = laneTracks(nextTracks, kind).filter((t) => !t.locked && !t.hidden);
    const homeId =
      lanes.some((t) => t.id === clip.trackId)
        ? clip.trackId
        : clip.preferredTrackId && lanes.some((t) => t.id === clip.preferredTrackId)
        ? clip.preferredTrackId
        : lanes.some((t) => t.id === clip.trackId)
          ? clip.trackId
          : lanes[0]?.id || clip.trackId;
    const homeIdx = Math.max(0, lanes.findIndex((t) => t.id === homeId));
    const curIdx = lanes.findIndex((t) => t.id === clip.trackId);
    const searchEnd = canSpillDown
      ? lanes.length - 1
      : Math.max(homeIdx, curIdx < 0 ? homeIdx : curIdx);

    let trackId = clip.trackId;
    let found: Track | undefined;
    const candidates = kind === 'audio' && canSpillDown
      ? [...lanes.slice(homeIdx), ...lanes.slice(0, homeIdx)]
      : lanes.slice(homeIdx, searchEnd + 1);
    for (const t of candidates) {
      if (!t) continue;
      if (!conflicts(occupancy, t.id, clip.startFrame, clip.durationFrames, clip.id)) {
        found = t;
        break;
      }
    }
    if (found) {
      trackId = found.id;
    } else if (canSpillDown) {
      const created = makeKindTrack(nextTracks, kind);
      nextTracks = orderTracks([...nextTracks, created]);
      trackId = created.id;
    } else {
      trackId = clip.trackId;
    }

    const preferredTrackId = clip.preferredTrackId || homeId;
    const nextClip =
      trackId === clip.trackId && preferredTrackId === clip.preferredTrackId
        ? clip
        : { ...clip, trackId, preferredTrackId };
    if (trackId !== clip.trackId) reassigned.set(clip.id, trackId);
    occupancy.push(nextClip);
    placed.push(nextClip);
  }

  if (!reassigned.size) {
    // Still persist preferredTrackId when we only filled it in.
    const touched = placed.some(
      (c, i) => c !== ordered[i] && c.preferredTrackId && !ordered[i].preferredTrackId,
    );
    if (!touched) return { tracks: nextTracks, clips };
  }
  const byId = new Map(placed.map((c) => [c.id, c]));
  return {
    tracks: nextTracks,
    clips: clips.map((c) => byId.get(c.id) || c),
  };
}

function ensureAudioNoSameTrackOverlap(
  tracks: Track[],
  clips: TimelineClip[],
  movableIds?: Set<string>,
): { tracks: Track[]; clips: TimelineClip[] } {
  return ensureNoSameTrackOverlap(tracks, clips, 'audio', movableIds);
}

function ensureVideoNoSameTrackOverlap(
  tracks: Track[],
  clips: TimelineClip[],
  movableIds?: Set<string>,
): { tracks: Track[]; clips: TimelineClip[] } {
  return ensureNoSameTrackOverlap(tracks, clips, 'video', movableIds);
}

function clipLaneKind(clip: TimelineClip, tracks: Track[]): Track['kind'] {
  const track = tracks.find((t) => t.id === clip.trackId);
  if (track) return track.kind;
  return clip.kind === 'audio' ? 'audio' : clip.kind === 'text' ? 'text' : 'video';
}

/**
 * Same-kind clips in a multi-select follow the primary's lane shift so the
 * group stays on one channel while dragging. Other kinds (linked picture vs
 * sound) keep their own tracks. Overlaps still spill later, on drop.
 */
function groupTrackAfterLaneShift(
  clip: TimelineClip,
  primaryOriginTrackId: string,
  destTrackId: string,
  tracks: Track[],
  isLocked: (id: string) => boolean,
): string {
  const dest = tracks.find((t) => t.id === destTrackId);
  if (!dest) return clip.trackId;
  if (clipLaneKind(clip, tracks) !== dest.kind) return clip.trackId;
  const lanes = tracks.filter((t) => t.kind === dest.kind);
  const from = lanes.findIndex((t) => t.id === primaryOriginTrackId);
  const to = lanes.findIndex((t) => t.id === destTrackId);
  const here = lanes.findIndex((t) => t.id === clip.trackId);
  if (from < 0 || to < 0) {
    return clip.trackId === primaryOriginTrackId ? destTrackId : clip.trackId;
  }
  if (here < 0) return clip.trackId;
  const idx = Math.max(0, Math.min(lanes.length - 1, here + (to - from)));
  const next = lanes[idx];
  if (!next || isLocked(next.id)) return clip.trackId;
  return next.id;
}

/**
 * Keep a clip at its requested time. If that span is taken on its track,
 * use another free lane of the same kind, or create one. Never stack.
 */
function placeWithoutLaneOverlap(
  tracks: Track[],
  existing: TimelineClip[],
  incoming: TimelineClip[],
): { tracks: Track[]; clips: TimelineClip[]; placed: TimelineClip[] } {
  let nextTracks = tracks;
  const occupied = [...existing];
  const placed = incoming.map((clip) => {
    const kind: Track['kind'] =
      clip.kind === 'audio' ? 'audio' : clip.kind === 'text' ? 'text' : 'video';
    const available = (track: Track) =>
      track.kind === kind &&
      !track.locked &&
      !track.hidden &&
      !occupied.some(
        (other) =>
          other.trackId === track.id &&
          audioSpansOverlap(
            other.startFrame,
            other.durationFrames,
            clip.startFrame,
            clip.durationFrames,
          ),
      );
    const homeId = clip.preferredTrackId || clip.trackId;
    let track =
      nextTracks.find((t) => t.id === homeId && available(t)) ||
      nextTracks.find((t) => t.id === clip.trackId && available(t)) ||
      // Spill down lane order (V1/A1/T1 first via laneTracks).
      laneTracks(nextTracks, kind).find(available) ||
      nextTracks.find(available);
    if (!track) {
      track = makeKindTrack(nextTracks, kind);
      nextTracks = orderTracks([...nextTracks, track]);
    }
    const next = {
      ...clip,
      trackId: track.id,
      preferredTrackId: clip.preferredTrackId || homeId || track.id,
    };
    occupied.push(next);
    return next;
  });
  return { tracks: nextTracks, clips: occupied, placed };
}

/** Keep new audio at its requested time without stacking it on another clip. */
export function placeAudioClips(tracks: Track[], existing: TimelineClip[], incoming: TimelineClip[]) {
  return placeWithoutLaneOverlap(tracks, existing, incoming);
}

function createDefaultTracks(): Track[] {
  // orderTracks stacks video Premiere-style: V2 above V1 (lowest), then A1 (highest audio).
  return orderTracks([
    { id: 'track-v1', name: 'V1', kind: 'video', locked: false, muted: false },
    { id: 'track-v2', name: 'V2', kind: 'video', locked: false, muted: false },
    { id: 'track-a1', name: 'A1', kind: 'audio', locked: false, muted: false },
    { id: 'track-t1', name: 'T1', kind: 'text', locked: false, muted: false },
  ]);
}

/**
 * Resolve the per-track header toggles down onto the clips themselves: hidden
 * tracks drop out, muted tracks keep their picture but lose their sound.
 *
 * Applied here rather than in the composition so the renderer stays a pure
 * function of the clips it is handed. Both the preview and the export must run
 * clips through this - the export used to read the raw clip list instead, so a
 * muted track was silent while scrubbing and audible in the rendered file.
 */
/** Ship-verify: chapter title cards must be stripped on open. */
export const CHAPTER_LABELS_STRIP_MARKER = '__strip_chapter_labels__';
/** Ship-verify: Relink ON remaps audio when video is packed to fit. */
export const RELINK_FOLLOW_VIDEO_MARKER = '__relink_follow_video_pack__';

function isChapterLabelTrack(track: Track): boolean {
  if (CHAPTER_LABELS_STRIP_MARKER.length < 0) return false;
  const id = track.id || '';
  const name = track.name || '';
  return id === 'wg-label' || /^wg-label(?:-|$)/i.test(id) || /chapter\s*labels/i.test(name);
}

function isChapterLabelAsset(asset: MediaAsset): boolean {
  const name = (asset.name || '').trim();
  const assetPath = asset.path || '';
  const id = asset.id || '';
  return (
    /^wg-label-/i.test(id) ||
    /^chapter\s*\d+/i.test(name) ||
    /(?:^|[\\/])chapter-\d+\.(?:svg|png|jpe?g|webp)$/i.test(assetPath)
  );
}

function isChapterLabelClip(
  clip: TimelineClip,
  dropAssetIds: Set<string>,
  dropTrackIds: Set<string>,
): boolean {
  if (dropTrackIds.has(clip.trackId)) return true;
  if (clip.assetId && dropAssetIds.has(clip.assetId)) return true;
  if (/^chapter\s*\d+/i.test((clip.name || '').trim())) return true;
  const src = clip.src || '';
  return /(?:^|[\\/]|:)chapter-\d+\.(?:svg|png|jpe?g|webp)$/i.test(src);
}

function stripChapterLabelClips(
  clips: TimelineClip[] | undefined,
  dropAssetIds: Set<string>,
  dropTrackIds: Set<string>,
): TimelineClip[] {
  if (!Array.isArray(clips)) return [];
  return clips.filter((c) => !isChapterLabelClip(c, dropAssetIds, dropTrackIds));
}

function stripChapterLabelsFromSnapshot(snapshot: ProjectSnapshot): {
  snapshot: ProjectSnapshot;
  stripped: boolean;
} {
  const assetsIn = Array.isArray(snapshot.assets) ? snapshot.assets : [];
  const tracksIn = Array.isArray(snapshot.tracks) ? snapshot.tracks : [];
  const dropAssetIds = new Set(assetsIn.filter(isChapterLabelAsset).map((a) => a.id));
  const dropTrackIds = new Set(tracksIn.filter(isChapterLabelTrack).map((t) => t.id));
  let stripped = dropAssetIds.size > 0 || dropTrackIds.size > 0;

  const nextAssets = dropAssetIds.size ? assetsIn.filter((a) => !dropAssetIds.has(a.id)) : assetsIn;
  const nextTracks = dropTrackIds.size ? tracksIn.filter((t) => !dropTrackIds.has(t.id)) : tracksIn;
  const nextClips = stripChapterLabelClips(snapshot.clips, dropAssetIds, dropTrackIds);
  if (nextClips.length !== (snapshot.clips?.length || 0)) stripped = true;

  let nextSequences = snapshot.sequences;
  if (Array.isArray(snapshot.sequences)) {
    nextSequences = snapshot.sequences.map((seq) => {
      const seqTracks = Array.isArray(seq.tracks) ? seq.tracks : [];
      const seqDropTracks = new Set([
        ...dropTrackIds,
        ...seqTracks.filter(isChapterLabelTrack).map((t) => t.id),
      ]);
      const seqClips = stripChapterLabelClips(seq.clips, dropAssetIds, seqDropTracks);
      const keptTracks = seqTracks.filter((t) => !seqDropTracks.has(t.id));
      if (seqClips.length === (seq.clips?.length || 0) && keptTracks.length === seqTracks.length) {
        return seq;
      }
      stripped = true;
      return { ...seq, clips: seqClips, tracks: keptTracks };
    });
  }

  if (!stripped) return { snapshot, stripped: false };
  return {
    stripped: true,
    snapshot: {
      ...snapshot,
      assets: nextAssets,
      tracks: nextTracks,
      clips: nextClips,
      sequences: nextSequences,
    },
  };
}

/**
 * Clear stuck recording placeholders that black out startup.
 *
 * A crash / force-quit can leave `recordingStatus` assets with an empty `url`
 * in cuetwin_project_v1 / the project file. Hydrating those selects a dead
 * media card or parks empty-src clips on the timeline, so the viewport stays
 * black. Strip them (and clips that only pointed at them) before the editor
 * mounts. Live captures are re-attached afterwards from the inflight registry.
 */
export function healProjectSnapshot(snapshot: ProjectSnapshot): { snapshot: ProjectSnapshot; healed: boolean } {
  const chaptered = stripChapterLabelsFromSnapshot(snapshot);
  snapshot = chaptered.snapshot;
  const assetsIn = Array.isArray(snapshot.assets) ? snapshot.assets : [];
  const stuckIds = new Set(
    assetsIn
      .filter((a) => {
        if (!a.recordingStatus || (a.url && String(a.url).trim())) return false;
        // Live / Saving... takes still in the inflight registry must survive a
        // tab hydrate - stripping them is what made the card vanish from the
        // folder the user was recording into.
        if (isLiveInflightCapture(a.captureId)) return false;
        return true;
      })
      .map((a) => a.id),
  );
  const assetById = new Map(assetsIn.map((a) => [a.id, a]));

  const filterClips = (clips: TimelineClip[] | undefined): TimelineClip[] => {
    if (!Array.isArray(clips)) return [];
    return clips.filter((c) => {
      if (c.assetId && stuckIds.has(c.assetId)) return false;
      if (c.kind === 'video' || c.kind === 'audio' || c.kind === 'image') {
        const srcOk = !!(c.src && String(c.src).trim());
        if (c.assetId) {
          const asset = assetById.get(c.assetId);
          if (asset && asset.recordingStatus && !(asset.url && String(asset.url).trim())) return false;
          if (asset && !(asset.url && String(asset.url).trim()) && !srcOk) return false;
        } else if (!srcOk && c.kind !== 'image') {
          // Orphan media clip with nothing to play.
          return false;
        }
      }
      return true;
    });
  };

  const nextAssets = stuckIds.size ? assetsIn.filter((a) => !stuckIds.has(a.id)) : assetsIn;
  const nextClips = filterClips(snapshot.clips);
  let nextSequences = Array.isArray(snapshot.sequences)
    ? snapshot.sequences.map((seq) => ({ ...seq, clips: filterClips(seq.clips) }))
    : snapshot.sequences;
  let holdersSynced = false;

  // Nested section length can change while that tab is open; keep every parent
  // compound as long as its inner timeline before magnet packing runs.
  if (Array.isArray(nextSequences)) {
    const beforeHolders = nextSequences;
    let seqs = nextSequences;
    for (const seq of seqs) {
      seqs = syncSectionHolders(seqs, seq.id, seq.clips || []);
    }
    if (snapshot.activeSequenceId) {
      seqs = syncSectionHolders(seqs, snapshot.activeSequenceId, nextClips);
    }
    holdersSynced = seqs !== beforeHolders;
    nextSequences = seqs;
  }

  const healed =
    chaptered.stripped ||
    stuckIds.size > 0 ||
    holdersSynced ||
    nextClips.length !== (snapshot.clips?.length || 0) ||
    (Array.isArray(snapshot.sequences) &&
      Array.isArray(nextSequences) &&
      nextSequences.some((seq, i) => seq.clips.length !== (snapshot.sequences![i]?.clips?.length || 0)));

  // Pack video-row gaps for rows whose effective magnet is on (global or
  // per-row force-on). First clip start is preserved.
  const magnetOn = snapshot.magnet !== false;
  const relinkOn = snapshot.relink !== false;
  let packedClips = nextClips;
  let packedSequences = nextSequences;
  let magnetPacked = false;
  const rootTracks = Array.isArray(snapshot.tracks) ? snapshot.tracks : [];
  let healedTracks = rootTracks;
  const rootDividers = normalizeTrackDividers(snapshot.dividers);
  {
    const afterRoot = packVideoTracks(nextClips, rootTracks, relinkOn, rootDividers, magnetOn);
    if (afterRoot.clips !== nextClips || afterRoot.tracks !== rootTracks) {
      packedClips = afterRoot.clips;
      healedTracks = afterRoot.tracks;
      magnetPacked = true;
    }
    if (Array.isArray(nextSequences)) {
      packedSequences = nextSequences.map((seq) => {
        const seqTracks =
          Array.isArray(seq.tracks) && seq.tracks.length ? seq.tracks : healedTracks;
        const after = packVideoTracks(
          seq.clips || [],
          seqTracks,
          relinkOn,
          normalizeTrackDividers(seq.dividers),
          magnetOn,
        );
        if (after.clips === seq.clips && after.tracks === seqTracks) return seq;
        magnetPacked = true;
        if (Array.isArray(seq.tracks) && seq.tracks.length) {
          return { ...seq, clips: after.clips, tracks: after.tracks };
        }
        healedTracks = after.tracks;
        return { ...seq, clips: after.clips };
      });
    }
  }

  if (!healed && !magnetPacked) return { snapshot, healed: false };
  return {
    healed: true,
    snapshot: {
      ...snapshot,
      assets: nextAssets,
      tracks: healedTracks.length ? healedTracks : rootTracks,
      clips: packedClips,
      sequences: packedSequences,
      savedAt: Date.now(),
    },
  };
}

/**
 * A video clip and its detached/linked soundtrack must not both emit. Hearing
 * the same take twice is the "two voices ?? echo; export used to mix them too.
 */
function mediaKey(clip: TimelineClip): string {
  if (clip.assetId) return `asset:${clip.assetId}`;
  const src = String(clip.src || '').split('?')[0].replace(/\\/g, '/').toLowerCase();
  if (src) return `src:${src}`;
  if (clip.linkId) return `link:${clip.linkId}`;
  return '';
}

function sameSoundtrack(a: TimelineClip, b: TimelineClip): boolean {
  if (a.linkId && b.linkId && a.linkId === b.linkId) return true;
  const ka = mediaKey(a);
  const kb = mediaKey(b);
  return Boolean(ka && kb && ka === kb);
}

export function muteDuplicateVideoSound(clips: TimelineClip[]): TimelineClip[] {
  // Silence a video soundtrack when a separate audio clip covers the same take
  // - including when that audio is muted (volume 0). Muting A used to drop the
  // cover clip out of this check, so export restored the video's embedded audio
  // while the A lane looked muted. Never mute overlapping audio-on-audio.
  // Include muted (volume 0) audio: muting A must not restore the video's embedded soundtrack on export.
  const audios = clips.filter((c) => c.kind === 'audio');
  return clips.map((clip) => {
    if (clip.kind !== 'video') return clip;
    if (clip.freeze || clip.audioDetached) {
      return (clip.volume ?? 1) > 0 ? { ...clip, volume: 0 } : clip;
    }
    if ((clip.volume ?? 1) <= 0 || !audios.length) return clip;
    const covered = audios.some((audio) => {
      if (!audioSpansOverlap(clip.startFrame, clip.durationFrames, audio.startFrame, audio.durationFrames)) {
        return false;
      }
      return sameSoundtrack(clip, audio);
    });
    return covered ? { ...clip, volume: 0 } : clip;
  });
}

export function applyTrackFlags(clips: TimelineClip[], tracks: Track[]): TimelineClip[] {
  const byTrack = new Map(tracks.map((t) => [t.id, t]));
  const flagged = clips
    .filter((c) => !byTrack.get(c.trackId)?.hidden)
    .map((c) => (byTrack.get(c.trackId)?.muted ? { ...c, volume: 0 } : c));
  return muteDuplicateVideoSound(flagged);
}

/** First "{base} N" not already taken by an existing sequence name. */
function uniqueSequenceName(base: string, existing: Sequence[]): string {
  const used = new Set(existing.map((s) => s.name));
  let n = 1;
  let label = `${base} ${n}`;
  while (used.has(label)) {
    n += 1;
    label = `${base} ${n}`;
  }
  return label;
}

/** Guard against a compound that ends up containing itself. */
const MAX_COMPOUND_DEPTH = 8;

/** Timeline length occupied by a set of clips (at least 1 frame). */
function spanOfClips(clips: TimelineClip[]): number {
  if (!clips.length) return 1;
  return Math.max(1, ...clips.map((c) => c.startFrame + c.durationFrames));
}

/**
 * Source frames a clip can cover. Text, stills, and freeze holds have no
 * file length. A section/compound is limited to its nested timeline.
 * Video/audio is limited to the media file.
 */
export function clipSourceLengthFrames(
  clip: TimelineClip,
  assets: MediaAsset[],
  sequences: Sequence[],
): number {
  if (clip.freeze || clip.kind === 'text' || clip.kind === 'image') return Number.POSITIVE_INFINITY;
  if (clip.kind === 'compound') {
    const seq = clip.sequenceId ? sequences.find((s) => s.id === clip.sequenceId) : undefined;
    const inner = seq?.clips || [];
    return inner.length ? spanOfClips(inner) : 1;
  }
  const asset = clip.assetId ? assets.find((a) => a.id === clip.assetId) : undefined;
  const n = Number(asset?.durationFrames) || 0;
  return n > 0 ? n : Number.POSITIVE_INFINITY;
}

/** Longest timeline duration this clip can have with its current in-point. */
export function clipMaxTimelineDuration(
  clip: TimelineClip,
  assets: MediaAsset[],
  sequences: Sequence[],
): number {
  const source = clipSourceLengthFrames(clip, assets, sequences);
  if (!Number.isFinite(source)) return Number.POSITIVE_INFINITY;
  const rate = clip.playbackRate && clip.playbackRate > 0 ? clip.playbackRate : 1;
  return Math.max(1, Math.floor((source - Math.max(0, clip.trimBefore || 0)) / rate));
}

export function clipAtSourceStart(
  clip: TimelineClip,
  assets: MediaAsset[],
  sequences: Sequence[],
): boolean {
  if (!Number.isFinite(clipSourceLengthFrames(clip, assets, sequences))) return false;
  return (clip.trimBefore || 0) <= 0;
}

export function clipAtSourceEnd(
  clip: TimelineClip,
  assets: MediaAsset[],
  sequences: Sequence[],
): boolean {
  const max = clipMaxTimelineDuration(clip, assets, sequences);
  return Number.isFinite(max) && clip.durationFrames >= max;
}

/**
 * Walk parentSequenceId / compound references to find the Main (root) timeline
 * for the open sequence. Sections nest under Main.
 */
export function resolveMainSequenceId(
  activeSequenceId: string,
  sequences: Sequence[],
  liveClips: TimelineClip[],
): string {
  const byId = new Map(sequences.map((seq) => [seq.id, seq]));
  const parentOf = (seqId: string): string | null => {
    const seq = byId.get(seqId);
    if (seq?.parentSequenceId && byId.has(seq.parentSequenceId)) return seq.parentSequenceId;
    if (liveClips.some((c) => c.kind === 'compound' && c.sequenceId === seqId)) {
      return activeSequenceId === seqId ? null : activeSequenceId;
    }
    for (const other of sequences) {
      if (other.id === seqId) continue;
      const clips = other.id === activeSequenceId ? liveClips : other.clips || [];
      if (clips.some((c) => c.kind === 'compound' && c.sequenceId === seqId)) return other.id;
    }
    return null;
  };
  let cur = activeSequenceId;
  for (let i = 0; i < MAX_COMPOUND_DEPTH; i++) {
    const parent = parentOf(cur);
    if (!parent) return cur;
    cur = parent;
  }
  return cur;
}

/**
 * Tabs for the current timeline context: Main + every section whose parent is
 * that Main (including legacy compounds discovered via compound clips).
 */
/**
 * Tabs for the current timeline context ONLY: Main + every section whose
 * parent is that timeline. Never lists peer timelines - those belong on the
 * top-row timeline strip.
 */
export function sectionTabsFor(
  activeSequenceId: string,
  sequences: Sequence[],
  liveClips: TimelineClip[],
): { mainId: string; tabs: Sequence[]; hasSections: boolean } {
  const mainId = resolveMainSequenceId(activeSequenceId, sequences, liveClips);
  const main = sequences.find((seq) => seq.id === mainId);
  const mainClips = mainId === activeSequenceId ? liveClips : main?.clips || [];

  // Section order is the saved order in `sequences`. Compound clip positions
  // are editable timeline state and must not reshuffle the navigation tabs.
  const childIds: string[] = [];
  const compoundIds = new Set(
    mainClips
      .filter((clip) => clip.kind === 'compound' && clip.sequenceId)
      .map((clip) => clip.sequenceId as string),
  );
  for (const seq of sequences) {
    if ((seq.parentSequenceId === mainId || compoundIds.has(seq.id)) && !childIds.includes(seq.id)) {
      childIds.push(seq.id);
    }
  }
  // Legacy sections may only be discoverable through a compound clip.
  for (const clip of mainClips) {
    if (clip.kind === 'compound' && clip.sequenceId && !childIds.includes(clip.sequenceId)) {
      childIds.push(clip.sequenceId);
    }
  }

  const tabs: Sequence[] = [];
  if (main) {
    // Sub-tab strip always says Main; the top-row timeline keeps its real name.
    tabs.push({ ...main, name: 'Main' });
  }
  for (const id of childIds) {
    const child = sequences.find((s) => s.id === id);
    if (child && !tabs.some((t) => t.id === child.id)) tabs.push(child);
  }

  if (!tabs.some((t) => t.id === activeSequenceId)) {
    const active = sequences.find((seq) => seq.id === activeSequenceId);
    if (active) tabs.push(active);
  }
  return { mainId, tabs, hasSections: childIds.length > 0 };
}

/**
 * Top-row timeline tabs: root sequences only (role !== section, not nested,
 * not referenced as a compound section on any timeline).
 */
function reorderIdList(
  ids: string[],
  fromId: string,
  toId: string,
  side: 'before' | 'after',
): string[] | null {
  if (!fromId || !toId || fromId === toId || ids.length < 2) return null;
  const from = ids.indexOf(fromId);
  const to = ids.indexOf(toId);
  if (from < 0 || to < 0) return null;
  const next = ids.slice();
  next.splice(from, 1);
  let insert = next.indexOf(toId);
  if (insert < 0) return null;
  if (side === 'after') insert += 1;
  next.splice(insert, 0, fromId);
  if (next.every((id, i) => id === ids[i])) return null;
  return next;
}

export function timelineTabsFor(
  sequences: Sequence[],
  liveClips: TimelineClip[],
  activeSequenceId: string,
): Sequence[] {
  const referencedAsSection = new Set<string>();
  for (const seq of sequences) {
    const clips = seq.id === activeSequenceId ? liveClips : seq.clips || [];
    for (const clip of clips) {
      if (clip.kind === 'compound' && clip.sequenceId) referencedAsSection.add(clip.sequenceId);
    }
  }
  return sequences.filter(
    (seq) => seq.role !== 'section' && !seq.parentSequenceId && !referencedAsSection.has(seq.id),
  );
}

/** `clips` with every holder of section `seqId` as long as the section (`dur` frames) and untrimmed. */
function syncHolderClips(clips: TimelineClip[], seqId: string, dur: number): TimelineClip[] {
  let changed = false;
  const next = clips.map((c) => {
    if (c.kind !== 'compound' || c.sequenceId !== seqId) return c;
    if (c.durationFrames === dur && (c.trimBefore || 0) === 0) return c;
    changed = true;
    return { ...c, durationFrames: dur, trimBefore: 0 };
  });
  return changed ? next : clips;
}

export function syncSectionHolders(
  sequences: Sequence[],
  seqId: string,
  sectionClips: TimelineClip[],
): Sequence[] {
  const dur = spanOfClips(sectionClips);
  return sequences.map((seq) => {
    if (seq.id === seqId) return seq;
    const before = seq.clips || [];
    const clips = syncHolderClips(before, seqId, dur);
    return clips === before ? seq : { ...seq, clips };
  });
}

function parkLiveSequence(
  seq: Sequence,
  live: {
    tracks: Track[];
    clips: TimelineClip[];
    transitions: Transition[];
    dividers: TrackDivider[];
    playhead?: number;
    zoom?: number;
  },
): Sequence {
  return {
    ...seq,
    tracks: live.tracks,
    clips: live.clips,
    transitions: live.transitions,
    dividers: live.dividers,
    // Where the user left this timeline, so switching back lands there.
    ...(typeof live.playhead === 'number' && typeof live.zoom === 'number'
      ? { view: { playhead: live.playhead, zoom: live.zoom } }
      : {}),
  };
}

/** The playhead and zoom a timeline should open at: where it was left, else the top. */
function restoredView(seq: Sequence | undefined, fallbackZoom: number) {
  const playhead = seq?.view?.playhead;
  const zoom = seq?.view?.zoom;
  return {
    playhead: typeof playhead === 'number' && Number.isFinite(playhead) ? Math.max(0, Math.round(playhead)) : 0,
    zoom: typeof zoom === 'number' && Number.isFinite(zoom) ? Math.min(40, Math.max(0.0008, zoom)) : fallbackZoom,
  };
}


/**
 * Expand every compound clip into the clips it stands for.
 *
 * A compound is a window onto another sequence: its `trimBefore` says how far
 * into that sequence the window starts and `durationFrames` how long it is, so
 * each child moves by (compound.start - compound.trim) and is then clipped to
 * the window. Children hanging outside it are dropped, and one straddling an
 * edge is trimmed to fit rather than truncated in place - trimming the head
 * has to advance the child's own `trimBefore` too, or the wrong part of the
 * source plays.
 *
 * Done here, once, because both render paths already funnel through
 * applyTrackFlags: the Remotion composition and the ffmpeg exporter then keep
 * working on a flat clip list and need to know nothing about nesting.
 */
/**
 * An asset's length is counted in its project's timeline frames. Copied into a
 * project that runs at another rate, the same seconds are a different number
 * of frames: a 10 s clip is 300 frames at 30 fps and 600 at 60.
 */
export function copiedDurationFrames(
  durationFrames: number | undefined,
  fromFps: number | undefined,
  toFps: number,
): number | undefined {
  if (!durationFrames || !(durationFrames > 0)) return undefined;
  const from = Number(fromFps);
  if (!(from > 0) || !(toFps > 0) || Math.abs(from - toFps) < 1e-9) return durationFrames;
  return Math.max(1, Math.round((durationFrames * toFps) / from));
}

export function flattenCompounds(
  clips: TimelineClip[],
  sequences: Sequence[],
  depth = 0,
  tracks: Track[] = [],
): TimelineClip[] {
  const byTrack = new Map(tracks.map((track) => [track.id, track]));
  if (depth >= MAX_COMPOUND_DEPTH || !clips.some((c) => c.kind === 'compound')) {
    return clips.filter((c) => c.kind !== 'compound' && !byTrack.get(c.trackId)?.hidden)
      .map((c) => byTrack.get(c.trackId)?.muted ? { ...c, volume: 0 } : c);
  }
  const byId = new Map(sequences.map((s) => [s.id, s]));

  return clips.flatMap((clip) => {
    const track = byTrack.get(clip.trackId);
    if (track?.hidden) return [];
    if (clip.kind !== 'compound') return [track?.muted ? { ...clip, volume: 0 } : clip];
    const seq = clip.sequenceId ? byId.get(clip.sequenceId) : undefined;
    if (!seq) return [];

    const rate = clip.playbackRate && clip.playbackRate > 0 ? clip.playbackRate : 1;
    const windowStart = clip.trimBefore;
    const windowEnd = clip.trimBefore + clip.durationFrames * rate;
    const inner = flattenCompounds(seq.clips || [], sequences, depth + 1, seq.tracks || []);

    return inner.flatMap((child) => {
      const childStart = child.startFrame;
      const childEnd = child.startFrame + child.durationFrames;
      const visibleStart = Math.max(childStart, windowStart);
      const visibleEnd = Math.min(childEnd, windowEnd);
      if (visibleEnd - visibleStart < 1) return [];

      // Skipping into the child also skips into its source.
      const headCut = visibleStart - childStart;
      const childRate = child.playbackRate && child.playbackRate > 0 ? child.playbackRate : 1;
      // Round shared boundaries, not each child's length independently. Two
      // 22.5-frame children must fill 45 frames, not become 23 + 23 and drift
      // past the compound's out point. Fast, sub-frame shots can disappear.
      const outputStart = Math.round(clip.startFrame + (visibleStart - windowStart) / rate);
      const outputEnd = Math.round(clip.startFrame + (visibleEnd - windowStart) / rate);
      if (outputEnd <= outputStart) return [];

      return [{
        ...child,
        id: `${clip.id}:${child.id}`,
        startFrame: outputStart,
        durationFrames: outputEnd - outputStart,
        trimBefore: child.trimBefore + headCut * childRate,
        // The parent\'s speed and volume compose with the child\'s rather than
        // replacing them: a 2x compound holding a 2x clip plays at 4x.
        playbackRate: childRate * rate,
        volume: child.kind === 'video' && track?.muted ? 0 : (child.volume ?? 1) * (clip.volume ?? 1),
        // Framing composes the same way - scaling a compound scales what is
        // inside it, and the child\'s own offset shrinks with the parent\'s
        // scale because it is measured in the parent's (now smaller) frame.
        scale: (child.scale ?? 1) * (clip.scale ?? 1),
        posX: (clip.posX ?? 0) + (child.posX ?? 0) * (clip.scale ?? 1),
        posY: (clip.posY ?? 0) + (child.posY ?? 0) * (clip.scale ?? 1),
        // Keyframes (on the child, the section, or both) compose the same way,
        // re-based onto this flattened clip's own first frame.
        ...(clipHasAnimation(child) || clipHasAnimation(clip)
          ? composeFlattenedTransform(child, clip, headCut, rate, outputStart - clip.startFrame)
          : {}),
        // A look on the section lands on top of each clip's own look, the same
        // order the eye reads it in: the clip's filter first, then the section's.
        ...(clip.effects?.length ? { effects: [...(child.effects || []), ...clip.effects] } : {}),
        // A section's mask frames what is inside it; a clip's own mask wins.
        ...(clip.mask && !child.mask ? { mask: clip.mask } : {}),
        // Keep the child's track so mute/hide on A1 still apply after flatten.
        // (Preview applies applyTrackFlags *after* flatten for this reason.)
        trackId: child.trackId,
      }];
    });
  });
}


/**
 * Replace every compound that points at `sectionId` with copies of that
 * section's clips, laid out in the compound's window (same trim/speed/volume
 * composition as flattenCompounds). Nested compounds inside the section stay
 * as compounds. Fresh clip ids; tracks the parent is missing are copied from
 * the section (or created by lane).
 */
function unwrapSectionUses(
  clips: TimelineClip[],
  tracks: Track[],
  sectionId: string,
  sectionClips: TimelineClip[],
  sectionTracks: Track[],
  sectionTransitions: Transition[],
): { clips: TimelineClip[]; tracks: Track[]; transitions: Transition[]; changed: boolean } {
  if (!clips.some((c) => c.kind === 'compound' && c.sequenceId === sectionId)) {
    return { clips, tracks, transitions: [], changed: false };
  }

  let nextTracks = tracks.slice();
  const addedTransitions: Transition[] = [];
  const wantKind = (kind: TimelineClip['kind']): Track['kind'] =>
    kind === 'audio' ? 'audio' : kind === 'text' ? 'text' : 'video';

  const ensureTrack = (wantedId: string, kind: Track['kind']): string => {
    const have = nextTracks.find((t) => t.id === wantedId);
    if (have && have.kind === kind) return wantedId;
    const fromSection = sectionTracks.find((t) => t.id === wantedId);
    if (fromSection && !nextTracks.some((t) => t.id === fromSection.id)) {
      nextTracks = orderTracks([...nextTracks, { ...fromSection }]);
      return fromSection.id;
    }
    const sectionLanes = laneTracks(sectionTracks, kind);
    const lane = sectionLanes.findIndex((t) => t.id === wantedId);
    if (lane >= 0) {
      while (laneTracks(nextTracks, kind).length <= lane) {
        nextTracks = orderTracks([...nextTracks, makeKindTrack(nextTracks, kind)]);
      }
      return laneTracks(nextTracks, kind)[lane].id;
    }
    const unlocked = nextTracks.find((t) => t.kind === kind && !t.locked);
    if (unlocked) return unlocked.id;
    const created = makeKindTrack(nextTracks, kind);
    nextTracks = orderTracks([...nextTracks, created]);
    return created.id;
  };

  const expand = (compound: TimelineClip): TimelineClip[] => {
    const rate = compound.playbackRate && compound.playbackRate > 0 ? compound.playbackRate : 1;
    const windowStart = compound.trimBefore || 0;
    const windowEnd = windowStart + compound.durationFrames * rate;
    const out: TimelineClip[] = [];
    const copiedIds = new Map<string, string>();
    for (const child of sectionClips) {
      const childStart = child.startFrame;
      const childEnd = child.startFrame + child.durationFrames;
      const visibleStart = Math.max(childStart, windowStart);
      const visibleEnd = Math.min(childEnd, windowEnd);
      if (visibleEnd - visibleStart < 1) continue;
      const headCut = visibleStart - childStart;
      const childRate = child.playbackRate && child.playbackRate > 0 ? child.playbackRate : 1;
      const outputStart = Math.round(compound.startFrame + (visibleStart - windowStart) / rate);
      const outputEnd = Math.round(compound.startFrame + (visibleEnd - windowStart) / rate);
      if (outputEnd <= outputStart) continue;
      const trackId = ensureTrack(child.trackId, wantKind(child.kind));
      const next: TimelineClip = {
        ...child,
        id: uuid(),
        trackId,
        startFrame: outputStart,
        durationFrames: outputEnd - outputStart,
        trimBefore: (child.trimBefore || 0) + headCut * childRate,
        playbackRate: childRate * rate,
        volume: (child.volume ?? 1) * (compound.volume ?? 1),
        scale: (child.scale ?? 1) * (compound.scale ?? 1),
        posX: (compound.posX ?? 0) + (child.posX ?? 0) * (compound.scale ?? 1),
        posY: (compound.posY ?? 0) + (child.posY ?? 0) * (compound.scale ?? 1),
      };
      if (compound.effects?.length) {
        next.effects = [...(child.effects || []), ...compound.effects];
      }
      if (compound.mask && !child.mask) next.mask = compound.mask;
      out.push(next);
      copiedIds.set(child.id, next.id);
    }
    for (const transition of sectionTransitions) {
      const cut = sectionClips.find((c) => c.id === transition.toClipId)?.startFrame;
      if (cut === undefined || cut - transition.durationFrames / 2 < windowStart ||
        cut + transition.durationFrames / 2 > windowEnd) continue;
      const fromClipId = copiedIds.get(transition.fromClipId);
      const toClipId = copiedIds.get(transition.toClipId);
      if (fromClipId && toClipId) addedTransitions.push({ ...transition, id: uuid(), fromClipId, toClipId,
        durationFrames: Math.max(2, Math.round(transition.durationFrames / rate / 2) * 2) });
    }
    return out;
  };

  const nextClips = clips.flatMap((c) =>
    c.kind === 'compound' && c.sequenceId === sectionId ? expand(c) : [c],
  );
  return { clips: nextClips, tracks: nextTracks, transitions: addedTransitions, changed: true };
}

function linkKeyForAsset(assetId?: string) {
  return assetId ? `link-${assetId}` : undefined;
}

/** Base px/frame used by the timeline; keep in step with Timeline.tsx. */
const SNAP_PX_PER_FRAME_BASE = 4;
/** Sticky edge pull while dragging clips - generous, zoom-invariant in screen pixels. */
const CLIP_SNAP_PX = 14;

/**
 * Edge-to-edge magnet for a drag. Only abuts (join at a cut) - never start-to-start
 * or end-to-end, which felt like soft overlap instead of a snap join. Multi-select
 * passes leftPad/rightExtent so the whole group snaps as one unit. Returns the
 * guide frame (the cut we stuck to) for the timeline snap line.
 */
function snapStartFrame(
  raw: number,
  moving: TimelineClip,
  clips: TimelineClip[],
  threshold: number,
  opts: {
    excludeIds: Set<string>;
    /** How far left of moving.start the drag group extends (frames). */
    leftPad: number;
    /** From moving.start to the group's right edge (frames). */
    rightExtent: number;
    playhead?: number;
  },
): { start: number; guide: number | null } {
  let best = Math.max(0, Math.round(raw));
  let bestDist = threshold + 1;
  let guide: number | null = null;

  const consider = (candidateRaw: number, guideFrame: number) => {
    const candidate = Math.round(candidateRaw);
    if (candidate < 0) return;
    const dist = Math.abs(candidate - raw);
    if (dist <= threshold && dist < bestDist) {
      bestDist = dist;
      best = candidate;
      guide = guideFrame;
    }
  };

  // Timeline origin.
  consider(opts.leftPad, 0);

  // Optional playhead abut (group left or right edge).
  if (typeof opts.playhead === 'number') {
    const ph = Math.round(opts.playhead);
    consider(ph + opts.leftPad, ph);
    consider(ph - opts.rightExtent, ph);
  }

  for (const other of clips) {
    if (opts.excludeIds.has(other.id)) continue;
    // Same-track neighbors only - video and audio each snap on their own row.
    if (other.trackId !== moving.trackId) continue;
    const start = other.startFrame;
    const end = other.startFrame + other.durationFrames;
    // Abut only: group left  ->  other end, group right  ->  other start.
    consider(end + opts.leftPad, end);
    consider(start - opts.rightExtent, start);
  }

  if (bestDist > threshold) {
    return { start: Math.max(0, Math.round(raw)), guide: null };
  }
  return { start: best, guide };
}

function dividerFramesOnTrack(dividers: TrackDivider[] | undefined, trackId: string): number[] {
  if (!dividers?.length) return [];
  const frames = new Set<number>();
  for (const d of dividers) {
    if (d.trackId !== trackId) continue;
    const frame = Math.round(d.frame);
    if (Number.isFinite(frame) && frame >= 0) frames.add(frame);
  }
  return [...frames].sort((a, b) => a - b);
}

/** First pin on this row strictly after `afterFrame`. */
export function firstDividerAfterFrame(
  dividers: TrackDivider[] | undefined,
  trackId: string,
  afterFrame: number,
): number | null {
  let pin: number | null = null;
  for (const frame of dividerFramesOnTrack(dividers, trackId)) {
    if (frame > afterFrame && (pin == null || frame < pin)) pin = frame;
  }
  return pin;
}

export function normalizeTrackDividers(raw: unknown): TrackDivider[] {
  if (!Array.isArray(raw)) return [];
  const out: TrackDivider[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const d = item as Partial<TrackDivider>;
    const id = String(d.id || '').trim();
    const trackId = String(d.trackId || '').trim();
    const frame = Math.round(Number(d.frame));
    if (!id || !trackId || !Number.isFinite(frame) || frame < 0) continue;
    const key = `${trackId}:${frame}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ id, trackId, frame });
  }
  return out;
}

function packTrack(
  clips: TimelineClip[],
  trackId: string,
  dividers: TrackDivider[] = [],
): TimelineClip[] {
  const pins = dividerFramesOnTrack(dividers, trackId);
  const onTrack = clips
    .filter((c) => c.trackId === trackId)
    .sort((a, b) => a.startFrame - b.startFrame || a.id.localeCompare(b.id));
  if (!onTrack.length) return clips;
  // Keep the first clip where it is. Overlay rows (V2+) often start later
  // than V1; packing from 0 yanked the whole channel to the timeline start.
  let cursor = onTrack[0].startFrame;
  let pinIndex = 0;
  const packed = new Map<string, number>();
  let moved = false;
  for (const c of onTrack) {
    while (pinIndex < pins.length && c.startFrame >= pins[pinIndex]) {
      cursor = Math.max(cursor, pins[pinIndex]);
      pinIndex += 1;
    }
    packed.set(c.id, cursor);
    if (cursor !== c.startFrame) moved = true;
    cursor += c.durationFrames;
  }
  if (!moved) return clips;
  return clips.map((c) => {
    const start = packed.get(c.id);
    if (start === undefined || start === c.startFrame) return c;
    return { ...c, startFrame: start };
  });
}

/** Magnet paste: make room on each destination track instead of dropping on top. */
function rippleExistingForInsert(
  clips: TimelineClip[],
  incoming: TimelineClip[],
  pasteAt: number,
): TimelineClip[] {
  if (!incoming.length) return clips;
  const spanByTrack = new Map<string, number>();
  for (const c of incoming) {
    const span = Math.max(0, c.startFrame + c.durationFrames - pasteAt);
    spanByTrack.set(c.trackId, Math.max(spanByTrack.get(c.trackId) || 0, span));
  }
  let changed = false;
  const next = clips.map((c) => {
    const span = spanByTrack.get(c.trackId);
    if (!span || c.startFrame < pasteAt) return c;
    changed = true;
    return { ...c, startFrame: c.startFrame + span };
  });
  return changed ? next : clips;
}

/** Push later clips right just enough to clear overlaps. Never move anyone left. */
function resolveTrackOverlaps(clips: TimelineClip[], trackId: string): TimelineClip[] {
  const onTrack = clips
    .filter((c) => c.trackId === trackId)
    .sort((a, b) => a.startFrame - b.startFrame || a.id.localeCompare(b.id));
  let cursor = Number.NEGATIVE_INFINITY;
  const shifted = new Map<string, number>();
  for (const c of onTrack) {
    const start = c.startFrame < cursor ? cursor : c.startFrame;
    if (start !== c.startFrame) shifted.set(c.id, start);
    cursor = start + c.durationFrames;
  }
  if (!shifted.size) return clips;
  return clips.map((c) => {
    const start = shifted.get(c.id);
    return start === undefined ? c : { ...c, startFrame: start };
  });
}

/** Magnet ripple: later clips on this row follow a duration change. Earlier clips stay. */
function rippleClipsAfter(
  clips: TimelineClip[],
  trackId: string,
  afterFrame: number,
  delta: number,
  ignoreId?: string,
): TimelineClip[] {
  if (!delta) return clips;
  return clips.map((c) => {
    if (ignoreId && c.id === ignoreId) return c;
    if (c.trackId !== trackId || c.startFrame < afterFrame) return c;
    return { ...c, startFrame: Math.max(0, c.startFrame + delta) };
  });
}

/** Empty span between two consecutive clips on the same track. */
export type TrackGap = {
  trackId: string;
  startFrame: number;
  endFrame: number;
  /** Empty for a leading gap (timeline start -> first clip). */
  leftClipId: string;
  rightClipId: string;
};

/** Audio always. Video too - magnet packs on edit, but a leftover hole must stay closable. */
export function trackShowsGapFill(track: Track, magnet: boolean): boolean {
  if (track.locked) return false;
  void magnet;
  if (track.kind === 'audio' || track.kind === 'video') return true;
  return false;
}

export function listTrackGaps(clips: TimelineClip[], trackId: string): TrackGap[] {
  const onTrack = clips
    .filter((c) => c.trackId === trackId)
    .sort((a, b) => a.startFrame - b.startFrame || a.id.localeCompare(b.id));
  const gaps: TrackGap[] = [];
  // Leading hole before the first clip (same close/cross UI as mid-track gaps).
  if (onTrack.length > 0 && onTrack[0].startFrame > 0) {
    gaps.push({
      trackId,
      startFrame: 0,
      endFrame: onTrack[0].startFrame,
      leftClipId: '',
      rightClipId: onTrack[0].id,
    });
  }
  for (let i = 0; i < onTrack.length - 1; i++) {
    const left = onTrack[i];
    const right = onTrack[i + 1];
    const startFrame = left.startFrame + left.durationFrames;
    const endFrame = right.startFrame;
    if (endFrame > startFrame) {
      gaps.push({
        trackId,
        startFrame,
        endFrame,
        leftClipId: left.id,
        rightClipId: right.id,
      });
    }
  }
  return gaps;
}

function closeGapInClips(
  clips: TimelineClip[],
  trackId: string,
  startFrame: number,
  endFrame: number,
  dividers: TrackDivider[] = [],
  adjacentOnly = false,
): TimelineClip[] | null {
  const shift = Math.round(endFrame - startFrame);
  if (shift <= 0) return null;
  const hit = listTrackGaps(clips, trackId).find(
    (g) => g.startFrame === startFrame && g.endFrame === endFrame,
  );
  if (!hit) return null;
  const pin = firstDividerAfterFrame(dividers, trackId, startFrame);
  const adjacentIds = adjacentOnly ? new Set<string>() : null;
  if (adjacentIds) {
    // Move the run touching the gap's right edge. Another gap starts a
    // separate audio island, even when it is only one frame wide.
    let runEnd = endFrame;
    const onTrack = clips
      .filter((c) => c.trackId === trackId && c.startFrame >= endFrame)
      .sort((a, b) => a.startFrame - b.startFrame || a.id.localeCompare(b.id));
    for (const c of onTrack) {
      if (c.startFrame > runEnd || (pin != null && c.startFrame >= pin)) break;
      adjacentIds.add(c.id);
      runEnd = Math.max(runEnd, c.startFrame + c.durationFrames);
    }
  }
  let changed = false;
  const next = clips.map((c) => {
    if (c.trackId !== trackId || c.startFrame < endFrame) return c;
    if (pin != null && c.startFrame >= pin) return c;
    if (adjacentIds && !adjacentIds.has(c.id)) return c;
    changed = true;
    return { ...c, startFrame: c.startFrame - shift };
  });
  return changed ? next : null;
}

function isMagnetRippleKind(kind: ClipKind): boolean {
  return kind === 'video' || kind === 'image' || kind === 'compound';
}

/**
 * Magnet delete closes only the holes left by removed picture clips.
 *
 * Earlier clips keep their start times - including a leading gap or a first
 * section that does not sit at frame 0. Later clips on that row shift left by
 * the deleted duration in front of them. Packing the whole track from 0 would
 * yank previous sections when the last one is removed.
 */
/** Merge clip spans into sorted, coalesced [start, end) ranges. */
function mergeClipTimeRanges(clips: TimelineClip[]): Array<{ start: number; end: number }> {
  const sorted = clips
    .slice()
    .sort((a, b) => a.startFrame - b.startFrame || a.id.localeCompare(b.id));
  const ranges: Array<{ start: number; end: number }> = [];
  for (const c of sorted) {
    const start = c.startFrame;
    const end = c.startFrame + c.durationFrames;
    const last = ranges[ranges.length - 1];
    if (last && start <= last.end) last.end = Math.max(last.end, end);
    else ranges.push({ start, end });
  }
  return ranges;
}

/**
 * Close holes on one track from arbitrary time ranges (not necessarily clips
 * that lived on that track). Used so magnet delete can ripple audio/text by
 * the same picture spans without re-spilling channels.
 */
function rippleCloseTimeRangesOnTrack(
  remaining: TimelineClip[],
  ranges: Array<{ start: number; end: number }>,
  trackId: string,
  dividers: TrackDivider[] = [],
  adjacentOnly = false,
): TimelineClip[] {
  if (!ranges.length) return remaining;
  let next = remaining;
  for (let i = ranges.length - 1; i >= 0; i--) {
    const { start, end } = ranges[i];
    const shift = Math.round(end - start);
    if (shift <= 0) continue;
    const pin = firstDividerAfterFrame(dividers, trackId, start);
    const adjacentIds = adjacentOnly ? new Set<string>() : null;
    if (adjacentIds) {
      let runEnd = end;
      const onTrack = next
        .filter((c) => c.trackId === trackId && c.startFrame >= end)
        .sort((a, b) => a.startFrame - b.startFrame || a.id.localeCompare(b.id));
      for (const c of onTrack) {
        if (c.startFrame > runEnd || (pin != null && c.startFrame >= pin)) break;
        adjacentIds.add(c.id);
        runEnd = Math.max(runEnd, c.startFrame + c.durationFrames);
      }
    }
    next = next.map((c) => {
      if (c.trackId !== trackId || c.startFrame < end) return c;
      if (pin != null && c.startFrame >= pin) return c;
      if (adjacentIds && !adjacentIds.has(c.id)) return c;
      return { ...c, startFrame: Math.max(0, c.startFrame - shift) };
    });
  }
  return next;
}

function rippleCloseDeletedOnTrack(
  remaining: TimelineClip[],
  deleted: TimelineClip[],
  trackId: string,
  dividers: TrackDivider[] = [],
  adjacentOnly = false,
): TimelineClip[] {
  const gone = deleted.filter((c) => c.trackId === trackId);
  if (!gone.length) return remaining;
  return rippleCloseTimeRangesOnTrack(remaining, mergeClipTimeRanges(gone), trackId, dividers, adjacentOnly);
}

/** True when a track has any gap or overlap between clips in start order. */
function trackHasGapsOrOverlaps(clips: TimelineClip[], trackId: string): boolean {
  const onTrack = clips
    .filter((c) => c.trackId === trackId)
    .sort((a, b) => a.startFrame - b.startFrame || a.id.localeCompare(b.id));
  let cursor = 0;
  for (const c of onTrack) {
    if (c.startFrame !== cursor) return true;
    cursor += c.durationFrames;
  }
  return false;
}

function sameTrackNeighbor(
  clips: TimelineClip[],
  clip: TimelineClip,
  side: 'prev' | 'next',
): TimelineClip | null {
  const row = clips
    .filter((c) => c.trackId === clip.trackId)
    .sort((a, b) => a.startFrame - b.startFrame || a.id.localeCompare(b.id));
  const i = row.findIndex((c) => c.id === clip.id);
  if (i < 0) return null;
  return side === 'prev' ? row[i - 1] || null : row[i + 1] || null;
}

function clipGroupHasLocked(
  ids: Set<string>,
  clips: TimelineClip[],
  tracks: Track[],
): boolean {
  return clips.some((c) => ids.has(c.id) && tracks.some((t) => t.id === c.trackId && t.locked));
}

/**
 * Magnet ON packs every video row so picture clips abut. packTrack keeps the
 * first clip on that row where it is (overlay B-roll is not yanked to frame 0).
 * Audio is never force-packed.
 * Relink ON: audio/text follow picture clips whose start actually moved.
 * Ship marker kept alive as runtime string below.
 */
export const MAGNET_CONTINUOUS_MARKER = '__magnet_continuous_video__';

/** Bottom-most video row after Premiere-style stacking - V1 / WorldGen, not V2. */
function aRollVideoTrackId(tracks: Track[]): string | null {
  const video = orderTracks(
    tracks.filter((t) => t.kind === 'video' && !isChapterLabelTrack(t)),
  );
  return video.length ? video[video.length - 1]!.id : null;
}

function packMagnetVideoTrack(
  clips: TimelineClip[],
  tracks: Track[],
  trackId: string,
  dividers: TrackDivider[] = [],
  globalMagnet = true,
): TimelineClip[] {
  // Pack when this row's effective magnet is on. packTrack keeps the first
  // clip's start (no yank to frame 0), so overlay B-roll mid-timeline stays
  // put - only holes between neighbours close.
  const track = tracks.find((t) => t.id === trackId);
  if (!track || track.kind !== 'video') return clips;
  // Per-row override: force off skips; force on packs even when global is off.
  if (!trackMagnet(globalMagnet, tracks, trackId)) return clips;
  return packTrack(clips, trackId, dividers);
}

/**
 * Magnet for one row. Undefined on the track follows the global switch;
 * true forces this row on (even when global is off); false forces it off
 * (even when global is on).
 */
export function trackMagnet(magnet: boolean, tracks: Track[], trackId: string | undefined | null): boolean {
  if (!trackId) return magnet;
  const row = tracks.find((t) => t.id === trackId);
  if (!row) return magnet;
  if (row.magnet === false) return false;
  if (row.magnet === true) return true;
  return magnet;
}

/**
 * Map non-video clips onto the video timeline after picture start times change
 * (magnet pack / fit). Displacement at time t is the delta of the last video
 * clip whose original start is <= t.
 */
function followVideoDisplacement(
  before: TimelineClip[],
  after: TimelineClip[],
  tracks: Track[],
  opts?: {
    /** Remap only these clips (others are returned untouched). */
    onlyIds?: Set<string>;
    /** Never remap these clips. */
    skipIds?: Set<string>;
    /** Picture that must not steer anyone's displacement (the dragged clip). */
    ignoreVideoIds?: Set<string>;
  },
): TimelineClip[] {
  if (RELINK_FOLLOW_VIDEO_MARKER.length < 0) return after;
  // Follow every video row's picture moves (V1 and overlays). Matching is by
  // linkId / syncGroup first, then by overlap, so packing V2 after a layer
  // move still pulls its audio along. Gap fallback stays A-roll-only so a
  // lone B-roll resize does not shove every take after its start.
  const aRollId = aRollVideoTrackId(tracks);
  const videoTrackIds = new Set(
    tracks.filter((t) => t.kind === 'video' && !isChapterLabelTrack(t)).map((t) => t.id),
  );
  const ignoreVideo = opts?.ignoreVideoIds;
  const beforeVideo = before
    .filter((c) => videoTrackIds.has(c.trackId) && !ignoreVideo?.has(c.id))
    .slice()
    .sort((a, b) => a.startFrame - b.startFrame || a.id.localeCompare(b.id));
  if (!beforeVideo.length) return after;
  const afterById = new Map(after.filter((c) => videoTrackIds.has(c.trackId)).map((c) => [c.id, c]));
  const beforeById = new Map(before.map((c) => [c.id, c]));

  const deltas: Array<{ start: number; delta: number; trackId: string; id: string }> = [];
  for (const v of beforeVideo) {
    const nv = afterById.get(v.id);
    if (!nv) continue;
    const delta = nv.startFrame - v.startFrame;
    if (delta) deltas.push({ start: v.startFrame, delta, trackId: v.trackId, id: v.id });
  }
  if (!deltas.length) return after;

  const aRollDeltas = deltas.filter((d) => d.trackId === aRollId);
  const displacementAt = (t: number) => {
    let bestDelta = 0;
    let bestStart = -Infinity;
    for (const d of aRollDeltas) {
      if (d.start <= t && d.start >= bestStart) {
        bestStart = d.start;
        bestDelta = d.delta;
      }
    }
    return bestDelta;
  };

  const deltaByVideoId = new Map<string, number>();
  for (const v of beforeVideo) {
    const nv = afterById.get(v.id);
    deltaByVideoId.set(v.id, nv ? nv.startFrame - v.startFrame : 0);
  }
  const isPicture = (c: TimelineClip) =>
    c.kind === 'video' || c.kind === 'image' || c.kind === 'compound';
  const displacementFor = (clip: TimelineClip) => {
    if (clip.linkId) {
      const linked = beforeVideo.find((v) => isPicture(v) && v.linkId === clip.linkId);
      if (linked) return deltaByVideoId.get(linked.id) ?? 0;
    }
    if (clip.syncGroupId) {
      const linked = beforeVideo.find((v) => isPicture(v) && v.syncGroupId === clip.syncGroupId);
      if (linked) return deltaByVideoId.get(linked.id) ?? 0;
    }
    const start = clip.startFrame;
    const end = start + clip.durationFrames;
    let best: TimelineClip | null = null;
    let bestOverlap = 0;
    for (const v of beforeVideo) {
      const overlap = Math.min(end, v.startFrame + v.durationFrames) - Math.max(start, v.startFrame);
      if (overlap > bestOverlap) {
        bestOverlap = overlap;
        best = v;
      }
    }
    // Nothing above it (a take sitting in a gap): fall back to A-roll only.
    return best ? deltaByVideoId.get(best.id) ?? 0 : displacementAt(start);
  };

  const allVideoIds = videoTrackIds;
  let changed = false;
  const next = after.map((c) => {
    // Never slide picture (any V row) - only audio/text follow picture.
    if (allVideoIds.has(c.trackId) || c.kind === 'video' || c.kind === 'image' || c.kind === 'compound') {
      return c;
    }
    if (opts?.onlyIds && !opts.onlyIds.has(c.id)) return c;
    if (opts?.skipIds?.has(c.id)) return c;
    const origin = beforeById.get(c.id) || c;
    const ns = Math.max(0, origin.startFrame + displacementFor(origin));
    if (ns === c.startFrame) return c;
    changed = true;
    return { ...c, startFrame: ns };
  });
  return changed ? next : after;
}

/**
 * Relink shift, then spill same-track audio overlaps onto a free A-track.
 *
 * Keep each take's Relink timing (do not slide/flip it on the same row to dodge
 * a neighbour). If that time is busy on its A lane, move only the displaced
 * take onto the next free A channel (spawn one if needed). Unmoved takes keep
 * their channel so leftover left-side stacks are not re-spilled.
 */
function relinkFollowWithAudioSpill(
  before: TimelineClip[],
  after: TimelineClip[],
  tracks: Track[],
): { tracks: Track[]; clips: TimelineClip[] } {
  const shifted = followVideoDisplacement(before, after, tracks);
  const moved = shiftedClipIds(before, shifted);
  // No timing change: leave every audio clip on the channel it already has.
  if (!moved.size) return { tracks, clips: shifted };
  return ensureAudioNoSameTrackOverlap(tracks, shifted, moved);
}

function packVideoTracks(
  clips: TimelineClip[],
  tracks: Track[],
  relink = false,
  dividers: TrackDivider[] = [],
  globalMagnet = true,
): { clips: TimelineClip[]; tracks: Track[] } {
  // Keep ship marker string in the production bundle (never taken).
  if (MAGNET_CONTINUOUS_MARKER.length < 0) return { clips, tracks };
  const before = clips;
  let next = clips;
  let packed = false;
  for (const t of tracks) {
    if (t.kind !== 'video') continue;
    if (isChapterLabelTrack(t)) continue;
    if (!trackMagnet(globalMagnet, tracks, t.id)) continue;
    const resolved = packMagnetVideoTrack(next, tracks, t.id, dividers, globalMagnet);
    if (resolved === next) continue;
    next = resolved;
    packed = true;
  }
  if (relink && packed) return relinkFollowWithAudioSpill(before, next, tracks);
  return { clips: next, tracks };
}

function packSequenceTimeline(seq: Sequence, relink: boolean): Sequence {
  const tracks = Array.isArray(seq.tracks) && seq.tracks.length ? seq.tracks : [];
  const clips = seq.clips || [];
  if (!tracks.length || !clips.length) return seq;
  const packed = packVideoTracks(clips, tracks, relink, normalizeTrackDividers(seq.dividers));
  if (packed.clips === clips && packed.tracks === tracks) return seq;
  return { ...seq, clips: packed.clips, tracks: packed.tracks };
}

/**
 * Magnet ON: close A-roll overlaps/gaps on parked timelines. Skip `skipId` so
 * the live open timeline is not packed from a stale parked copy.
 */
export function packSequencesForMagnet(
  sequences: Sequence[],
  relink: boolean,
  skipId?: string,
): Sequence[] {
  let changed = false;
  const next = sequences.map((seq) => {
    if (skipId && seq.id === skipId) return seq;
    const packed = packSequenceTimeline(seq, relink);
    if (packed !== seq) changed = true;
    return packed;
  });
  return changed ? next : sequences;
}

function sequenceHasHolderFor(seq: Sequence, seqId: string): boolean {
  return (seq.clips || []).some((c) => c.kind === 'compound' && c.sequenceId === seqId);
}

/**
 * After editing inside a section: park the live clips, grow/shrink its
 * compound on Main, and with magnet on pack that parent so later picture
 * and narration move instead of sitting under the longer section.
 */
function sequencesAfterSectionEdit(state: {
  sequences: Sequence[];
  activeSequenceId: string;
  tracks: Track[];
  clips: TimelineClip[];
  transitions: Transition[];
  dividers: TrackDivider[];
  magnet: boolean;
  relink: boolean;
}): Sequence[] {
  const { sequences, activeSequenceId } = state;
  if (
    !sequences.some((seq) => seq.id !== activeSequenceId && sequenceHasHolderFor(seq, activeSequenceId))
  ) {
    return sequences;
  }
  let parked = sequences.map((seq) =>
    seq.id === activeSequenceId ? parkLiveSequence(seq, state) : seq,
  );
  const synced = syncSectionHolders(parked, activeSequenceId, state.clips);
  const holderResized = synced.some((seq, index) => seq !== parked[index]);
  parked = synced;
  if (state.magnet && holderResized) {
    parked = packSequencesForMagnet(parked, state.relink, activeSequenceId);
  }
  return parked;
}

/** Live drag / media-drop: never cut mid-clip; show reflow before release. */
export const LIVE_DRAG_PREVIEW_NOCUT_MARKER = '__live_drag_preview_nocut__';

/** Clip drag shows the magnet/relink landing while the pointer is still down. */
export const LIVE_DRAG_SLOT_PREVIEW_MARKER = '__live_drag_slot_preview__';

export type ClipMoveGhost = {
  id: string;
  trackId: string;
  startFrame: number;
  durationFrames: number;
  name: string;
  color?: string;
  kind: ClipKind;
};

/** Snapshot of clips at the start of a timeline move gesture (live reflow base). */
let clipMoveOrigin: TimelineClip[] | null = null;
let lastClipMoveInput: { clipId: string; startFrame: number; trackId?: string } | null = null;
/** Clip timing when the current trim gesture began (in-point trims move keys on release). */
let clipResizeOrigin: {
  headTrim: boolean;
  clips: Map<string, { startFrame: number; durationFrames: number; trimBefore: number; playbackRate?: number }>;
} | null = null;

/**
 * An in-point trim moves a clip's first frame along its source. Its keys
 * follow once per gesture (on release, or when the gesture is abandoned) so
 * the motion stays on the same picture. Out-point trims leave keys alone.
 */
function settleResizeKeys(
  get: () => { clips: TimelineClip[] },
  set: (patch: { clips: TimelineClip[] }) => void,
) {
  const origin = clipResizeOrigin;
  clipResizeOrigin = null;
  if (!origin?.headTrim) return;
  let changed = false;
  const clips = get().clips.map((c) => {
    const was = origin.clips.get(c.id);
    if (!was || !c.keyframes?.length) return c;
    if (was.trimBefore === (c.trimBefore || 0) && was.durationFrames === c.durationFrames) return c;
    const hasSource = c.kind === 'video' || c.kind === 'audio' || c.kind === 'compound';
    const offset = headTrimKeyShift(was, c, hasSource);
    if (!offset) return c;
    changed = true;
    return { ...c, keyframes: shiftKeyframes(c.keyframes, offset) };
  });
  if (changed) set({ clips });
}

/**
 * Never place a clip so it cuts through another clip's interior.
 * If the proposed span overlaps an existing clip, snap to insert BEFORE or
 * AFTER that clip (nearest edge to probeFrame). Durations are never changed.
 * Empty gaps remain valid when magnet is off.
 */
function resolveNonCuttingInsert(
  rawStart: number,
  durationFrames: number,
  trackId: string,
  clips: TimelineClip[],
  excludeIds: Set<string>,
  opts?: {
    leftPad?: number;
    rightExtent?: number;
    probeFrame?: number;
    magnet?: boolean;
  },
): { start: number; guide: number | null } {
  // Keep ship marker alive in the production bundle.
  if (LIVE_DRAG_PREVIEW_NOCUT_MARKER.length < 0) {
    return { start: Math.max(0, Math.round(rawStart)), guide: null };
  }
  const leftPad = opts?.leftPad ?? 0;
  const rightExtent = opts?.rightExtent ?? Math.max(1, Math.round(durationFrames));
  const magnet = opts?.magnet !== false;
  let start = Math.max(leftPad, Math.round(rawStart));
  const others = clips.filter((c) => c.trackId === trackId && !excludeIds.has(c.id));
  let guide: number | null = null;

  for (let iter = 0; iter < 12; iter++) {
    const gStart = start - leftPad;
    const gEnd = start + rightExtent;
    const overlapping = others.filter((c) => {
      const s0 = c.startFrame;
      const e0 = c.startFrame + c.durationFrames;
      return s0 < gEnd && e0 > gStart;
    });
    if (!overlapping.length) break;

    const probe =
      typeof opts?.probeFrame === 'number' ? opts.probeFrame : (gStart + gEnd) / 2;

    // Magnet: a clip whose left edge lands in empty space stays there and the
    // clips its tail reaches are pushed right. Snapping to the nearest cut is
    // for a drop INTO a clip's body - it sent the first clip, dropped back at
    // 0:00 in front of a shorter gap, to the next clip's start instead.
    if (magnet && !overlapping.some((c) => probe >= c.startFrame && probe < c.startFrame + c.durationFrames)) {
      break;
    }

    let target = overlapping[0]!;
    let bestScore = -1;
    for (const c of overlapping) {
      const s0 = c.startFrame;
      const e0 = c.startFrame + c.durationFrames;
      const contains = probe >= s0 && probe < e0;
      const overlap = Math.min(gEnd, e0) - Math.max(gStart, s0);
      const score = (contains ? 1e9 : 0) + overlap;
      if (score > bestScore) {
        bestScore = score;
        target = c;
      }
    }

    const tStart = target.startFrame;
    const tEnd = target.startFrame + target.durationFrames;
    const placeBefore = Math.abs(probe - tStart) <= Math.abs(probe - tEnd);

    if (magnet) {
      // Insert at the cut. Overlap with `target` is intentional - ripple/pack
      // pushes it as a whole. Do NOT keep iterating or we would bounce to after.
      start = Math.max(leftPad, placeBefore ? tStart + leftPad : tEnd + leftPad);
      guide = placeBefore ? tStart : tEnd;
      break;
    }

    // Magnet OFF: sit fully before/after without cutting through target.
    let next = placeBefore ? tStart - rightExtent : tEnd + leftPad;
    next = Math.max(leftPad, Math.round(next));
    guide = placeBefore ? tStart : tEnd;
    if (next === start) {
      next = Math.max(leftPad, tEnd + leftPad);
      guide = tEnd;
    }
    start = next;
  }

  return { start: Math.max(0, start), guide };
}

/** Ship-verify: magnet drag-to-replace carries the displaced clips' audio. */
export const MAGNET_REPLACE_RELINK_MARKER = '__magnet_replace_relink__';

function applyMoveReflow(
  clips: TimelineClip[],
  tracks: Track[],
  groupIds: Set<string>,
  magnet: boolean,
  delta: number,
  relink = false,
  dividers: TrackDivider[] = [],
  /**
   * Layout before the drag started. With it, audio outside the dragged group
   * follows the picture it sat under *before* the drop, not whatever the
   * dragged clip now covers.
   */
  origin?: TimelineClip[],
): TimelineClip[] {
  const before = clips;
  let next = clips;
  const groupClips = next.filter((c) => groupIds.has(c.id));
  const groupMovesPicture = groupClips.some((c) => {
    const kind = tracks.find((t) => t.id === c.trackId)?.kind;
    return kind === 'video' || c.kind === 'video' || c.kind === 'image' || c.kind === 'compound';
  });
  const rippleTracks = new Set(groupClips.map((c) => c.trackId));
  for (const tid of rippleTracks) {
    const track = tracks.find((t) => t.id === tid);
    // Audio never ripples: a dragged take landing on a busy span moves to a
    // free A-track instead of shoving the take already there (finishClipMove).
    // Relink ON + picture moved: audio timing comes from followVideoDisplacement.
    if (track?.kind === 'audio') continue;
    next = rippleTrackAfterMove(next, tid, groupIds, trackMagnet(magnet, tracks, tid), delta);
  }
  if (groupMovesPicture) {
    // Pack every video row whose effective magnet is on (global or force-on),
    // so a per-row override still closes holes when the global switch is off.
    const packIds = new Set(rippleTracks);
    for (const t of tracks) {
      if (t.kind === 'video' && !isChapterLabelTrack(t)) packIds.add(t.id);
    }
    for (const tid of packIds) {
      const kind = tracks.find((t) => t.id === tid)?.kind;
      if (kind !== 'video') continue;
      if (!trackMagnet(magnet, tracks, tid)) continue;
      next = packMagnetVideoTrack(next, tracks, tid, dividers, magnet);
    }
  }
  if (relink && groupMovesPicture) {
    // Clips-only return for live reflow; finishClipMove runs ensureAudioNoSameTrackOverlap.
    if (origin && MAGNET_REPLACE_RELINK_MARKER.length > 0) {
      // The dragged group already carries its own linked sound; it only
      // follows a later pack of its picture.
      next = followVideoDisplacement(before, next, tracks, { onlyIds: groupIds });
      // Everyone else follows the displacement of the picture they sat under
      // in the pre-drag layout. Measured against the already-moved layout,
      // the dragged clip - dropped onto B's slot - covered B's narration with
      // a zero delta, so that audio stayed put while B was pushed away.
      next = followVideoDisplacement(origin, next, tracks, { skipIds: groupIds, ignoreVideoIds: groupIds });
    } else {
      next = followVideoDisplacement(before, next, tracks);
    }
  }
  return next;
}


/**
 * Drop resolve for a clip drag (magnet / ripple-fit ON).
 *
 * INVARIANTS:
 * 1. After resolve with magnet on: no two clips on this track overlap in time.
 * 2. Never reverse relative order of non-dragged clips.
 * 3. Never left-pack / cascadeLeft the earlier chain (flip/scramble bug).
 * 4. Intersecting clips shift as a rigid block (relative spacing kept) to the
 *    RIGHT of the dragged group; then all non-dragged are placed in their
 *    *original* start order, pushing right only to clear collisions.
 *
 * Magnet OFF: free overlaps (no-op). Live drag may overlap; finishClipMove
 * resolves once on drop. delta unused (always push intersecting right).
 */
function rippleTrackAfterMove(
  clips: TimelineClip[],
  trackId: string,
  groupIds: Set<string>,
  magnet: boolean,
  _delta: number,
): TimelineClip[] {
  if (!magnet) return clips;

  const trackClips = clips
    .filter((c) => c.trackId === trackId)
    .sort((a, b) => a.startFrame - b.startFrame || a.id.localeCompare(b.id));
  const groupClips = trackClips.filter((c) => groupIds.has(c.id));
  if (!groupClips.length) return clips;

  const gStart = Math.min(...groupClips.map((c) => c.startFrame));
  const gEnd = Math.max(...groupClips.map((c) => c.startFrame + c.durationFrames));

  // Freeze original non-dragged order (pre-resolve) - never reverse this.
  const others = trackClips
    .filter((c) => !groupIds.has(c.id))
    .slice()
    .sort((a, b) => a.startFrame - b.startFrame || a.id.localeCompare(b.id));
  if (!others.length) return clips;

  const preferred = new Map(others.map((c) => [c.id, c.startFrame] as const));
  const intersecting = others.filter((c) => {
    const s0 = c.startFrame;
    const e0 = c.startFrame + c.durationFrames;
    return s0 < gEnd && e0 > gStart;
  });
  if (!intersecting.length) return clips;

  // Rigid block: preserve relative spacing; park entirely to the right of group.
  const blockStart = Math.min(...intersecting.map((c) => c.startFrame));
  const shiftBy = gEnd - blockStart;
  if (shiftBy !== 0) {
    for (const c of intersecting) {
      preferred.set(c.id, Math.max(0, c.startFrame + shiftBy));
    }
  }

  // Place non-dragged in original order; push right only (no left cascade).
  const nextStarts = new Map<string, number>();
  const placed: TimelineClip[] = [];
  for (const c of others) {
    let sPos = preferred.get(c.id)!;
    const dur = c.durationFrames;
    // Clear the dragged group.
    if (sPos < gEnd && sPos + dur > gStart) {
      sPos = gEnd;
    }
 // Clear previously placed non-dragged (original order no flip).
    for (const p of placed) {
      const ps = nextStarts.get(p.id)!;
      const pe = ps + p.durationFrames;
      if (sPos < pe && sPos + dur > ps) {
        sPos = pe;
      }
    }
    // Keep non-dragged start-order stable if a prior clip was pushed past us.
    if (placed.length) {
      const last = placed[placed.length - 1]!;
      const ls = nextStarts.get(last.id)!;
      if (sPos < ls) sPos = ls;
      const le = ls + last.durationFrames;
      if (sPos < le) sPos = le;
    }
    nextStarts.set(c.id, Math.max(0, sPos));
    placed.push(c);
  }

  return clips.map((c) => {
    if (c.trackId !== trackId || groupIds.has(c.id)) return c;
    const next = nextStarts.get(c.id);
    return next === undefined || next === c.startFrame ? c : { ...c, startFrame: next };
  });
}


export function idsInLinkedGroup(clip: TimelineClip, clips: TimelineClip[], relink: boolean): Set<string> {
  const ids = new Set<string>([clip.id]);
  if (!relink) return ids;
  if (clip.linkId) {
    clips.filter((c) => c.linkId === clip.linkId).forEach((c) => ids.add(c.id));
  } else if (clip.syncGroupId) {
    clips.filter((c) => c.syncGroupId === clip.syncGroupId).forEach((c) => ids.add(c.id));
  } else if (clip.assetId) {
    // Same media file: pair picture with its soundtrack even after one side
    // was trimmed (silence trim, slip, etc.). Overlap-or-abut keeps them glued.
    const clipIsPic = clip.kind === 'video' || clip.kind === 'image';
    const clipIsAudio = clip.kind === 'audio';
    const start = clip.startFrame;
    const end = start + clip.durationFrames;
    clips
      .filter((c) => {
        if (c.id === clip.id) return true;
        if (c.assetId !== clip.assetId) return false;
        const cIsPic = c.kind === 'video' || c.kind === 'image';
        const cIsAudio = c.kind === 'audio';
        if (!((clipIsPic && cIsAudio) || (clipIsAudio && cIsPic))) return false;
        const overlap =
          Math.min(end, c.startFrame + c.durationFrames) - Math.max(start, c.startFrame);
        return overlap > 0 || Math.abs(c.startFrame - start) <= 1;
      })
      .forEach((c) => ids.add(c.id));
  }
  return ids;
}

/** Movement also includes narration with its own source and independent trim.
 * Relink is picture -> sound: dragging video/image carries linked audio.
 * Dragging audio never moves the picture - VO timing edits must not shove the edit. */
export function idsInMoveGroup(clip: TimelineClip, clips: TimelineClip[], relink: boolean): Set<string> {
  const ids = idsInLinkedGroup(clip, clips, relink);
  if (!relink) return ids;
  const pending = clips.filter((c) => ids.has(c.id));
  for (let i = 0; i < pending.length; i++) {
    const member = pending[i];
    const linked = idsInLinkedGroup(member, clips, true);
    for (const candidate of clips) {
      if (ids.has(candidate.id)) continue;
      if (linked.has(candidate.id) || (member.syncGroupId && candidate.syncGroupId === member.syncGroupId)) {
        ids.add(candidate.id);
        pending.push(candidate);
      }
    }
  }
  if (clip.kind === 'audio') {
    for (const id of [...ids]) {
      const c = clips.find((x) => x.id === id);
      if (c && (c.kind === 'video' || c.kind === 'image' || c.kind === 'compound')) {
        ids.delete(id);
      }
    }
  }
  return ids;
}

/**
 * Drop transitions whose clips are gone, or whose two clips no longer touch.
 *
 * Deleting one side, dragging a clip away, or rippling a gap closed all leave
 * a transition pointing at a join that is not there any more; rendering one of
 * those would dissolve between a clip and empty space.
 */
export function pruneTransitions(
  transitions: Transition[],
  clips: TimelineClip[],
): Transition[] {
  if (!transitions.length) return transitions;
  const byId = new Map(clips.map((c) => [c.id, c]));
  const kept = transitions.filter((t) => {
    const from = byId.get(t.fromClipId);
    const to = byId.get(t.toClipId);
    if (!from || !to) return false;
    if (from.trackId !== to.trackId) return false;
    // Still adjacent? A frame of slack absorbs rounding from a drag.
    return Math.abs(from.startFrame + from.durationFrames - to.startFrame) <= 1;
  });
  return kept.length === transitions.length ? transitions : kept;
}

/** Shortest transition worth having, and the default a fresh drop gets. */
export const MIN_TRANSITION_FRAMES = 4;
export const DEFAULT_TRANSITION_FRAMES = 30;

/**
 * Longest transition this cut can carry, in frames.
 *
 * The transition is centred on the cut, so each side lends half of it. A clip
 * can only lend frames it actually has: the outgoing one needs unused source
 * *after* its out point, the incoming one needs source *before* its in point
 * (`trimBefore`). Neither may give up more than half its own length either, or
 * the transition would swallow the shot. Without this clamp a long dissolve on
 * a clip trimmed to the very start of its file would ask for frames that do
 * not exist and freeze on the first frame instead of dissolving.
 */
export function maxTransitionFrames(
  from: TimelineClip | undefined,
  to: TimelineClip | undefined,
  assets: MediaAsset[],
  sequences: Sequence[] = [],
): number {
  if (!from || !to) return 0;
  const fromRate = from.playbackRate || 1;
  const toRate = to.playbackRate || 1;

  // Compounds have no MediaAsset duration - use nested sequence length.
  const fromSource = clipSourceLengthFrames(from, assets, sequences);
  const usedAfter = from.trimBefore + from.durationFrames * fromRate;
  // Honest source handles only. Full-length compounds / stills report 0 here;
  // addTransition carves handles out of the clip bodies before applying.
  const tail = Number.isFinite(fromSource)
    ? Math.max(0, (fromSource - usedAfter) / fromRate)
    : Infinity;
  const head = to.trimBefore / toRate;

  const halves = Math.min(
    tail,
    head,
    from.durationFrames / 2,
    to.durationFrames / 2,
  );
  return Math.max(0, Math.floor(halves) * 2);
}

/**
 * When a cut has no source handles (full-length clips butted together), carve
 * them out of the clip bodies so a transition can land. Shortens the outgoing
 * from the right and pulls the incoming left while bumping trimBefore â€” the
 * join stays butt-closed and Composition can borrow the overlap.
 *
 * The incoming clip gives up the same `half` frames from its length as it
 * gives from its in point. Skipping that left it playing `half` frames past
 * the end of its own source and left a hole after it, and the next join on the
 * chain then found no tail to borrow, so every other section refused a drop.
 * The caller closes the resulting 2 x half hole by rippling what follows.
 */
function carveTransitionHandles(
  from: TimelineClip,
  to: TimelineClip,
  half: number,
): { from: TimelineClip; to: TimelineClip } | null {
  const h = Math.floor(half);
  if (h < 1) return null;
  if (from.durationFrames < h * 2 || to.durationFrames < h * 2) return null;
  const toRate = to.playbackRate || 1;
  const nextFrom: TimelineClip = {
    ...from,
    durationFrames: from.durationFrames - h,
  };
  const nextTo: TimelineClip = {
    ...to,
    startFrame: to.startFrame - h,
    durationFrames: to.durationFrames - h,
    trimBefore: to.trimBefore + Math.round(h * toRate),
  };
  // Keep them butt-joined at the new cut.
  const cut = nextFrom.startFrame + nextFrom.durationFrames;
  nextTo.startFrame = cut;
  return { from: nextFrom, to: nextTo };
}



/** A point in time we can return to. Assets are not versioned - importing media
 *  is not an edit, and re-importing on undo would be surprising. */
export interface HistoryEntry {
  label: string;
  tracks: Track[];
  /**
   * The media pool, versioned with the timeline.
   *
   * Removing a video from the media panel also removes the clips that used it,
   * so undo has to put both back. Assets were previously outside history, which
   * made that the one edit in the app you could not take back.
   */
  assets: MediaAsset[];
  /** Folder tree, versioned with assets so delete-folder undo restores both. */
  mediaFolders: MediaFolder[];
  clips: TimelineClip[];
  /** Versioned with the clips: a transition only means anything alongside the
   *  pair it joins, so undoing a split has to take its transitions back too. */
  transitions: Transition[];
  /** Per-track pins, versioned with the clips they hold in place. */
  dividers: TrackDivider[];
  /**
   * Every timeline/section in the project. Section create/delete and unwrap
   * change this list; without it, undo restored compound clips that pointed
   * at sequences that no longer existed (or left orphan section tabs).
   *
   * Absent on a step that only concerns its own timeline (an automation edit
   * merged into a section the user was not viewing): undoing it then leaves
   * every other timeline as it is now, instead of as it was back then.
   */
  sequences?: Sequence[];
  /**
   * Every timeline as the step left them, next to `sequences` as it found
   * them. Undo stacks are per timeline, so other timelines go on changing
   * after a step is made; undo and redo put back only the difference between
   * the two (see `sequencesForStep`), never this whole list. Filled in once
   * the edit that made the step has run (`settleHistoryStep`).
   */
  sequencesAfter?: Sequence[];
  selectedClipId: string | null;
  playhead: number;
}

const HISTORY_LIMIT = 100;

/** Undo stacks stay with the timeline they were made on. Switching tabs must not wipe a cut. */
const sequenceHistory = new Map<
  string,
  { past: HistoryEntry[]; future: HistoryEntry[]; lastHistoryLabel: string | null }
>();

function parkSequenceHistory(
  sequenceId: string,
  past: HistoryEntry[],
  future: HistoryEntry[],
  lastHistoryLabel: string | null,
) {
  sequenceHistory.set(sequenceId, { past, future, lastHistoryLabel });
}

function takeSequenceHistory(sequenceId: string): {
  past: HistoryEntry[];
  future: HistoryEntry[];
  lastHistoryLabel: string | null;
} {
  return sequenceHistory.get(sequenceId) || { past: [], future: [], lastHistoryLabel: null };
}

export function resetSequenceHistoryForTests() {
  sequenceHistory.clear();
  unsettledStep = null;
}

/** Every timeline, with the open one's live arrays in its entry: what an undo step records. */
function sequencesWithLive(state: {
  sequences: Sequence[];
  activeSequenceId: string;
  tracks: Track[];
  clips: TimelineClip[];
  transitions: Transition[];
  dividers: TrackDivider[];
}): Sequence[] {
  return state.sequences.map((seq) =>
    seq.id === state.activeSequenceId
      ? { ...seq, tracks: state.tracks, clips: state.clips, transitions: state.transitions, dividers: state.dividers }
      : seq,
  );
}

/** The newest undo step, until its `sequencesAfter` is recorded. */
let unsettledStep: HistoryEntry | null = null;

/**
 * Record how the newest undo step left the timelines. `commit` runs before
 * the edit it is for, so this waits until the edit is done: a microtask after
 * the commit, or the next history call (commit, undo, redo, switching or
 * adding a timeline) when that comes first.
 */
function settleHistoryStep() {
  const step = unsettledStep;
  if (!step) return;
  unsettledStep = null;
  step.sequencesAfter = sequencesWithLive(useProjectStore.getState());
}

const sameValue = (a: unknown, b: unknown) => a === b || JSON.stringify(a) === JSON.stringify(b);

/** Put `item` back into `list` next to the items it sat beside in `order`. */
function insertBeside<T extends { id: string }>(list: T[], order: T[], index: number, item: T) {
  for (let i = index - 1; i >= 0; i--) {
    const at = list.findIndex((x) => x.id === order[i].id);
    if (at >= 0) {
      list.splice(at + 1, 0, item);
      return;
    }
  }
  for (let i = index + 1; i < order.length; i++) {
    const at = list.findIndex((x) => x.id === order[i].id);
    if (at >= 0) {
      list.splice(at, 0, item);
      return;
    }
  }
  list.push(item);
}

/**
 * Take one step's change out of a list of clips (tracks, transitions...) that
 * has moved on since: what the step added goes, what it removed comes back,
 * and what it changed goes back to how it found it unless it changed again.
 */
function revertListChange<T extends { id: string }>(before: T[], after: T[], current: T[]): T[] {
  if (after === current) return before;
  if (after === before) return current;
  const was = new Map(before.map((item) => [item.id, item]));
  const left = new Map(after.map((item) => [item.id, item]));
  const now = new Set(current.map((item) => item.id));
  const next: T[] = [];
  for (const item of current) {
    const b = was.get(item.id);
    const a = left.get(item.id);
    if (a && !b) continue;
    next.push(a && b && sameValue(item, a) ? b : item);
  }
  before.forEach((item, index) => {
    if (!left.has(item.id) && !now.has(item.id)) insertBeside(next, before, index, item);
  });
  return next;
}

/** The fields of a timeline other than its contents, the step's change taken out the same way. */
function revertFieldChange(before: Sequence, after: Sequence, current: Sequence): Sequence {
  const next: Record<string, unknown> = { ...current };
  const was = before as unknown as Record<string, unknown>;
  const left = after as unknown as Record<string, unknown>;
  for (const key of new Set([...Object.keys(before), ...Object.keys(after), ...Object.keys(current)])) {
    if (key === 'id' || key === 'tracks' || key === 'clips' || key === 'transitions' || key === 'dividers') continue;
    if (!sameValue(next[key], left[key])) continue;
    if (was[key] === undefined) delete next[key];
    else next[key] = was[key];
  }
  return next as unknown as Sequence;
}

/** One timeline that is not the open one, with what a step did to it taken back. */
function revertSequenceChange(before: Sequence, after: Sequence, current: Sequence): Sequence {
  if (after === current) return before;
  if (after === before) return current;
  const clips = revertListChange(before.clips || [], after.clips || [], current.clips || []);
  return {
    ...revertFieldChange(before, after, current),
    tracks: revertListChange(before.tracks || [], after.tracks || [], current.tracks || []),
    clips,
    transitions: pruneTransitions(
      revertListChange(before.transitions || [], after.transitions || [], current.transitions || []),
      clips,
    ),
    dividers: revertListChange(before.dividers || [], after.dividers || [], current.dividers || []),
  };
}

/**
 * The timelines once `step` is undone (or redone) on the open one.
 *
 * The open timeline gets `live`, the step's own arrays. Every other timeline
 * keeps what it holds now apart from what the step itself did to it: one it
 * created goes, one it deleted comes back beside its old neighbours, an
 * order it changed is put back, and clips it changed there (a section's
 * holder, a pack, an unwrap) go back unless they were edited again since.
 * Edits made on other timelines' stacks after the step - or timelines made
 * since - are not the step's, so they stay.
 */
function sequencesForStep(
  current: Sequence[],
  activeId: string,
  step: HistoryEntry,
  live: { tracks: Track[]; clips: TimelineClip[]; transitions: Transition[]; dividers: TrackDivider[] },
): Sequence[] {
  const before = step.sequences;
  if (!before) return current;
  const after = step.sequencesAfter ?? before;
  const was = new Map(before.map((seq) => [seq.id, seq]));
  const left = new Map(after.map((seq) => [seq.id, seq]));
  const next: Sequence[] = [];
  for (const seq of current) {
    const b = was.get(seq.id);
    const a = left.get(seq.id);
    if (seq.id === activeId) {
      next.push({ ...(a && b ? revertFieldChange(b, a, seq) : seq), ...live });
      continue;
    }
    if (a && !b) continue;
    next.push(a && b ? revertSequenceChange(b, a, seq) : seq);
  }
  const now = new Set(next.map((seq) => seq.id));
  before.forEach((seq, index) => {
    if (!left.has(seq.id) && !now.has(seq.id)) insertBeside(next, before, index, seq);
  });
  // A step that reordered the tabs: the timelines it moved go back into the
  // slots they share, in the order it found them.
  const wasOrder = before.filter((seq) => left.has(seq.id)).map((seq) => seq.id);
  const leftOrder = after.filter((seq) => was.has(seq.id)).map((seq) => seq.id);
  if (wasOrder.some((id, i) => id !== leftOrder[i])) {
    const rank = new Map(wasOrder.map((id, i) => [id, i]));
    const moved = next.filter((seq) => rank.has(seq.id)).sort((x, y) => rank.get(x.id)! - rank.get(y.id)!);
    let i = 0;
    return next.map((seq) => (rank.has(seq.id) ? moved[i++] : seq));
  }
  return next;
}

type LiveArrays = { tracks: Track[]; clips: TimelineClip[]; transitions: Transition[]; dividers: TrackDivider[] };

/**
 * The open timeline's arrays once `step` is undone (or redone) on it, and
 * every timeline with them (`sequencesForStep`).
 *
 * A section holder is derived: it is as long as its section, untrimmed (see
 * `syncSectionHolders`). The step recorded it at the length its section had
 * back then, and sections have stacks of their own, so a section edited since
 * would come back too short or too long on its parent until it was entered
 * and left again. The holders are brought in step with the sections as they
 * are now, and with magnet on the timeline is packed around them the way
 * `switchSequence` packs it when a holder resized. That is not a step of its
 * own: it is part of the undo, and the `sequences` returned (which undo and
 * redo record for the opposite step) hold the same arrays.
 */
function restoreStep(
  state: LiveArrays & { sequences: Sequence[]; activeSequenceId: string; magnet: boolean; relink: boolean },
  step: HistoryEntry,
): { live: LiveArrays; sequences: Sequence[] } {
  const { sequences, activeSequenceId } = state;
  const fromStep: LiveArrays = {
    tracks: step.tracks ?? state.tracks,
    clips: step.clips,
    transitions: step.transitions ?? [],
    dividers: step.dividers ?? state.dividers,
  };
  const restored = sequencesForStep(sequences, activeSequenceId, step, fromStep);
  const held = new Set<string>();
  for (const c of fromStep.clips) if (c.kind === 'compound' && c.sequenceId) held.add(c.sequenceId);
  let clips = fromStep.clips;
  for (const seq of restored) {
    if (seq.id !== activeSequenceId && held.has(seq.id)) {
      clips = syncHolderClips(clips, seq.id, spanOfClips(seq.clips || []));
    }
  }
  if (clips === fromStep.clips) return { live: fromStep, sequences: restored };
  let tracks = fromStep.tracks;
  if (state.magnet) {
    const packed = packVideoTracks(clips, tracks, state.relink, fromStep.dividers);
    clips = packed.clips;
    tracks = packed.tracks;
  }
  const live = { ...fromStep, tracks, clips, transitions: pruneTransitions(fromStep.transitions, clips) };
  // Without `sequences` the step is the open timeline's alone and the list is
  // the one the store holds now, whose copy of the open timeline is not live.
  if (restored === sequences) return { live, sequences: restored };
  return {
    live,
    sequences: restored.map((seq) => (seq.id === activeSequenceId ? { ...seq, ...live } : seq)),
  };
}

/**
 * Timelines taken out of the open project on purpose since it was loaded: a
 * delete, or an undo/redo step that removes one. A save that is missing a
 * timeline the project had is only allowed for these (persist.ts keeps any
 * other, and the main process refuses the write). One that comes back is
 * protected again.
 */
const removedSequenceIds = new Set<string>();

/** Ids of the timelines removed on purpose since the open project was loaded. */
export function removedSequences(): ReadonlySet<string> {
  return removedSequenceIds;
}

/** Record what an undo/redo step did to the list of timelines. */
function noteSequenceListChange(before: Sequence[], after: Sequence[]) {
  if (before === after) return;
  const now = new Set(after.map((seq) => seq.id));
  for (const seq of before) if (!now.has(seq.id)) removedSequenceIds.add(seq.id);
  for (const id of now) removedSequenceIds.delete(id);
}

/**
 * Add an undo step to a timeline that is not the open one. Like `commit`, it
 * ends that timeline's redo. The open timeline's stack lives in the store
 * (`past`/`future`); use `commit` there.
 */
export function pushParkedSequenceHistory(sequenceId: string, entry: HistoryEntry) {
  const hist = takeSequenceHistory(sequenceId);
  sequenceHistory.set(sequenceId, {
    past: [...hist.past, entry].slice(-HISTORY_LIMIT),
    future: [],
    lastHistoryLabel: entry.label,
  });
}

/** Rewrite the undo/redo steps of every timeline that is not the open one. */
export function mapParkedSequenceHistory(
  fn: (entry: HistoryEntry, sequenceId: string) => HistoryEntry,
) {
  for (const [id, hist] of sequenceHistory) {
    sequenceHistory.set(id, {
      ...hist,
      past: hist.past.map((entry) => fn(entry, id)),
      future: hist.future.map((entry) => fn(entry, id)),
    });
  }
}

/** The undo/redo steps parked for a timeline that is not the open one. */
export function parkedSequenceHistory(sequenceId: string): { past: HistoryEntry[]; future: HistoryEntry[] } {
  const hist = takeSequenceHistory(sequenceId);
  return { past: hist.past, future: hist.future };
}

const DEFAULT_ASSISTANT_GREETING =
  'Hi - I\'m CueTwin. Ask me about your project, request an edit, or use Polish to rewrite narration professionally. CueTwin (built-in) runs the bundled AI model on your computer.';

export function defaultAiMessages(): AIMessage[] {
  return [{ id: uuid(), role: 'assistant', content: DEFAULT_ASSISTANT_GREETING, timestamp: Date.now() }];
}

/** The part of the project worth writing to disk. */
export interface ProjectSnapshot {
  version: 1;
  savedAt: number;
  /** Display name for the project tab / window title. */
  name?: string;
  settings: ProjectSettings;
  assets: MediaAsset[];
  /** Absent in projects saved before media folders existed. */
  mediaFolders?: MediaFolder[];
  tracks: Track[];
  clips: TimelineClip[];
  /** Absent in projects saved before transitions existed. */
  transitions?: Transition[];
  /** Absent in projects saved before track dividers existed. */
  dividers?: TrackDivider[];
  /**
   * Every timeline in the project. Absent in projects saved before multiple
   * timelines existed - those hydrate as a single root sequence holding the
   * `tracks`/`clips` above.
   */
  sequences?: Sequence[];
  activeSequenceId?: string;
  playhead: number;
  zoom: number;
  magnet: boolean;
  relink: boolean;
  /** The conversation belongs to the project - reopening it restores the thread. */
  aiMessages?: AIMessage[];
  /**
   * Media the user removed from the bin with x. Files can stay on disk; these
   * keys stop crash-scan / Saving... finish from putting the card back.
   */
  dismissedMediaPaths?: string[];
  dismissedCaptureIds?: string[];
}

interface ProjectState {
  settings: ProjectSettings;
  assets: MediaAsset[];
  mediaFolders: MediaFolder[];
  /** Media-bin folder open in the library UI (null = root). Reset on hydrate. */
  selectedMediaFolderId: string | null;
  dismissedMediaPaths: string[];
  dismissedCaptureIds: string[];
  tracks: Track[];
  clips: TimelineClip[];
  transitions: Transition[];
  dividers: TrackDivider[];
  /**
   * Every timeline in the project, including the open one. The open
   * sequence's own arrays are stale by design - its live contents are the
   * top-level `tracks`/`clips`/`transitions` above.
   */
  sequences: Sequence[];
  activeSequenceId: string;
  /**
   * One-level undo for `removeSequence`, holding the full sequence plus where
   * it sat so restoring puts it back in the same spot. Deliberately not part
   * of the project snapshot - surviving a reopen would be surprising, and the
   * deleted timeline's contents live nowhere else once this is cleared.
   * `step` is the undo step the delete pushed, so restoring this way does not
   * leave a second copy of it on the stack.
   */
  lastDeletedSequence: { sequence: Sequence; index: number; step?: HistoryEntry } | null;
  past: HistoryEntry[];
  future: HistoryEntry[];
  lastHistoryLabel: string | null;
  /** Anchor of the selection - the clip shown in the inspector. */
  selectedClipId: string | null;
  /** Full selection. Always contains selectedClipId when non-empty. */
  selectedClipIds: string[];
  /** Selected transition band on the timeline (click to select, Del to remove). */
  selectedTransitionId: string | null;
  /**
   * Premiere-style internal clipboard for timeline clips (Ctrl+C/X/V).
   * Not the OS clipboard and not part of project history / disk snapshots.
   */
  clipClipboard: TimelineClip[];
  /** Copied clip id -> its channel lane (0 = V1/A1/T1) when copied, so paste keeps the stacking. */
  clipClipboardLanes: Record<string, number>;
  /** Source fps + referenced assets/sections, so a paste into another project converts. */
  clipClipboardMeta: ClipboardMeta | null;
  scrubbing: boolean;
  selectedAssetId: string | null;
  /** Full media-bin selection. Always contains selectedAssetId when non-empty. */
  selectedAssetIds: string[];
  /** Bump + asset id so MediaLibrary can navigate to a clip's source bin card. */
  mediaLocateAssetId: string | null;
  mediaLocateToken: number;
  playhead: number;
  isPlaying: boolean;
  zoom: number;
  /** Bumped when a timeline or project view is restored; the Timeline re-centres on the playhead. */
  viewRestoreToken: number;
  magnet: boolean;
  relink: boolean;
  /** Frame under the active magnet join guide while dragging; null when free. */
  snapGuideFrame: number | null;
  /**
   * Media -> timeline drag preview (ghost + neighbor reflow) before drop.
   * Null when not dragging from the media panel.
   */
  mediaDropPreview: {
    ghosts: Array<{
      key: string;
      trackId: string;
      startFrame: number;
      durationFrames: number;
      name: string;
      color?: string;
      kind: ClipKind;
    }>;
    previewClips: TimelineClip[];
  } | null;
  /**
   * Timeline clip drag: ghosts follow the pointer; `clips` already hold the
   * magnet/relink landing so the slot is visible before mouse-up.
   */
  clipMovePreview: { ghosts: ClipMoveGhost[] } | null;
  aiMessages: AIMessage[];
  aiListening: boolean;
  exportJob: ExportJob;
  setAspect: (aspect: AspectPreset) => void;
  setResolution: (resolution: ResolutionPreset) => void;
  /** Change the timeline rate, converting every frame position in the project. */
  setFps: (fps: number, opts?: { manual?: boolean }) => void;
  setPlan: (plan: PlanTier) => void;
  importAssets: (
    files: Array<{ path: string; name: string; url: string; ext: string; voiceGeneration?: MediaAsset['voiceGeneration'] }>,
    opts?: { folderId?: string | null },
  ) => MediaAsset[];
  /** Copy media records from another open project (new ids, same files on disk). */
  importCopiedAssets: (
    incoming: Array<{
      path: string;
      name: string;
      url: string;
      kind: MediaKind;
      durationFrames?: number;
      width?: number;
      height?: number;
      fps?: number;
      frameRate?: number;
      hasAudio?: boolean;
      probed?: boolean;
      thumbnailUrl?: string;
      thumbColor?: string;
      recording?: boolean;
      /** Timeline rate of the project the record came from (its durationFrames are counted at it). */
      timelineFps?: number;
      voiceGeneration?: MediaAsset['voiceGeneration'];
    }>,
    opts?: { folderId?: string | null },
  ) => MediaAsset[];
  updateAsset: (assetId: string, patch: Partial<MediaAsset>) => void;
  createMediaFolder: (name?: string, parentId?: string | null) => MediaFolder;
  renameMediaFolder: (folderId: string, name: string) => void;
  moveMediaFolder: (folderId: string, parentId: string | null, order?: number) => void;
  deleteMediaFolder: (folderId: string) => { folders: number; assets: number; clips: number };
  moveAssetsToFolder: (assetIds: string[], folderId: string | null) => void;
  setSelectedMediaFolderId: (folderId: string | null) => void;
  addClipFromAsset: (assetId: string, startFrame?: number, trackId?: string) => TimelineClip | null;
  /**
   * Put a finished screen recording on the open timeline at the playhead, or
   * at the end of the section the playhead is parked on.
   */
  addRecordingFromAsset: (assetId: string) => TimelineClip | null;
  addTextClip: (text: string, startFrame?: number) => TimelineClip;
  /** First text track of the open sequence, creating T1 above the video stack when there is none. */
  ensureTextTrack: () => string;
  /**
   * Place a template's clips (frames relative to the template) at a frame on the
   * text track - the playhead when none is given. One history entry; the placed
   * clips become the selection.
   */
  addTemplateClips: (clips: TemplateClip[], startFrame?: number, trackId?: string, label?: string) => TimelineClip[];
  /**
   * Point a clip at another library asset without moving it on the timeline.
   * The patch may re-trim (a re-rendered take is rarely the same length).
   */
  relinkClip: (clipId: string, assetId: string, patch?: Partial<TimelineClip>) => TimelineClip | null;
  moveClip: (clipId: string, startFrame: number, trackId?: string) => void;
  /**
   * Auto-create a track for vertical clip drag: video stacks above V1 (new Vn at top
   * of the video block); audio stacks under A1 (new An at bottom of the audio block).
   * Returns the new track id, or null if kind is unsupported.
   */
  createStackedTrack: (kind: 'video' | 'audio') => string | null;
  /**
   * Remove one empty track. Refuses if the track still has clips anywhere on
   * this timeline (including nested sections), or if it is the last of its kind.
   */
  removeEmptyTrack: (trackId: string) => { ok: true } | { ok: false; reason: DeleteTrackBlock; error: string };
  /** Remove every extra empty track. Occupied tracks are never touched. */
  removeEmptyTracks: () => { removed: number };
  finishClipMove: (clipId: string, originStart?: number) => void;
  /** Snapshot clip positions when a timeline move gesture arms (live reflow base). */
  beginClipMoveDrag: () => void;
  /** Drop leftover move/drop ghosts (sequence switch, cancelled pointer, blur). */
  clearTimelineDragPreview: () => void;
  /** Update media -> timeline ghost + reflow preview while dragging over the timeline. */
  setMediaDropPreview: (assetIds: string[], frame: number, trackId?: string) => void;
  clearMediaDropPreview: () => void;
  /** After a trim with magnet ON: pack later clips so the chain stays connected. */
  finishClipResize: (clipId: string, side?: 'start' | 'end') => void;
  resizeClip: (
    clipId: string,
    durationFrames: number,
    startFrame?: number,
    trimBefore?: number,
  ) => void;
  splitClipAtPlayhead: () => void;
  /**
   * Filmora's freeze frame: hold the frame under `atFrame` as a still and push
   * the rest of the track along to make room for it. On an already-frozen clip
   * this undoes that insert (same as `unfreezeFrame`).
   */
  freezeFrameAt: (clipId: string, atFrame: number) => void;
  /**
   * Remove a freeze still, pull the track back by its length, and join the
   * two halves when they still meet at the cut.
   */
  unfreezeFrame: (clipId: string) => void;
  /** Retime a clip, keeping the source region it covers and rippling the track. */
  setClipSpeed: (clipId: string, rate: number) => void;
  /** Same retime as setClipSpeed, applied to every given clip in one undo step. */
  setClipsSpeed: (clipIds: string[], rate: number) => void;
  /**
   * Expand Full: restore each given video clip (and, with Relink on, its
   * linked audio) to its whole recording, keeping its timeline start. One undo
   * step. Returns how many picture clips grew and how many transitions on
   * their edges had to go (no source handles left).
   */
  expandClipsFull: (clipIds: string[]) => { expanded: number; droppedTransitions: number };
  /**
   * Apply a packed retime in one undo step. Clips after the old group end on
   * the same track ripple by the change in the group's last frame.
   */
  applyRetimePlan: (
    updates: Array<{
      id: string;
      startFrame: number;
      durationFrames: number;
      playbackRate: number;
    }>,
    reason?: string,
  ) => void;
  /**
   * Reframe a clip's picture - scale and centre offset. Partial, so the
   * viewport drag can move position without touching scale and the scale
   * slider can zoom without touching position.
   *
   * Does not commit history itself: both the drag and the slider fire
   * continuously, so callers commit once at the start of the gesture.
   */
  setClipTransform: (
    clipId: string,
    patch: TransformPatch,
  ) => void;
  /** Same reframe as setClipTransform, applied to every given clip. */
  setClipsTransform: (
    clipIds: string[],
    patch: TransformPatch,
  ) => void;
  /** Curve for the segment starting at the key under the playhead (one undo step). */
  setTransformKeyEase: (clipIds: string[], ease: KeyEase) => void;
  /** Audio fade-in / fade-out lengths in timeline frames (undefined leaves one alone). */
  setClipsFades: (clipIds: string[], fades: { fadeIn?: number; fadeOut?: number }, opts?: { commit?: boolean }) => void;
  /** Add or remove a volume key at the playhead (keeps the level heard there). */
  toggleGainKeyframe: (clipIds: string[]) => void;
  /** Set the volume-key level at the playhead (adds a key there). */
  setClipsGainAtPlayhead: (clipIds: string[], gain: number) => void;
  /** Drop every volume key. */
  clearGainKeyframes: (clipIds: string[]) => void;
  /** One channel back to its rest value: field cleared and its keys dropped. */
  resetTransformChannel: (clipIds: string[], prop: TransformProp) => void;
  /** Shared by resetTransformChannel / clearGainKeyframes. */
  resetTransformChannelAny: (clipIds: string[], prop: KeyChannel, label: string) => void;
  /**
   * Filmora diamond: add/remove a transform key at the playhead for one channel.
   * Blue when a key already sits on that frame.
   */
  toggleTransformKeyframe: (
    clipIds: string[],
    prop: TransformProp,
  ) => void;
  /** Drag a keyframe along the clip. `fromAt`/`toAt` are frames from the clip start. */
  moveTransformKeyframe: (clipId: string, fromAt: number, toAt: number) => void;
  /**
   * Zoom regions (src/edit/zoomRegions.ts): add one at the playhead on a
   * picture clip. Returns the new region id, or an error message.
   */
  addZoomRegion: (clipId: string) => { ok: true; id: string } | { ok: false; error: string };
  /** Rewrite a region (slider drags within 1.5 s coalesce into one undo step). */
  updateZoomRegion: (clipId: string, region: ZoomRegion) => void;
  removeZoomRegion: (clipId: string, regionId: string) => void;
  /** Replace a clip's zoom regions with generated ones (auto zoom from cursor). */
  setZoomRegions: (clipId: string, regions: ZoomRegion[], label?: string) => void;
  /** Remove the whole key (every channel on it) at that frame of the clip. */
  removeTransformKeyframeAt: (clipId: string, at: number) => void;
  /** Back to filling the frame, untransformed. */
  resetClipTransform: (clipId: string) => void;
  /** Reset transform on every given clip in one undo step. */
  resetClipsTransform: (clipIds: string[]) => void;
  /** Ripple moves the following connected chain; magnet video also closes other gaps. */
  deleteSelected: (ripple?: boolean) => void;
  /**
   * Copy selected timeline clip(s) into the internal clipboard.
   * Linked A/V pairs stay together when Relink is on (video selection pulls
   * its audio companion); selecting audio alone never pulls the picture - 
   * matching the delete unlink rule.
   */
  copySelected: () => void;
  /** Copy then remove selection (same unlink rules as deleteSelected). */
  cutSelected: () => void;
  /**
   * Paste clipboard clips at the playhead, preserving relative offsets and
   * track kinds (video -> video, audio -> audio). Does not reorder neighbors.
   */
  pasteClipboard: () => void;
  nudgeSelected: (frames: number) => void;
  closeGapsOnTrack: (trackId: string) => void;
  /**
   * Close one empty span. Audio moves only the adjacent run, stopping at the
   * next gap. Video ripples later clips on its row. Both respect dividers.
   */
  closeGap: (trackId: string, startFrame: number, endFrame: number) => void;
  /** Pin this row at `frame` so later clips stay put when a gap to the left is closed. */
  addTrackDivider: (trackId: string, frame: number) => string | null;
  /** Remove a pin added with addTrackDivider. */
  removeTrackDivider: (id: string) => void;
  /** Per-track header toggles, as in any NLE: hide, mute, lock. */
  toggleTrackFlag: (trackId: string, flag: 'hidden' | 'muted' | 'locked') => void;
  /** Opt one row out of the global magnet (false) or back in (true). */
  setTrackMagnet: (trackId: string, on: boolean) => void;
  /** Mask tab: put a mask on picture clips, or clear it with undefined. Commits. */
  setClipMask: (clipIds: string[], mask: ClipMask | undefined) => void;
  /** Mask sliders and viewport drags; the caller commits once when the gesture starts. */
  patchClipMask: (clipIds: string[], patch: Partial<ClipMask>) => void;
  /** True while the Mask tab is open: the preview shows mask handles, not transform ones. */
  maskEditing: boolean;
  setMaskEditing: (on: boolean) => void;
  /** Title being typed into on the canvas; the preview hides its drawn words meanwhile. */
  editingTextClipId: string | null;
  setEditingTextClip: (id: string | null) => void;
  /**
   * Filters and VFX tabs: put a filter or video effect on the clips that can
   * show one. Returns how many clips took it.
   */
  applyEffect: (clipIds: string[], effectId: string, amount?: number) => number;
  /** Properties slider; the panel commits once when the gesture starts. */
  setEffectAmount: (clipIds: string[], effectId: string, amount: number) => void;
  removeEffect: (clipIds: string[], effectId: string) => void;
  /** Right-click Copy effects: transform, keyframes, filter and video effects - never speed. */
  effectsClipboard: { from: string; props: CopiedEffects } | null;
  copyEffects: (clipId: string) => boolean;
  /** Returns how many clips were changed. */
  pasteEffects: (clipIds: string[]) => number;
  /**
   * Text tab: a title in one of the styles, on the first text row that is free
   * for its whole length (a new row when none is), so it never covers another.
   */
  addTextFromLook: (
    lookId: string,
    opts?: { startFrame?: number; posX?: number; posY?: number },
  ) => TimelineClip | null;
  /**
   * Auto captions: replace the timeline's caption clips with these cues, as
   * text clips in `lookId` on a "Captions" text row. Returns how many landed.
   */
  setCaptions: (cues: { startFrame: number; durationFrames: number; text: string }[], lookId: string) => number;
  /** Restyle every caption clip with a caption look (one undo step). */
  setCaptionStyle: (lookId: string) => void;
  /** Delete every caption clip. */
  removeCaptions: () => void;
  /** Rename a channel; marks it custom so deletes will not auto-renumber it. */
  renameTrack: (trackId: string, name: string) => void;
  /**
   * Lift the soundtrack out of video clips onto an audio track as independent
   * audio clips, leaving the picture silent - Filmora's "Detach Audio". Falls
   * back to the selection when no ids are given. Returns the new audio clips.
   */
  detachAudio: (clipIds?: string[]) => TimelineClip[];
  /** Set the gain on several clips at once; 0 mutes. */
  setClipsVolume: (clipIds: string[], volume: number) => void;
  setMagnet: (on: boolean) => void;
  setRelink: (on: boolean) => void;
  toggleMagnet: () => void;
  toggleRelink: () => void;
  /** True while the user is dragging the playhead - lets the preview throttle seeks. */
  setScrubbing: (on: boolean) => void;
  setSelectedClip: (id: string | null) => void;
  setSelectedClips: (ids: string[], anchor?: string | null) => void;
  setSelectedTransition: (id: string | null) => void;
  /** Ctrl/Cmd-click: add or remove one clip from the selection. */
  toggleSelectedClip: (id: string) => void;
  /** Shift-click: select every clip on the anchor's track between the two. */
  selectRangeTo: (id: string) => void;
  /** Select every clip on a track. */
  selectTrack: (trackId: string) => void;
  /** Add an empty timeline and open it. */
  addSequence: (name?: string) => string;
  /**
   * Filmora-style compound clip: lift the given clips off the open timeline
   * into a new nested sequence, and drop a single clip in their place that
   * stands for all of them. Returns the new sequence id, or null if there was
   * nothing groupable in the selection.
   */
  makeCompoundFromSelection: (clipIds: string[]) => string | null;
  /**
   * Timeline section: nested sequence + compound clip on the parent, named and
   * tabbed as a Section under Main. Optional name overrides Section N.
   */
  createSectionFromSelection: (clipIds: string[], name?: string) => string | null;
  /**
   * Empty section under Main (no selection required) - used by the section-bar +.
   * `open: false` adds it without opening it: the holder goes at the end of
   * Main and the view, playhead and selection stay where they are (automation
   * creating a section while the user works on another timeline). `mainId`
   * names the Main it goes under when that is not the open timeline's own.
   */
  createEmptySection: (name?: string, opts?: { open?: boolean; mainId?: string }) => string | null;
  /** Copy a section and place an independent holder after its first parent use. */
  duplicateSection: (sectionId: string) => string | null;
  /**
   * Delete a section tab: unwrap every compound that referenced it into the
   * parent timeline(s), then remove the section. Undoable via commit history.
   * Refuses Main / non-section timelines.
   */
  deleteSection: (sectionId: string) => { ok: boolean; error?: string };
  /** Open another timeline; entering a compound under the playhead follows its source position. */
  switchSequence: (id: string, fromClipId?: string) => void;
  renameSequence: (id: string, name: string) => void;
  /** Drag-reorder top-row timeline tabs. */
  reorderTimelineTabs: (fromId: string, toId: string, side: 'before' | 'after') => void;
  /** Drag-reorder section tabs under Main (also lays compound blocks on Main). */
  reorderSectionTabs: (fromId: string, toId: string, side: 'before' | 'after') => void;
  /**
   * Delete a timeline - no confirmation prompt. Deleting is destructive
   * enough to warrant one everywhere else in the app, but a whole timeline is
   * cheap to bring back, so the safety net is `restoreLastDeletedSequence`
   * instead of a modal in the way of every delete. Refuses to remove the last
   * remaining timeline, or one a compound clip still points to.
   */
  removeSequence: (id: string) => { ok: boolean; error?: string };
  /** Bring back the timeline `removeSequence` most recently deleted. */
  restoreLastDeletedSequence: () => boolean;
  /**
   * Rewrite selected audio files to a shared loudness target so the waveforms
   * and playback match. Video clips keep their picture and use clip volume.
   * Pass the clips to match; omit for every clip that carries sound.
   */
  normalizeClips: (
    clipIds?: string[],
    options?: { targetLufs?: number },
  ) => Promise<{ ok: boolean; error?: string; adjusted?: number; targetLufs?: number; matched?: boolean }>;
  /**
   * Rewrite selected audio files to the level of the voice already in the
   * project (else the Audio-tab target). Optional AI cleanup. Never
   * overwrites the original file.
   */
  processAudioClips: (
    clipIds: string[],
    options?: { enhance?: boolean; targetLufs?: number; truePeakDb?: number; skipCommit?: boolean },
  ) => Promise<{ ok: boolean; error?: string; processed?: number; targetLufs?: number; matched?: boolean }>;
  /** Replace the timeline without pushing history (callers commit themselves). */
  replaceClips: (clips: TimelineClip[]) => void;
  /**
   * Rebuild one clip as a run of takes with its dead air cut out.
   *
   * Uses a dB envelope so leftover hiss and short clicks/pops are cut with
   * the silence, not kept as if they were words. Each surviving stretch
   * becomes its own clip so the cuts stay editable.
   */
  trimSilenceOnClip: (
    clipId: string,
    options?: {
      thresholdDb?: number;
      minSilenceSeconds?: number;
      padSeconds?: number;
      breatherSeconds?: number;
      speechAware?: boolean;
    },
  ) => Promise<{ ok: boolean; error?: string; pieces?: number; removedSeconds?: number }>;
  /** Trim silence on every given clip, then pack each affected track so gaps close. */
  trimSilenceOnClips: (
    clipIds: string[],
    options?: {
      thresholdDb?: number;
      minSilenceSeconds?: number;
      padSeconds?: number;
      breatherSeconds?: number;
      speechAware?: boolean;
    },
  ) => Promise<{
    ok: boolean;
    error?: string;
    clips?: number;
    pieces?: number;
    removedSeconds?: number;
    skipped?: number;
  }>;
  /** Restore a saved scene. Clears history - the loaded state is the new floor. */
  hydrate: (snapshot: ProjectSnapshot) => void;
  setSelectedAsset: (id: string | null) => void;
  setSelectedAssets: (ids: string[], anchor?: string | null) => void;
  /** Drop media-bin selection so the viewport returns to the timeline composition. Does not touch clip selection. */
  clearSelectedAssets: () => void;
  /** Ctrl/Cmd-click: add or remove one asset from the media-bin selection. */
  toggleSelectedAsset: (id: string) => void;
  /** Shift-click: select the inclusive range in current grid order. */
  selectAssetRangeTo: (id: string, orderedIds: string[]) => void;
  /**
   * Ask the media panel to reveal an asset (By type / folder as needed),
   * select it, and scroll it into view. Used by timeline "Locate in Media Panel".
   */
  requestLocateAssetInMediaPanel: (assetId: string) => void;
  /**
   * Remove media from the project - panel and timeline both, in one undoable
   * step. Never deletes the file on disk. Returns what it took out.
   */
  removeAssets: (ids: string[]) => { assets: number; clips: number };
  setPlayhead: (frame: number) => void;
  setPlaying: (playing: boolean) => void;
  setZoom: (zoom: number) => void;
  updateClip: (clipId: string, patch: Partial<TimelineClip>) => void;
  /** Patch several clips at once without a history entry - callers commit. */
  updateClips: (clipIds: string[], patch: Partial<TimelineClip>) => void;
  pushAIMessage: (
    role: AIMessage['role'],
    content: string,
    extra?: Pick<AIMessage, 'kind' | 'meta' | 'composerAction'>,
  ) => string;
  /** Remove a message and everything after it; returns the removed messages. */
  truncateAIMessagesFrom: (messageId: string) => AIMessage[];
  editAIMessage: (messageId: string, content: string) => void;
  updateAIMessage: (
    messageId: string,
    patch: Partial<Pick<AIMessage, 'content' | 'kind' | 'meta'>>,
  ) => void;
  /** Mark every pending script draft as superseded (a newer draft replaced them). */
  supersedePendingScriptDrafts: () => void;
  clearAIChat: () => void;
  setAIListening: (listening: boolean) => void;
  setExportJob: (job: Partial<ExportJob>) => void;
  dismissExportNotice: () => void;
  clearTimeline: () => void;
  appendClips: (clips: TimelineClip[]) => TimelineClip[];
  assembleEdit: (input: {
    title: string;
    subtitle?: string;
    assetIds: string[];
    clipDurationSec?: number;
    replace?: boolean;
  }) => { clipCount: number; durationSec: number; usedNames: string[] };
  /** Put a transition on the cut between two touching clips, or retype one
   *  that is already there. Length is clamped to the handles both sides have. */
  addTransition: (fromClipId: string, toClipId: string, kind: TransitionKind) => boolean;
  setTransitionDuration: (id: string, durationFrames: number) => void;
  removeTransition: (id: string) => void;
  /** Snapshot the timeline before a mutation so it can be undone. */
  commit: (label: string) => void;
  undo: () => void;
  redo: () => void;
  canUndo: () => boolean;
  canRedo: () => boolean;
  undoLabel: () => string | null;
  redoLabel: () => string | null;
  totalDuration: () => number;
}

export const useProjectStore = create<ProjectState>((set, get) => ({
  settings: {
    fps: 30,
    width: 1920,
    height: 1080,
    aspect: '16:9',
    resolution: '1080p',
    background: '#0b0f14',
    plan: 'free',
  },
  assets: [],
  mediaFolders: [],
  selectedMediaFolderId: null,
  dismissedMediaPaths: [],
  dismissedCaptureIds: [],
  tracks: createDefaultTracks(),
  clips: [],
  transitions: [],
  dividers: [],
  // The project always has at least one timeline, and it is the open one, so
  // its parked copy starts empty - `switchSequence` fills it on the way out.
  sequences: [{ id: ROOT_SEQUENCE_ID, name: 'Timeline 1', role: 'timeline', tracks: [], clips: [], transitions: [], dividers: [] }],
  activeSequenceId: ROOT_SEQUENCE_ID,
  lastDeletedSequence: null,
  past: [],
  future: [],
  lastHistoryLabel: null,
  selectedClipId: null,
  selectedClipIds: [],
  selectedTransitionId: null,
  clipClipboard: [],
  clipClipboardLanes: {},
  clipClipboardMeta: null,
  scrubbing: false,
  selectedAssetId: null,
  selectedAssetIds: [],
  mediaLocateAssetId: null,
  mediaLocateToken: 0,
  playhead: 0,
  isPlaying: false,
  zoom: 1,
  viewRestoreToken: 0,
  magnet: true,
  relink: true,
  snapGuideFrame: null,
  effectsClipboard: null,
  maskEditing: false,
  editingTextClipId: null,
  mediaDropPreview: null,
  clipMovePreview: null,
  aiMessages: defaultAiMessages(),
  aiListening: false,
  exportJob: { status: 'idle', progress: 0, message: '' },

  setAspect: (aspect) => {
    const settings = get().settings;
    const size = ASPECT_SIZES[aspect][settings.resolution];
    set({ settings: { ...settings, aspect, ...size } });
  },

  setResolution: (resolution) => {
    const settings = get().settings;
    const size = ASPECT_SIZES[settings.aspect][resolution];
    set({ settings: { ...settings, resolution, ...size } });
  },

  setFps: (fps, opts) => {
    const st = get();
    const old = st.settings.fps;
    const manual = opts?.manual ?? st.settings.fpsManual;
    if (!(fps > 0) || !Number.isFinite(fps)) return;
    if (fps === old) {
      if (manual !== st.settings.fpsManual) set({ settings: { ...st.settings, fpsManual: manual } });
      return;
    }
    // Every position in the project is counted in timeline frames, so the
    // numbers are converted with the rate - otherwise 30 -> 60 would play the
    // whole edit at double speed. Undo stacks are converted too, so an undo
    // after the switch cannot bring back clips measured at the old rate.
    const k = fps / old;
    settleHistoryStep();
    const rescaleEntry = (e: HistoryEntry): HistoryEntry => ({
      ...e,
      assets: rescaleAssets(e.assets, k),
      clips: rescaleClips(e.clips, k),
      transitions: rescaleTransitions(e.transitions, k),
      dividers: rescaleDividers(e.dividers, k) || [],
      sequences: e.sequences ? rescaleSequences(e.sequences, k) : e.sequences,
      sequencesAfter: e.sequencesAfter ? rescaleSequences(e.sequencesAfter, k) : e.sequencesAfter,
      playhead: Math.round((e.playhead || 0) * k),
    });
    for (const [id, h] of sequenceHistory) {
      sequenceHistory.set(id, { ...h, past: h.past.map(rescaleEntry), future: h.future.map(rescaleEntry) });
    }
    set({
      settings: { ...st.settings, fps, fpsManual: manual },
      assets: rescaleAssets(st.assets, k),
      clips: rescaleClips(st.clips, k),
      transitions: rescaleTransitions(st.transitions, k),
      dividers: rescaleDividers(st.dividers, k) || [],
      sequences: rescaleSequences(st.sequences, k),
      clipClipboard: rescaleClips(st.clipClipboard, k),
      clipClipboardMeta: st.clipClipboardMeta
        ? {
            fps,
            assets: rescaleAssets(st.clipClipboardMeta.assets, k),
            sequences: rescaleSequences(st.clipClipboardMeta.sequences, k),
          }
        : null,
      lastDeletedSequence: st.lastDeletedSequence
        ? { ...st.lastDeletedSequence, sequence: rescaleSequences([st.lastDeletedSequence.sequence], k)[0] }
        : null,
      past: st.past.map(rescaleEntry),
      future: st.future.map(rescaleEntry),
      playhead: Math.round(st.playhead * k),
      zoom: Math.min(40, Math.max(0.0008, st.zoom / k)),
      viewRestoreToken: st.viewRestoreToken + 1,
      isPlaying: false,
      snapGuideFrame: null,
      clipMovePreview: null,
      mediaDropPreview: null,
    });
  },

  setPlan: (plan) => set({ settings: { ...get().settings, plan } }),

  importAssets: (files, opts) => {
    const fps = get().settings.fps;
    const folderId = opts?.folderId ?? null;
    const created: MediaAsset[] = files.map((f) => {
      const kind = kindFromExt(f.ext);
      return {
        id: uuid(),
        name: f.name,
        kind,
        path: f.path,
        url: f.url,
        durationFrames: defaultDuration(kind, fps),
        thumbColor: pickColor(f.name),
        voiceGeneration: kind === 'audio' ? f.voiceGeneration : undefined,
        folderId,
      };
    });
    set({ assets: [...get().assets, ...created] });
    return created;
  },

  importCopiedAssets: (incoming, opts) => {
    const folderId = opts?.folderId ?? null;
    const fps = get().settings.fps;
    const existing = new Set(get().assets.map((a) => normalizeMediaPath(a.path)));
    const created: MediaAsset[] = [];
    for (const src of incoming) {
      if (src.recording) continue;
      const path = String(src.path || '').trim();
      if (!path) continue;
      const key = normalizeMediaPath(path);
      if (existing.has(key)) continue;
      existing.add(key);
      const url =
        src.url && !src.url.startsWith('blob:')
          ? src.url
          : `file:///${path.replace(/\\/g, '/')}`;
      const thumb =
        src.thumbnailUrl && !src.thumbnailUrl.startsWith('blob:') ? src.thumbnailUrl : undefined;
      created.push({
        id: uuid(),
        name: src.name || path.split(/[/\\]/).pop() || 'Media',
        kind: src.kind,
        path,
        url,
        durationFrames: copiedDurationFrames(src.durationFrames, src.timelineFps, fps) || defaultDuration(src.kind, fps),
        width: src.width,
        height: src.height,
        fps: src.fps,
        frameRate: src.frameRate,
        hasAudio: src.hasAudio,
        probed: src.probed,
        thumbnailUrl: thumb,
        thumbColor: src.thumbColor || pickColor(src.name || path),
        voiceGeneration: src.kind === 'audio' ? src.voiceGeneration : undefined,
        folderId,
      });
    }
    if (created.length) set({ assets: [...get().assets, ...created] });
    return created;
  },

  createMediaFolder: (name, parentId) => {
    const siblings = get().mediaFolders.filter((f) => (f.parentId ?? null) === (parentId ?? null));
    const folder: MediaFolder = {
      id: uuid(),
      name: (name && name.trim()) || 'New folder',
      parentId: parentId ?? null,
      order: siblings.reduce((m, f) => Math.max(m, f.order), -1) + 1,
    };
    set({ mediaFolders: [...get().mediaFolders, folder] });
    return folder;
  },

  renameMediaFolder: (folderId, name) => {
    const next = name.trim();
    if (!next) return;
    set({
      mediaFolders: get().mediaFolders.map((f) => (f.id === folderId ? { ...f, name: next } : f)),
    });
  },

  moveMediaFolder: (folderId, parentId, order) => {
    const folders = get().mediaFolders;
    const moving = folders.find((f) => f.id === folderId);
    if (!moving) return;
    if (parentId) {
      let walk: string | null = parentId;
      const byId = new Map(folders.map((f) => [f.id, f]));
      // Visited guard: a folder tree corrupted into a cycle must not hang the UI.
      const seen = new Set<string>();
      while (walk && !seen.has(walk)) {
        if (walk === folderId) return;
        seen.add(walk);
        walk = byId.get(walk)?.parentId ?? null;
      }
    }
    const targetParent = parentId ?? null;
    const siblings = folders
      .filter((f) => f.id !== folderId && (f.parentId ?? null) === targetParent)
      .sort((a, b) => a.order - b.order);
    const insertAt =
      typeof order === 'number' ? Math.max(0, Math.min(order, siblings.length)) : siblings.length;
    const reordered: MediaFolder[] = [];
    let i = 0;
    for (const sib of siblings) {
      if (i === insertAt) {
        reordered.push({ ...moving, parentId: targetParent, order: i });
        i += 1;
      }
      reordered.push({ ...sib, order: i });
      i += 1;
    }
    if (insertAt >= siblings.length) {
      reordered.push({ ...moving, parentId: targetParent, order: i });
    }
    set({
      mediaFolders: folders.map((f) => reordered.find((r) => r.id === f.id) || f),
    });
  },

  deleteMediaFolder: (folderId) => {
    const state = get();
    const byParent = new Map<string | null, MediaFolder[]>();
    for (const f of state.mediaFolders) {
      const key = f.parentId ?? null;
      const list = byParent.get(key) || [];
      list.push(f);
      byParent.set(key, list);
    }
    const doomed = new Set<string>();
    const stack = [folderId];
    while (stack.length) {
      const id = stack.pop()!;
      if (doomed.has(id)) continue;
      doomed.add(id);
      for (const child of byParent.get(id) || []) stack.push(child.id);
    }
    if (!doomed.size) return { folders: 0, assets: 0, clips: 0 };
    const goingAssets = state.assets.filter((a) => a.folderId && doomed.has(a.folderId));
    const dropAssets = new Set(goingAssets.map((a) => a.id));
    const orphanedClips = state.clips.filter((c) => c.assetId && dropAssets.has(c.assetId));
    get().commit(
      doomed.size === 1 && goingAssets.length === 0
        ? 'Delete folder'
        : 'Delete folder (' + goingAssets.length + ' media)',
    );
    const orphaned = dismissedFromAssets(goingAssets, state.dismissedMediaPaths, state.dismissedCaptureIds);
    const goneClipIds = new Set(orphanedClips.map((c) => c.id));
    set({
      mediaFolders: state.mediaFolders.filter((f) => !doomed.has(f.id)),
      assets: state.assets.filter((a) => !dropAssets.has(a.id)),
      clips: state.clips.filter((c) => !goneClipIds.has(c.id)),
      transitions: state.transitions.filter(
        (t) => !goneClipIds.has(t.fromClipId) && !goneClipIds.has(t.toClipId),
      ),
      dismissedMediaPaths: orphaned.dismissedMediaPaths,
      dismissedCaptureIds: orphaned.dismissedCaptureIds,
      selectedAssetIds: state.selectedAssetIds.filter((id) => !dropAssets.has(id)),
      selectedAssetId: (() => {
        const nextIds = state.selectedAssetIds.filter((id) => !dropAssets.has(id));
        if (state.selectedAssetId && !dropAssets.has(state.selectedAssetId)) return state.selectedAssetId;
        return nextIds[nextIds.length - 1] ?? null;
      })(),
      selectedClipId:
        state.selectedClipId && goneClipIds.has(state.selectedClipId) ? null : state.selectedClipId,
      selectedClipIds: state.selectedClipIds.filter((id) => !goneClipIds.has(id)),
    });
    return { folders: doomed.size, assets: goingAssets.length, clips: orphanedClips.length };
  },

  moveAssetsToFolder: (assetIds, folderId) => {
    const ids = new Set(assetIds.filter(Boolean));
    if (!ids.size) return;
    if (folderId && !get().mediaFolders.some((f) => f.id === folderId)) return;
    get().commit(ids.size === 1 ? 'Move media' : 'Move ' + ids.size + ' media');
    set({
      assets: get().assets.map((a) => (ids.has(a.id) ? { ...a, folderId: folderId ?? null } : a)),
    });
  },
  setSelectedMediaFolderId: (folderId) => {
    const next = folderId ?? null;
    if (next && !get().mediaFolders.some((f) => f.id === next)) {
      set({ selectedMediaFolderId: null });
      return;
    }
    set({ selectedMediaFolderId: next });
  },

  updateAsset: (assetId, patch) => {
    const rewrite = (list: TimelineClip[]) =>
      patch.url ? list.map((c) => (c.assetId === assetId ? { ...c, src: patch.url as string } : c)) : list;
    set({
      assets: get().assets.map((a) => (a.id === assetId ? { ...a, ...patch } : a)),
      ...(patch.url
        ? {
            clips: rewrite(get().clips),
            sequences: get().sequences.map((seq) => ({
              ...seq,
              clips: rewrite(seq.clips || []),
            })),
          }
        : {}),
    });
  },

  addClipFromAsset: (assetId, startFrame, trackId) => {
    const asset = get().assets.find((a) => a.id === assetId);
    if (!asset) return null;
    const tracks = get().tracks;
    const wantKind = asset.kind === 'audio' ? 'audio' : 'video';
    const requested = trackId ? tracks.find((t) => t.id === trackId) : undefined;
    // Video/image only on video tracks; audio only on audio. Wrong-kind drop is a no-op.
    if (requested && requested.kind !== wantKind) return null;
    const preferred =
      (requested && requested.kind === wantKind ? requested.id : undefined) ||
      tracks.find((t) => t.kind === wantKind)?.id;
    if (!preferred && wantKind !== 'audio') return null;
    get().commit(`Add ${asset.name}`);

    const existingOnTrack = get().clips.filter((c) => c.trackId === preferred);
    const end = existingOnTrack.reduce((m, c) => Math.max(m, c.startFrame + c.durationFrames), 0);

    /**
     * Land at the playhead when no explicit frame is given - where the user is
     * looking - rather than always appending off-screen to the right.
     */
    const at = get().playhead;
    const free = !existingOnTrack.some(
      (c) => at < c.startFrame + c.durationFrames && at + asset.durationFrames > c.startFrame,
    );
    // Audio always starts at the playhead (the timeline handle). Drop X and
    // agent start_seconds: 0 used to pin takes at 0 or at the pointer.
    let land =
      wantKind === 'audio'
        ? at
        : startFrame !== undefined && startFrame !== null
          ? Math.max(0, Math.round(startFrame))
          : free
            ? at
            : end;

    const magnet = trackMagnet(get().magnet, tracks, preferred);
    // Audio stays at the playhead: empty lane if the span is free, otherwise
    // a new A-track. Snapping would slide it on top of (or through) a take.
    if (wantKind !== 'audio') {
      const nocut = resolveNonCuttingInsert(
        land,
        asset.durationFrames,
        preferred || '',
        get().clips,
        new Set(),
        { probeFrame: land, magnet },
      );
      land = nocut.start;
    }

    const clip: TimelineClip = {
      id: uuid(),
      assetId: asset.id,
      linkId: linkKeyForAsset(asset.id),
      kind: asset.kind as ClipKind,
      trackId: preferred || '',
      name: asset.name,
      startFrame: land,
      durationFrames: asset.durationFrames,
      trimBefore: 0,
      volume: 1,
      src: asset.url,
      color: asset.thumbColor,
    };
    const placement = placeWithoutLaneOverlap(tracks, get().clips, [clip]);
    let nextClips = placement.clips;
    // Magnet ON: push neighbors / pack video so a picture drop matches live
    // preview. Audio stays on its free lane at the playhead - never stacked
    // and never used to overwrite a take that is already there.
    if (magnet && preferred && clip.kind !== 'audio') {
      nextClips = applyMoveReflow(nextClips, placement.tracks, new Set([clip.id]), get().magnet, 0, get().relink, get().dividers);
    }
    set({
      tracks: placement.tracks,
      clips: nextClips,
      selectedClipId: clip.id,
      selectedClipIds: [clip.id],
      selectedAssetId: null,
      selectedAssetIds: [],
      mediaDropPreview: null,
      snapGuideFrame: null,
    });
    return nextClips.find((c) => c.id === clip.id) || placement.placed[0];
  },

  addRecordingFromAsset: (assetId) => {
    const state = get();
    const asset = state.assets.find((a) => a.id === assetId);
    if (!asset) return null;
    const section = sectionUnderPlayhead(state.clips, state.playhead);
    if (section?.sequenceId && section.sequenceId !== state.activeSequenceId) {
      const seq = state.sequences.find((s) => s.id === section.sequenceId);
      if (seq) {
        get().commit(`Add ${asset.name}`);
        const innerTracks = seq.tracks?.length ? seq.tracks : state.tracks;
        const wantKind = asset.kind === 'audio' ? 'audio' : 'video';
        const preferred =
          innerTracks.find((t) => t.id === section.trackId && t.kind === wantKind)?.id ||
          innerTracks.find((t) => t.kind === wantKind)?.id ||
          section.trackId;
        const innerClips = seq.clips || [];
        const start = innerClips.reduce((m, c) => Math.max(m, c.startFrame + c.durationFrames), 0);
        const clip: TimelineClip = {
          id: uuid(),
          assetId: asset.id,
          linkId: linkKeyForAsset(asset.id),
          kind: asset.kind as ClipKind,
          trackId: preferred || '',
          name: asset.name,
          startFrame: start,
          durationFrames: Math.max(1, asset.durationFrames),
          trimBefore: 0,
          volume: 1,
          src: asset.url,
          color: asset.thumbColor,
        };
        const nextInner = [...innerClips, clip];
        let sequences = state.sequences.map((s) =>
          s.id === seq.id ? { ...s, clips: nextInner } : s,
        );
        sequences = syncSectionHolders(sequences, seq.id, nextInner);
        const newDur = spanOfClips(nextInner);
        const oldEnd = section.startFrame + section.durationFrames;
        const delta = newDur - section.durationFrames;
        let parentTracks = state.tracks;
        let parentClips = state.clips.map((c) => {
          if (c.kind === 'compound' && c.sequenceId === seq.id) {
            return { ...c, durationFrames: newDur, trimBefore: 0 };
          }
          if (delta > 0 && c.trackId === section.trackId && c.startFrame >= oldEnd) {
            return { ...c, startFrame: c.startFrame + delta };
          }
          return c;
        });
        if (state.magnet) {
          const packed = packVideoTracks(parentClips, parentTracks, state.relink, state.dividers);
          parentClips = packed.clips;
          parentTracks = packed.tracks;
        }
        set({
          sequences,
          tracks: parentTracks,
          clips: parentClips,
          selectedClipId: clip.id,
          selectedClipIds: [clip.id],
          selectedAssetId: null,
          selectedAssetIds: [],
        });
        return clip;
      }
    }

    const wantKind = asset.kind === 'audio' ? 'audio' : 'video';
    const track = state.tracks.find((t) => t.kind === wantKind) || state.tracks[0];
    const land = recordingAppendFrame(state.playhead, state.clips, track?.id);
    get().commit(`Add ${asset.name}`);
    const clip: TimelineClip = {
      id: uuid(),
      assetId: asset.id,
      linkId: linkKeyForAsset(asset.id),
      kind: asset.kind as ClipKind,
      trackId: track?.id || '',
      name: asset.name,
      startFrame: land,
      durationFrames: Math.max(1, asset.durationFrames),
      trimBefore: 0,
      volume: 1,
      src: asset.url,
      color: asset.thumbColor,
    };
    const placement = placeWithoutLaneOverlap(state.tracks, state.clips, [clip]);
    const placed = placement.placed[0];
    set({
      tracks: placement.tracks,
      clips: placement.clips,
      selectedClipId: placed.id,
      selectedClipIds: [placed.id],
      selectedAssetId: null,
      selectedAssetIds: [],
    });
    return placed;
  },

  addTextClip: (text, startFrame) => {
    get().commit('Add text');
    const track = get().tracks.find((t) => t.kind === 'text') || get().tracks[0];
    const clips = get().clips.filter((c) => c.trackId === track.id);
    const end = clips.reduce((m, c) => Math.max(m, c.startFrame + c.durationFrames), 0);
    const clip: TimelineClip = {
      id: uuid(),
      kind: 'text',
      trackId: track.id,
      name: text.slice(0, 24) || 'Text',
      startFrame: startFrame ?? get().playhead ?? end,
      durationFrames: get().settings.fps * 3,
      trimBefore: 0,
      volume: 1,
      text,
      color: '#f4f7fb',
      fontSize: 72,
    };
    set({ clips: [...get().clips, clip], selectedClipId: clip.id, selectedClipIds: [clip.id] });
    return clip;
  },

  ensureTextTrack: () => {
    const existing = orderTracks(get().tracks).find((t) => t.kind === 'text');
    if (existing) return existing.id;
    let n = 1;
    while (get().tracks.some((t) => t.name === `T${n}`)) n++;
    const track: Track = {
      id: `track-t${n}-${uuid().slice(0, 8)}`,
      name: `T${n}`,
      kind: 'text',
      locked: false,
      muted: false,
    };
    set({ tracks: orderTracks([...get().tracks, track]) });
    return track.id;
  },

  addTemplateClips: (templateClips, startFrame, trackId, label) => {
    const usable = templateClips.filter((c) => c.kind === 'text');
    if (!usable.length) return [];
    get().commit(label || 'Add template');
    const requested = trackId ? get().tracks.find((t) => t.id === trackId && t.kind === 'text') : undefined;
    const target = requested?.id || get().ensureTextTrack();
    const base = Math.max(0, Math.round(startFrame ?? get().playhead ?? 0));
    const placed: TimelineClip[] = usable.map((c) => ({
      ...c,
      id: uuid(),
      trackId: target,
      startFrame: base + Math.max(0, c.startFrame),
      durationFrames: Math.max(1, c.durationFrames),
      trimBefore: 0,
      volume: 1,
      items: c.items ? c.items.map((i) => ({ ...i })) : undefined,
    }));
    set({
      clips: [...get().clips, ...placed],
      selectedClipId: placed[placed.length - 1].id,
      selectedClipIds: placed.map((c) => c.id),
    });
    return placed;
  },

  relinkClip: (clipId, assetId, patch) => {
    const clip = get().clips.find((c) => c.id === clipId);
    const asset = get().assets.find((a) => a.id === assetId);
    if (!clip || !asset) return null;
    const wantKind = clip.kind === 'audio' ? 'audio' : clip.kind === 'video' ? 'video' : clip.kind === 'image' ? 'image' : null;
    if (!wantKind || asset.kind !== wantKind) return null;
    get().commit(`Relink ${clip.name}`);
    // A link pairs a picture with its own soundtrack. Several cuts relinked to
    // one re-rendered file are not a pair: sharing the file's key made them one
    // group - select or drag one cut and all of them moved - and picture edits
    // refuse linked clips. Left unlinked, a cut still pairs with an overlapping
    // soundtrack of the same file (idsInLinkedGroup falls back to the asset).
    const key = linkKeyForAsset(asset.id);
    const isPicture = (c: TimelineClip) => c.kind === 'video' || c.kind === 'image';
    const taken = get().clips.some((c) => c.id !== clipId && c.linkId === key && isPicture(c) === isPicture(clip));
    const next: TimelineClip = {
      ...clip,
      ...patch,
      assetId: asset.id,
      src: asset.url,
      linkId: taken ? undefined : key,
      voiceGeneration: asset.voiceGeneration,
      musicGeneration: asset.musicGeneration,
    };
    set({ clips: get().clips.map((c) => (c.id === clipId ? next : c)) });
    return next;
  },

  createStackedTrack: (kind) => {
    if (TRACK_DRAG_ACROSS_MARKER.length < 0) return null;
    if (kind !== 'video' && kind !== 'audio') return null;
    const state = get();
    const occupancy = clipsOnAnyTimeline(state.clips, state.sequences, state.activeSequenceId);
    const edge = laneTracks(state.tracks, kind).at(-1);
    // Automatic edge creation reuses its unused placeholder. Repeated drag
    // events must not accumulate empty channels, even before React renders.
    if (edge && !edge.customName && !edge.locked && !edge.hidden && !edge.muted
        && !occupancy.some(clip => clip.trackId === edge.id)
        && !state.dividers.some(divider => divider.trackId === edge.id)) return edge.id;
    const prefix = kind === 'video' ? 'V' : 'A';
    let n = state.tracks.filter((t) => t.kind === kind).length + 1;
    while (state.tracks.some((t) => t.name === `${prefix}${n}`)) n++;
    const track: Track = {
      id: `track-${kind === 'video' ? 'v' : 'a'}${n}-${uuid().slice(0, 8)}`,
      name: `${prefix}${n}`,
      kind,
      locked: false,
      muted: false,
    };
    // Video: orderTracks places higher V# above V1. Audio: new An goes under A1.
    set({ tracks: orderTracks([...state.tracks, track]) });
    return track.id;
  },

  removeEmptyTrack: (trackId) => {
    const state = get();
    const occupancy = clipsOnAnyTimeline(state.clips, state.sequences, state.activeSequenceId);
    const check = canDeleteEmptyTrack(trackId, state.tracks, occupancy);
    if (!check.ok) {
      const kind = state.tracks.find((t) => t.id === trackId)?.kind;
      return { ok: false, reason: check.reason, error: deleteTrackBlockMessage(check.reason, kind) };
    }
    const name = state.tracks.find((t) => t.id === trackId)?.name || 'track';
    get().commit(`Delete ${name}`);
    set({
      tracks: renumberDefaultTracks(state.tracks.filter((t) => t.id !== trackId)),
      dividers: state.dividers.filter((d) => d.trackId !== trackId),
    });
    return { ok: true };
  },

  removeEmptyTracks: () => {
    const state = get();
    const occupancy = clipsOnAnyTimeline(state.clips, state.sequences, state.activeSequenceId);
    const ids = emptyTrackIdsToDelete(state.tracks, occupancy);
    if (!ids.length) return { removed: 0 };
    const drop = new Set(ids);
    get().commit(ids.length === 1 ? `Delete ${state.tracks.find((t) => t.id === ids[0])?.name || 'track'}` : `Delete empty tracks (${ids.length})`);
    set({
      tracks: renumberDefaultTracks(state.tracks.filter((t) => !drop.has(t.id))),
      dividers: state.dividers.filter((d) => !drop.has(d.trackId)),
    });
    return { removed: ids.length };
  },

  moveClip: (clipId, startFrame, trackId) => {
    const roundedStart = Math.round(startFrame);
    if (clipMoveOrigin && lastClipMoveInput?.clipId === clipId
        && lastClipMoveInput.startFrame === roundedStart
        && lastClipMoveInput.trackId === trackId) return;
    const state = get();
    const baseClips = clipMoveOrigin ?? state.clips;
    const moving = baseClips.find((c) => c.id === clipId) || state.clips.find((c) => c.id === clipId);
    if (!moving) return;
    // A locked track neither gives up its clips nor accepts new ones.
    const isLocked = (id: string) => !!state.tracks.find((t) => t.id === id)?.locked;
    if (isLocked(moving.trackId)) return;

    let nextTrack = trackId && !isLocked(trackId) ? trackId : moving.trackId;
    if (trackId && trackId !== moving.trackId) {
      const dest = state.tracks.find((t) => t.id === trackId);
      const wantKind =
        moving.kind === 'audio' ? 'audio' : moving.kind === 'text' ? 'text' : 'video';
      // Images live on video tracks; audio and text stay on their own kinds.
      if (!dest || dest.kind !== wantKind) nextTrack = moving.trackId;
    }

    const group = idsInMoveGroup(moving, baseClips, state.relink);
    // Dragging one clip of a multi-selection drags the whole selection with it.
    if (state.selectedClipIds.length > 1 && state.selectedClipIds.includes(moving.id)) {
      for (const id of state.selectedClipIds) {
        const c = baseClips.find((x) => x.id === id);
        if (c) idsInMoveGroup(c, baseClips, state.relink).forEach((g) => group.add(g));
      }
    }

    const groupClips = baseClips.filter((c) => group.has(c.id));
    if (groupClips.some((c) => isLocked(c.trackId))) return;
    const groupMin = Math.min(...groupClips.map((c) => c.startFrame));
    const groupMax = Math.max(...groupClips.map((c) => c.startFrame + c.durationFrames));
    const leftPad = moving.startFrame - groupMin;
    const rightExtent = groupMax - moving.startFrame;

    let targetStart = Math.max(leftPad, Math.round(startFrame));
    let snapGuide: number | null = null;
    const provisional = { ...moving, trackId: nextTrack };

    // Soft edge abut (magnet) first - then hard non-cutting snap so we never
    // rest inside another clip's body (preview + drop). A row that opted out of
    // magnet drags freely, like the whole timeline does with magnet off.
    const magnetHere = trackMagnet(state.magnet, state.tracks, nextTrack);
    if (magnetHere) {
      const pxPerFrame = SNAP_PX_PER_FRAME_BASE * Math.max(0.05, state.zoom);
      const threshold = Math.max(1, CLIP_SNAP_PX / pxPerFrame);
      const snapped = snapStartFrame(targetStart, provisional, baseClips, threshold, {
        excludeIds: group,
        leftPad,
        rightExtent,
        playhead: state.playhead,
      });
      targetStart = snapped.start;
      snapGuide = snapped.guide;
    }

    // Audio never ripples, so the magnet's "insert at the cut" would park the
    // take on top of its neighbour. Keep it where it was dropped; a busy span
    // moves it to a free A-track below, same as a drop from the media bin.
    const audioLane = state.tracks.find((t) => t.id === nextTrack)?.kind === 'audio';
    if (!audioLane) {
      const nocut = resolveNonCuttingInsert(
        targetStart,
        moving.durationFrames,
        nextTrack,
        baseClips,
        group,
        {
          leftPad,
          rightExtent,
          probeFrame: Math.round(startFrame),
          magnet: magnetHere,
        },
      );
      targetStart = nocut.start;
      if (nocut.guide != null) snapGuide = nocut.guide;
    }

    targetStart = Math.max(leftPad, targetStart);
    const delta = targetStart - moving.startFrame;

    const trackFor = new Map<string, string>();
    for (const c of groupClips) {
      trackFor.set(
        c.id,
        groupTrackAfterLaneShift(c, moving.trackId, nextTrack, state.tracks, isLocked),
      );
    }

    // Rebuild from origin snapshot so live reflow does not cascade each move.
    let nextClips = baseClips.map((c) => {
      if (!group.has(c.id)) return c;
      const destTrack = trackFor.get(c.id) || c.trackId;
      // Only an explicit lane change updates the recorded home channel.
      const preferredTrackId =
        destTrack !== c.trackId ? destTrack : c.preferredTrackId || c.trackId;
      if (c.id === moving.id) {
        return {
          ...c,
          startFrame: Math.max(0, targetStart),
          trackId: destTrack,
          preferredTrackId,
        };
      }
      // Follow the primary: keep relative offsets from the origin snapshot,
      // and the same lane shift so the group does not split across channels.
      return {
        ...c,
        startFrame: Math.max(0, c.startFrame + delta),
        trackId: destTrack,
        preferredTrackId,
      };
    });

    // LIVE preview reflow (magnet push / pack) - same rules as drop.
    nextClips = applyMoveReflow(nextClips, state.tracks, group, state.magnet, delta, state.relink, state.dividers, baseClips);
    // Resolve audio while dragging so the visible clip never covers another take.
    const shifted = movedClipIds(baseClips, nextClips, group);
    const movingAudio = new Set(nextClips.filter((c) => c.kind === 'audio' && shifted.has(c.id)).map((c) => c.id));
    const audioResolved = movingAudio.size
      ? ensureAudioNoSameTrackOverlap(state.tracks, nextClips, movingAudio)
      : { tracks: state.tracks, clips: nextClips };
    nextClips = audioResolved.clips;

    const rawPrimary = Math.max(leftPad, Math.round(startFrame));
    const rawDelta = rawPrimary - moving.startFrame;
    const ghosts: ClipMoveGhost[] =
      LIVE_DRAG_SLOT_PREVIEW_MARKER.length < 0
        ? []
        : groupClips.map((c) => ({
            id: c.id,
            trackId: trackFor.get(c.id) || c.trackId,
            startFrame: Math.max(0, c.startFrame + rawDelta),
            durationFrames: c.durationFrames,
            name: c.name,
            color: c.color,
            kind: c.kind,
          }));

    set({
      snapGuideFrame: snapGuide,
      tracks: audioResolved.tracks,
      clips: nextClips,
      clipMovePreview: ghosts.length ? { ghosts } : null,
    });
    if (clipMoveOrigin) lastClipMoveInput = { clipId, startFrame: roundedStart, trackId };
  },

  beginClipMoveDrag: () => {
    clipMoveOrigin = get().clips.map((c) => ({ ...c }));
    lastClipMoveInput = null;
  },

  clearMediaDropPreview: () => {
    if (get().mediaDropPreview) set({ mediaDropPreview: null, snapGuideFrame: null });
  },

  clearTimelineDragPreview: () => {
    clipMoveOrigin = null;
    lastClipMoveInput = null;
    // A trim that lost its pointerup still moves its keys with the new in-point.
    settleResizeKeys(get, set);
    const state = get();
    if (!state.clipMovePreview && !state.mediaDropPreview && state.snapGuideFrame == null) return;
    set({ clipMovePreview: null, mediaDropPreview: null, snapGuideFrame: null });
  },

  setMediaDropPreview: (assetIds, frame, trackId) => {
    const state = get();
    const ids = (assetIds || []).filter(Boolean);
    if (!ids.length) {
      set({ mediaDropPreview: null });
      return;
    }
    const probe = Math.max(0, Math.round(frame));
    let cursor = probe;
    const ghosts: NonNullable<ProjectState['mediaDropPreview']>['ghosts'] = [];
    // Start from a clean copy - preview must not mutate committed clips.
    let previewClips = state.clips.map((c) => ({ ...c }));
    const phantomIds = new Set<string>();
    let guide: number | null = null;

    for (const assetId of ids) {
      const asset = state.assets.find((a) => a.id === assetId);
      if (!asset) continue;
      const wantKind = asset.kind === 'audio' ? 'audio' : 'video';
      const requested = trackId ? state.tracks.find((t) => t.id === trackId) : undefined;
      if (requested && requested.kind !== wantKind) continue;
      const preferred =
        (requested && requested.kind === wantKind ? requested.id : undefined) ||
        state.tracks.find((t) => t.kind === wantKind)?.id;
      if (!preferred) continue;

      const dur = Math.max(1, asset.durationFrames || 1);
      let start: number;
      if (wantKind === 'audio') {
        start = Math.max(0, Math.round(state.playhead));
      } else {
        const nocut = resolveNonCuttingInsert(cursor, dur, preferred, previewClips, phantomIds, {
          probeFrame: probe,
          magnet: trackMagnet(state.magnet, state.tracks, preferred),
        });
        start = nocut.start;
        if (nocut.guide != null) guide = nocut.guide;
      }

      const phantomId = `__preview_${assetId}_${ghosts.length}`;
      phantomIds.add(phantomId);
      const phantom: TimelineClip = {
        id: phantomId,
        assetId: asset.id,
        kind: asset.kind as ClipKind,
        trackId: preferred,
        name: asset.name,
        startFrame: start,
        durationFrames: dur,
        trimBefore: 0,
        volume: 1,
        src: asset.url,
        color: asset.thumbColor,
      };
      previewClips = [...previewClips, phantom];
      if (wantKind !== 'audio') {
        previewClips = applyMoveReflow(
          previewClips,
          state.tracks,
          new Set([phantomId]),
          state.magnet,
          0,
          state.relink,
          state.dividers,
        );
      }
      const placed = previewClips.find((c) => c.id === phantomId)!;
      ghosts.push({
        key: phantomId,
        trackId: placed.trackId,
        startFrame: placed.startFrame,
        durationFrames: placed.durationFrames,
        name: asset.name,
        color: asset.thumbColor,
        kind: asset.kind as ClipKind,
      });
      if (wantKind !== 'audio') cursor = placed.startFrame + placed.durationFrames;
    }

    // Strip phantoms from the neighbor preview - Timeline draws ghosts separately.
    const neighborPreview = previewClips.filter((c) => !phantomIds.has(c.id));
    set({
      mediaDropPreview: ghosts.length
        ? { ghosts, previewClips: neighborPreview }
        : null,
      snapGuideFrame: trackMagnet(state.magnet, state.tracks, trackId) ? guide : null,
    });
  },

  finishClipMove: (clipId, originStart) => {
    const state = get();
    const moving = state.clips.find((c) => c.id === clipId);
    if (!moving) {
      clipMoveOrigin = null;
      set({ snapGuideFrame: null, clipMovePreview: null });
      return;
    }

    const group = idsInMoveGroup(moving, state.clips, state.relink);
    if (state.selectedClipIds.length > 1 && state.selectedClipIds.includes(moving.id)) {
      for (const id of state.selectedClipIds) {
        const c = state.clips.find((x) => x.id === id);
        if (c) idsInMoveGroup(c, state.clips, state.relink).forEach((g) => group.add(g));
      }
    }

    const delta =
      typeof originStart === 'number' ? moving.startFrame - Math.round(originStart) : 0;

    // Final resolve (preview already applied live; re-run for safety / magnet pack).
    let nextClips = applyMoveReflow(state.clips, state.tracks, group, state.magnet, delta, state.relink, state.dividers, clipMoveOrigin ?? undefined);
    // Keep audio channels stable; spill only the clips that moved into a collision.
    const moved = movedClipIds(clipMoveOrigin ?? state.clips, nextClips, group);
    const audioResolved = ensureAudioNoSameTrackOverlap(state.tracks, nextClips, moved);
    const videoResolved = ensureVideoNoSameTrackOverlap(
      audioResolved.tracks,
      audioResolved.clips,
      moved,
    );

    clipMoveOrigin = null;
    lastClipMoveInput = null;
    set({
      snapGuideFrame: null,
      clipMovePreview: null,
      tracks: videoResolved.tracks,
      clips: videoResolved.clips,
    });
  },

  finishClipResize: (clipId, side) => {
    void side;
    settleResizeKeys(get, set);
    const state = get();
    const clip = state.clips.find((c) => c.id === clipId);
    if (clip && trackMagnet(state.magnet, state.tracks, clip.trackId)) {
      const track = state.tracks.find((t) => t.id === clip.trackId);
      if (track?.kind === 'video') {
        // Always pack when magnet is on. Skipping start-edge left a hole
        // between neighbours that only closed after toggling magnet.
        const packed = packVideoTracks(
          state.clips,
          state.tracks,
          state.relink,
          state.dividers,
          state.magnet,
        );
        if (packed.clips !== state.clips || packed.tracks !== state.tracks) {
          set({ clips: packed.clips, tracks: packed.tracks });
        }
      }
    }
    // Repair any older stacked audio while keeping each take at its time.
    {
      const cur = get();
      const snappedAudio = ensureAudioNoSameTrackOverlap(cur.tracks, cur.clips);
      const snapped = ensureVideoNoSameTrackOverlap(
        snappedAudio.tracks,
        snappedAudio.clips,
        new Set(),
      );
      if (snapped.clips !== cur.clips || snapped.tracks !== cur.tracks) {
        set({ clips: snapped.clips, tracks: snapped.tracks });
      }
    }
    const after = get();
    const sequences = sequencesAfterSectionEdit(after);
    if (sequences !== after.sequences) set({ sequences });
      // Trim can invalidate a saved script window - refresh when Detect would be required.
    const resized = get().clips.find((c) => c.id === clipId);
    if (resized && resized.kind === 'audio') {
      scheduleAutoDetectScript(clipId, { delayMs: 400 });
    }
  },

  resizeClip: (clipId, durationFrames, startFrame, trimBefore) => {
    const state = get();
    const target = state.clips.find((c) => c.id === clipId);
    if (!target) return;
    // First live step of a trim gesture: remember where every clip began so
    // finishClipResize can move keys once for the whole drag.
    if (!clipResizeOrigin) {
      clipResizeOrigin = {
        headTrim: startFrame !== undefined,
        clips: new Map(
          state.clips.map((c) => [c.id, { startFrame: c.startFrame, durationFrames: c.durationFrames, trimBefore: c.trimBefore || 0, playbackRate: c.playbackRate }]),
        ),
      };
    }
    const rate = target.playbackRate && target.playbackRate > 0 ? target.playbackRate : 1;
    let dur = Math.max(1, Math.round(durationFrames));
    let nextStart = startFrame !== undefined ? Math.max(0, Math.round(startFrame)) : undefined;
    let nextTrim = trimBefore !== undefined ? Math.max(0, Math.round(trimBefore)) : undefined;
    let precedePush = 0;
    const sourceLen = clipSourceLengthFrames(target, state.assets, state.sequences);
    if (Number.isFinite(sourceLen) && nextStart === undefined) {
      const trim = nextTrim !== undefined ? nextTrim : target.trimBefore;
      nextTrim = nextTrim !== undefined ? Math.min(trim, Math.max(0, sourceLen - 1)) : undefined;
      const usedTrim = nextTrim !== undefined ? nextTrim : target.trimBefore;
      const maxDur = Math.max(1, Math.floor((sourceLen - usedTrim) / rate));
      dur = Math.min(dur, maxDur);
    }
    // Relink: companions (linked / same-asset soundtrack) move with a
    // start-edge shift so picture and sound stay locked while resizing.
    const group = idsInMoveGroup(target, state.clips, state.relink);
    // Companions only shift on a left-edge (start) resize; an out-point trim
    // leaves them untouched, so a locked companion track must not block it.
    const lockScope =
      startFrame !== undefined && Math.round(startFrame) !== target.startFrame ? group : new Set([target.id]);
    if (clipGroupHasLocked(lockScope, state.clips, state.tracks)) return;
    // Magnet as this row sees it: off when the row opted out / force-on.
    const rowMagnet = trackMagnet(state.magnet, state.tracks, target.trackId);

    if (nextStart !== undefined) {
      const requestedStart = nextStart;
      // Left-edge resize: out-point stays fixed. Trust the Timeline's
      // origin-based start/trim/dur (caller passes all three) so live-state
      // recomputes cannot zero the drag or yank the end instead of the start.
      const prev = sameTrackNeighbor(state.clips, target, 'prev');
      const prevEnd = prev ? prev.startFrame + prev.durationFrames : 0;
      const stillMedia =
        target.kind === 'image' ||
        target.kind === 'text' ||
        !Number.isFinite(sourceLen);
      // Locked out-point from this call (originStart + originDur on the drag).
      const outPoint = Math.max(nextStart + 1, nextStart + Math.max(1, dur));
      // Floor from source head: how far left we can go with current media.
      const sourceMin = stillMedia
        ? 0
        : Math.max(
            0,
            target.startFrame - Math.floor(Math.max(0, target.trimBefore || 0) / rate),
          );
      // Gap floor: audio/text never overlap the previous clip. With magnet ON,
      // video may enter the previous span and push earlier clips left. Magnet
      // OFF hard-stops at the previous out-point (gap fill still works when
      // there is empty space between neighbours).
      const trackKindLeft = state.tracks.find((t) => t.id === target.trackId)?.kind;
      const videoLeftPush = trackKindLeft === 'video' && rowMagnet;
      // Existing audio overlaps must not clamp a head trim to the other
      // clip's end (possibly the far end of a long background take).
      const originStart = clipResizeOrigin.clips.get(target.id)?.startFrame ?? target.startFrame;
      const leftBoundary = target.kind === 'audio' ? Math.min(prevEnd, originStart) : prevEnd;
      const gapFloor = videoLeftPush ? 0 : leftBoundary;
      let floor = Math.max(0, Math.max(sourceMin, gapFloor));
      nextStart = Math.max(floor, Math.min(nextStart, outPoint - 1));

      precedePush = 0;
      if (prev && nextStart < leftBoundary) {
        if (videoLeftPush) {
          const want = prevEnd - nextStart;
          const earlier = state.clips.filter(
            (c) => c.trackId === target.trackId && c.startFrame < target.startFrame,
          );
          const earliest = earlier.length
            ? earlier.reduce((m, c) => Math.min(m, c.startFrame), Number.POSITIVE_INFINITY)
            : 0;
          precedePush = Math.max(0, Math.min(want, Number.isFinite(earliest) ? earliest : 0));
          nextStart = prevEnd - precedePush;
        } else {
          nextStart = leftBoundary;
        }
      }
      nextStart = Math.max(0, Math.min(nextStart, outPoint - 1));

      if (stillMedia) {
        nextTrim = Math.max(0, target.trimBefore || 0);
      } else if (nextTrim === undefined) {
        nextTrim = Math.max(
          0,
          Math.max(0, target.trimBefore || 0) + Math.round((nextStart - target.startFrame) * rate),
        );
      } else {
        // The pointer's trim describes requestedStart. If a neighbour/source
        // clamps that edge, advance the source by the same amount as the edge.
        nextTrim = Math.max(0, nextTrim + Math.round((nextStart - requestedStart) * rate));
      }
      if (!stillMedia && Number.isFinite(sourceLen)) {
        nextTrim = Math.min(nextTrim, Math.max(0, sourceLen - 1));
        const maxDur = Math.max(1, Math.floor((sourceLen - nextTrim) / rate));
        if (outPoint - nextStart > maxDur) {
          // Prefer keeping the out-point; pull start right. Do NOT force
          // prevEnd here â€” that ate legitimate room into a leading gap.
          const sourceFloor = stillMedia
            ? 0
            : Math.max(
                0,
                target.startFrame - Math.floor(Math.max(0, target.trimBefore || 0) / rate),
              );
          const hardFloor = videoLeftPush ? sourceFloor : Math.max(leftBoundary, sourceFloor);
          nextStart = Math.max(hardFloor, outPoint - maxDur);
          nextTrim = Math.max(
            0,
            Math.max(0, target.trimBefore || 0) + Math.round((nextStart - target.startFrame) * rate),
          );
          nextTrim = Math.min(nextTrim, Math.max(0, sourceLen - 1));
        }
      }
      dur = Math.max(1, outPoint - nextStart);
    }
    // Magnet OFF + right-edge on picture: hard-stop at the next neighbour so
    // growing into an empty gap never shoves far clips past that gap. Text and
    // stills on a video row may still stretch (they intentionally stack).
    // Magnet ON ripples instead.
    if (!rowMagnet && nextStart === undefined && target.kind === 'video') {
      const nextClip = sameTrackNeighbor(state.clips, target, 'next');
      if (nextClip) {
        const start = target.startFrame;
        dur = Math.min(dur, Math.max(1, nextClip.startFrame - start));
      }
    }
    if (
      dur === target.durationFrames &&
      (nextStart === undefined || nextStart === target.startFrame) &&
      (nextTrim === undefined || nextTrim === target.trimBefore)
    ) {
      return;
    }
    const oldEnd = target.startFrame + target.durationFrames;
    const dStart = nextStart !== undefined ? nextStart - target.startFrame : 0;
    const dTrim = nextTrim !== undefined ? nextTrim - target.trimBefore : 0;
    let next = state.clips.map((c) => {
      if (!group.has(c.id)) return c;
      // Only the resized clip changes duration/trim; linked audio keeps its
      // own length but rides the same start delta so it stays under picture.
      if (c.id === target.id) {
        return {
          ...c,
          durationFrames: dur,
          ...(nextStart !== undefined
            ? { startFrame: Math.max(0, Math.round(c.startFrame + dStart)) }
            : {}),
          ...(nextTrim !== undefined
            ? { trimBefore: Math.max(0, Math.round(c.trimBefore + dTrim)) }
            : {}),
        };
      }
      if (nextStart !== undefined && dStart) {
        return { ...c, startFrame: Math.max(0, Math.round(c.startFrame + dStart)) };
      }
      return c;
    });
    const trackKind = state.tracks.find((t) => t.id === target.trackId)?.kind;
    // Video + magnet ON: ripple/pack so the row stays continuous.
    // Video + magnet OFF: hard-stop at neighbours (above); never ripple clips
    // across an empty gap. resolveTrackOverlaps is a safety net only.
    // Audio never packs or ripples - only Relink/link groups move connected takes.
    const isVideoRow = trackKind === 'video';
    if (isVideoRow && typeof precedePush === 'number' && precedePush > 0) {
      next = next.map((c) => {
        if (c.trackId !== target.trackId || group.has(c.id)) return c;
        if (c.startFrame >= target.startFrame) return c;
        return { ...c, startFrame: Math.max(0, c.startFrame - precedePush) };
      });
    }
    if (isVideoRow) {
      const edited = next.find((c) => c.id === target.id) || target;
      const delta = edited.startFrame + edited.durationFrames - oldEnd;
      // Magnet only: ripple grow and shrink so the row stays packed after.
      // Magnet off: leave later clips put (gap fill must not move far clips).
      if (rowMagnet && delta !== 0) {
        next = rippleClipsAfter(next, target.trackId, oldEnd, delta, target.id);
      }
      if (rowMagnet) {
        // End-edge shrink can leave a hole if ripple and neighbours disagree.
        // Pack now so magnet connects during the drag (same as toggling magnet).
        // Start-edge keeps the out-point while dragging; pack runs on finish.
        if (nextStart === undefined) {
          next = packMagnetVideoTrack(next, state.tracks, target.trackId, state.dividers);
        }
      } else {
        // Magnet off: do not close gaps; clear only a hard overlap if any slipped through.
        next = resolveTrackOverlaps(next, target.trackId);
      }
      // Always follow Relink after a video row displacement â€” V2+ included.
      // Gap-fallback inside followVideoDisplacement stays A-roll-only so a
      // lone B-roll resize does not shove every take after its start.
      if (state.relink) {
        const spilled = relinkFollowWithAudioSpill(state.clips, next, state.tracks);
        set({ tracks: spilled.tracks, clips: spilled.clips });
        return;
      }
    }
    const movingAudio = new Set([...group].filter(id => next.some(c => c.id === id && c.kind === 'audio')));
    const audioResolved = movingAudio.size
      ? ensureAudioNoSameTrackOverlap(state.tracks, next, movingAudio)
      : { tracks: state.tracks, clips: next };
    set({ tracks: audioResolved.tracks, clips: audioResolved.clips });
  },

  splitClipAtPlayhead: () => {
    const { playhead, clips, selectedClipId, selectedClipIds, relink } = get();
    get().commit('Split');
    const underPlayhead = (c: TimelineClip) =>
      playhead > c.startFrame && playhead < c.startFrame + c.durationFrames;
    const selected = new Set(
      selectedClipIds.length ? selectedClipIds : selectedClipId ? [selectedClipId] : [],
    );
    const primary =
      clips.find((c) => selected.has(c.id) && underPlayhead(c)) || clips.find(underPlayhead);
    if (!primary) return;

    // Relink still retags unsplit companions so later audio can follow a half.
    // The blade itself only cuts the selection - overlapping audio on another
    // track is left whole unless that clip is selected too.
    const group = idsInMoveGroup(primary, clips, relink);
    const toCut = new Set<string>();
    if (selected.size) {
      for (const c of clips) {
        if (selected.has(c.id) && underPlayhead(c)) toCut.add(c.id);
      }
    }
    if (!toCut.size) toCut.add(primary.id);
    const next: TimelineClip[] = [];
    let focusId: string | null = null;

    for (const c of clips) {
      const syncGroupId = c.syncGroupId && group.has(c.id)
        ? `${c.syncGroupId}-${c.startFrame >= playhead ? 'B' : 'A'}-${playhead}`
        : c.syncGroupId;
      if (!toCut.has(c.id) || !underPlayhead(c)) {
        next.push(syncGroupId === c.syncGroupId ? c : { ...c, syncGroupId });
        continue;
      }
      const leftDur = playhead - c.startFrame;
      const rightDur = c.durationFrames - leftDur;
      if (leftDur < 1 || rightDur < 1) {
        next.push(c);
        continue;
      }
      // Timeline frames advance the source by playbackRate (same as freeze/resize).
      const rate = c.playbackRate && c.playbackRate > 0 ? c.playbackRate : 1;
      const sourceFrame = Math.round(c.trimBefore + leftDur * rate);
      const leftLink = c.linkId ? `${c.linkId}-A-${playhead}` : c.linkId;
      const rightLink = c.linkId ? `${c.linkId}-B-${playhead}` : c.linkId;
      // The fade-out belongs to the right half's end, the fade-in to the left's start.
      next.push({
        ...c,
        durationFrames: leftDur,
        name: `${c.name.replace(/ \([AB]\)$/, '')} (A)`,
        linkId: leftLink,
        syncGroupId,
        fadeOut: undefined,
      });
      const right: TimelineClip = {
        ...c,
        fadeIn: undefined,
        id: uuid(),
        startFrame: playhead,
        durationFrames: rightDur,
        trimBefore: sourceFrame,
        // Keys are clip-local: the right half starts leftDur frames in.
        ...(c.keyframes?.length ? { keyframes: shiftKeyframes(c.keyframes, leftDur) } : {}),
        name: `${c.name.replace(/ \([AB]\)$/, '')} (B)`,
        linkId: rightLink,
        syncGroupId: c.syncGroupId ? `${c.syncGroupId}-B-${playhead}` : undefined,
      };
      next.push(right);
      if (c.id === primary.id) focusId = right.id;
    }

    set({
      clips: next,
      selectedClipId: focusId || selectedClipId,
      selectedClipIds: focusId ? [focusId] : selectedClipIds,
    });
  
    // Split halves often invalidate the parent script window - auto-detect both sides.
    const detectIds: string[] = [];
    for (const c of next) {
      if (c.kind !== 'audio') continue;
      if (toCut.has(c.id)) detectIds.push(c.id);
      else if (!clips.some((old) => old.id === c.id)) detectIds.push(c.id);
    }
    if (detectIds.length) scheduleAutoDetectScripts([...new Set(detectIds)], { delayMs: 400 });
  },

  freezeFrameAt: (clipId, atFrame) => {
    const state = get();
    const clip = state.clips.find((c) => c.id === clipId);
    // A title has no frame to hold, so there is nothing to freeze.
    if (!clip || clip.kind === 'text') return;
    if (clip.freeze) {
      get().unfreezeFrame(clipId);
      return;
    }

    const start = clip.startFrame;
    const end = start + clip.durationFrames;
    // Land inside the clip even when the click was on its very last pixel.
    const at = Math.min(Math.max(Math.round(atFrame), start), end - 1);
    const rate = clip.playbackRate || 1;
    const leftDur = at - start;
    const rightDur = clip.durationFrames - leftDur;
    // Two seconds is the default beat, but a freeze struck near the tail is
    // capped at what is left so the still never outlasts the shot it came from.
    const holdDur = Math.max(1, Math.min(Math.round(state.settings.fps * 2), rightDur));

    get().commit('Freeze frame');

    // Timeline frames advance the source by `rate`, so the source frame under
    // the cut is the trim plus the scaled distance into the clip.
    const sourceFrame = Math.round(clip.trimBefore + leftDur * rate);
    const still: TimelineClip = {
      ...clip,
      id: uuid(),
      startFrame: at,
      durationFrames: holdDur,
      trimBefore: sourceFrame,
      playbackRate: 1,
      freeze: true,
      // The still holds the framing the shot had at the freeze point.
      ...(clip.keyframes?.length
        ? { ...sampleTransformAt(clip, leftDur), keyframes: undefined }
        : {}),
      // The still is its own thing - keeping the link would drag its parent's
      // companion around whenever the freeze is moved.
      linkId: undefined,
      name: `${clip.name.replace(/ \(freeze\)$/, '')} (freeze)`,
    };

    // The two halves must not keep sharing a link id, or relink would treat
    // them as one companion group and drag them around together.
    const leftLink = clip.linkId ? `${clip.linkId}-A-${at}` : clip.linkId;
    const rightLink = clip.linkId ? `${clip.linkId}-B-${at}` : clip.linkId;

    const next: TimelineClip[] = [];
    for (const c of state.clips) {
      if (c.id === clip.id) {
        if (leftDur > 0) next.push({ ...c, durationFrames: leftDur, linkId: leftLink, fadeOut: undefined });
        next.push(still);
        if (rightDur > 0) {
          next.push({
            ...c,
            fadeIn: undefined,
            id: uuid(),
            startFrame: at + holdDur,
            durationFrames: rightDur,
            trimBefore: sourceFrame,
            linkId: rightLink,
            ...(c.keyframes?.length ? { keyframes: shiftKeyframes(c.keyframes, leftDur) } : {}),
          });
        }
        continue;
      }
      // Only this track ripples: pushing every track would slide the voiceover
      // out from under the picture it was cut against.
      next.push(
        c.trackId === clip.trackId && c.startFrame >= end
          ? { ...c, startFrame: c.startFrame + holdDur }
          : c,
      );
    }

    set({ clips: next, selectedClipId: still.id, selectedClipIds: [still.id] });
  },

  unfreezeFrame: (clipId) => {
    const state = get();
    const clip = state.clips.find((c) => c.id === clipId);
    if (!clip?.freeze) return;

    const start = clip.startFrame;
    const holdDur = clip.durationFrames;
    const freezeEnd = start + holdDur;
    const neighbors = state.clips.filter((c) => c.trackId === clip.trackId && c.id !== clip.id);
    const left = neighbors.find((c) => !c.freeze && c.startFrame + c.durationFrames === start);
    const right = neighbors.find((c) => !c.freeze && c.startFrame === freezeEnd);
    const rate = left?.playbackRate || 1;
    // Freeze splits one shot into left + still + right, with the right half
    // picking up at the same source frame the still holds. Join them back
    // only when that relationship is still intact.
    const sourceJoin =
      !!left &&
      !!right &&
      !!left.assetId &&
      left.assetId === right.assetId &&
      left.kind === right.kind &&
      Math.abs((right.playbackRate || 1) - rate) < 1e-6 &&
      Math.abs(right.trimBefore - Math.round(left.trimBefore + left.durationFrames * rate)) <= 1;

    get().commit('Unfreeze frame');

    const drop = new Set<string>([clip.id]);
    if (sourceJoin && right) drop.add(right.id);

    const stripSplitLink = (id?: string) => id?.replace(/-[AB]-\d+$/, '');
    const restoredLink =
      sourceJoin && left && right
        ? (() => {
            const a = stripSplitLink(left.linkId);
            const b = stripSplitLink(right.linkId);
            return a && a === b ? a : left.linkId;
          })()
        : left?.linkId;

    const next: TimelineClip[] = [];
    for (const c of state.clips) {
      if (drop.has(c.id)) continue;
      if (sourceJoin && left && right && c.id === left.id) {
        next.push({
          ...c,
          durationFrames: left.durationFrames + right.durationFrames,
          linkId: restoredLink,
        });
        continue;
      }
      next.push(
        c.trackId === clip.trackId && c.startFrame >= freezeEnd
          ? { ...c, startFrame: c.startFrame - holdDur }
          : c,
      );
    }

    const focusId = sourceJoin && left ? left.id : right ? right.id : left?.id || null;
    set({
      clips: next,
      selectedClipId: focusId,
      selectedClipIds: focusId ? [focusId] : [],
    });
  },

  setClipTransform: (clipId, patch) => get().setClipsTransform([clipId], patch),

  setClipsTransform: (clipIds, patch) => {
    const ids = new Set(clipIds);
    if (!ids.size) return;
    const values = clampTransformPatch(patch);
    const props = Object.keys(values) as TransformProp[];
    if (!props.length) return;
    // Rotation, opacity and crop are picture-only (text draws itself).
    const styleOnly = (p: TransformProp) => p !== 'scale' && p !== 'posX' && p !== 'posY';
    const picture = (c: TimelineClip) =>
      c.kind === 'video' || c.kind === 'image' || c.kind === 'compound' || c.kind === 'text';
    const takes = (c: TimelineClip, p: TransformProp) =>
      !styleOnly(p) || c.kind === 'video' || c.kind === 'image';
    const state = get();
    if (!state.clips.some((c) => ids.has(c.id) && picture(c))) return;
    const playhead = state.playhead;
    set({
      clips: state.clips.map((c) => {
        if (!ids.has(c.id) || !picture(c)) return c;
        // If this channel is already keyed, writing a value drops/updates a key
        // at the playhead (Filmora). Otherwise keep the static transform fields.
        let keyframes = c.keyframes;
        const local = clipLocalFrame(c, playhead);
        const keys = c.keyframes || [];
        const keyPatch: Partial<Record<TransformProp, number>> = {};
        const fields: Partial<Record<TransformProp, number>> = {};
        for (const p of props) {
          if (!takes(c, p)) continue;
          const v = values[p]!;
          if (keys.some((k) => typeof k[p] === 'number')) keyPatch[p] = v;
          else fields[p] = v;
        }
        if (Object.keys(keyPatch).length) {
          keyframes = upsertKeyframe(c.keyframes, local, keyPatch);
        }
        if (!Object.keys(fields).length && keyframes === c.keyframes) return c;
        // The static field is the channel's rest value: it only changes while
        // the channel has no keys. A keyed channel's value lives in its keys,
        // which both the preview and the export sample.
        return {
          ...c,
          ...fields,
          ...(keyframes !== c.keyframes ? { keyframes } : {}),
        };
      }),
    });
  },

  setClipsFades: (clipIds, fades, opts) => {
    const ids = new Set(clipIds);
    const hits = get().clips.filter((c) => ids.has(c.id) && (c.kind === 'audio' || c.kind === 'video'));
    if (!hits.length) return;
    if (opts?.commit !== false) get().commit('Audio fade');
    const norm = (v: number | undefined, c: TimelineClip) =>
      v === undefined ? undefined : Math.max(0, Math.min(c.durationFrames, Math.round(v)));
    const hitIds = new Set(hits.map((c) => c.id));
    set({
      clips: get().clips.map((c) => {
        if (!hitIds.has(c.id)) return c;
        const next: TimelineClip = { ...c };
        const fi = norm(fades.fadeIn, c);
        const fo = norm(fades.fadeOut, c);
        if (fi !== undefined) { if (fi > 0) next.fadeIn = fi; else delete next.fadeIn; }
        if (fo !== undefined) { if (fo > 0) next.fadeOut = fo; else delete next.fadeOut; }
        return next;
      }),
    });
  },

  toggleGainKeyframe: (clipIds) => {
    const ids = new Set(clipIds);
    const state = get();
    const playhead = state.playhead;
    const under = state.clips.filter((c) => ids.has(c.id) && (c.kind === 'audio' || c.kind === 'video')
      && playhead >= c.startFrame && playhead <= c.startFrame + c.durationFrames);
    if (!under.length) return;
    get().commit('Volume keyframe');
    const underIds = new Set(under.map((c) => c.id));
    set({
      clips: get().clips.map((c) => {
        if (!underIds.has(c.id)) return c;
        const local = clipLocalFrame(c, playhead);
        const keyframes = toggleKeyframeProp(c, local, 'gain', sampleGain(c, local));
        return { ...c, keyframes: keyframes && keyframes.length ? keyframes : undefined };
      }),
    });
  },

  setClipsGainAtPlayhead: (clipIds, gain) => {
    if (!Number.isFinite(gain)) return;
    const value = Math.max(0, Math.min(GAIN_MAX, gain));
    const ids = new Set(clipIds);
    const state = get();
    const playhead = state.playhead;
    set({
      clips: state.clips.map((c) => {
        if (!ids.has(c.id) || !(c.kind === 'audio' || c.kind === 'video')) return c;
        if (playhead < c.startFrame || playhead > c.startFrame + c.durationFrames) return c;
        return { ...c, keyframes: upsertKeyframe(c.keyframes, clipLocalFrame(c, playhead), { gain: value }) };
      }),
    });
  },

  clearGainKeyframes: (clipIds) => {
    get().resetTransformChannelAny(clipIds, 'gain', 'Clear volume keys');
  },

  resetTransformChannel: (clipIds, prop) => {
    get().resetTransformChannelAny(clipIds, prop, 'Reset ' + prop);
  },

  resetTransformChannelAny: (clipIds, prop, label) => {
    const ids = new Set(clipIds);
    const hits = get().clips.filter((c) => ids.has(c.id)
      && ((prop !== 'gain' && c[prop] !== undefined) || (c.keyframes || []).some((k) => typeof k[prop] === 'number')));
    if (!hits.length) return;
    get().commit(label);
    const hitIds = new Set(hits.map((c) => c.id));
    set({
      clips: get().clips.map((c) => {
        if (!hitIds.has(c.id)) return c;
        let keyframes = (c.keyframes || [])
          .map((k) => {
            if (typeof k[prop] !== 'number') return k;
            const copy = { ...k };
            delete copy[prop];
            return copy;
          })
          .filter((k) => keyHasChannel(k) || !!k.zoomId);
        const next: TimelineClip = { ...c, keyframes: keyframes.length ? keyframes : undefined };
        if (prop !== 'gain') delete next[prop];
        return next;
      }),
    });
  },

  setTransformKeyEase: (clipIds, ease) => {
    const ids = new Set(clipIds);
    const state = get();
    const playhead = state.playhead;
    const hits = state.clips.filter((c) => ids.has(c.id)
      && playhead >= c.startFrame && playhead <= c.startFrame + c.durationFrames
      && keyEaseAt(c, clipLocalFrame(c, playhead)) != null);
    if (!hits.length) return;
    get().commit('Keyframe curve');
    const hitIds = new Set(hits.map((c) => c.id));
    set({
      clips: get().clips.map((c) => {
        if (!hitIds.has(c.id)) return c;
        const keyframes = setKeyEase(c.keyframes, clipLocalFrame(c, playhead), ease);
        return keyframes === c.keyframes ? c : { ...c, keyframes };
      }),
    });
  },

  addZoomRegion: (clipId) => {
    const state = get();
    const clip = state.clips.find((c) => c.id === clipId);
    if (!clip || !(clip.kind === 'video' || clip.kind === 'image' || clip.kind === 'compound')) {
      return { ok: false, error: 'Select a video or image clip to zoom.' };
    }
    const local = state.playhead - clip.startFrame;
    const at = local >= 0 && local < clip.durationFrames ? local : 0;
    const region = defaultZoomRegion(clip, at, state.settings.fps || 30);
    if (!region) return { ok: false, error: 'No room for another zoom here - move the playhead past the existing zoom.' };
    get().commit('Add zoom region');
    set({ clips: get().clips.map((c) => (c.id === clipId ? { ...c, keyframes: applyZoomRegion(c, region) } : c)) });
    return { ok: true, id: region.id };
  },

  updateZoomRegion: (clipId, region) => {
    const clip = get().clips.find((c) => c.id === clipId);
    if (!clip) return;
    const key = `${clipId}:${region.id}`;
    const now = Date.now();
    if (!(lastZoomEdit.key === key && now - lastZoomEdit.at < 1500 && get().lastHistoryLabel === 'Edit zoom region')) {
      get().commit('Edit zoom region');
    }
    lastZoomEdit = { key, at: now };
    set({ clips: get().clips.map((c) => (c.id === clipId ? { ...c, keyframes: applyZoomRegion(c, region) } : c)) });
  },

  removeZoomRegion: (clipId, regionId) => {
    const clip = get().clips.find((c) => c.id === clipId);
    if (!clip || !(clip.keyframes || []).some((k) => k.zoomId === regionId)) return;
    get().commit('Remove zoom region');
    set({ clips: get().clips.map((c) => (c.id === clipId ? { ...c, keyframes: removeZoomRegionKeys(c, regionId) } : c)) });
  },

  setZoomRegions: (clipId, regions, label = 'Auto zoom') => {
    const clip = get().clips.find((c) => c.id === clipId);
    if (!clip) return;
    get().commit(label);
    let next: TimelineClip = { ...clip, keyframes: stripZoomKeys(clip.keyframes) };
    for (const r of regions) next = { ...next, keyframes: applyZoomRegion(next, r) };
    const keyframes = next.keyframes && next.keyframes.length ? next.keyframes : undefined;
    set({ clips: get().clips.map((c) => (c.id === clipId ? { ...c, keyframes } : c)) });
  },

  toggleTransformKeyframe: (clipIds, prop) => {
    const ids = new Set(clipIds);
    if (!ids.size) return;
    const picture = (c: TimelineClip) =>
      c.kind === 'video' || c.kind === 'image' || c.kind === 'compound' || c.kind === 'text';
    const state = get();
    const targets = state.clips.filter((c) => ids.has(c.id) && picture(c));
    if (!targets.length) return;
    const playhead = state.playhead;
    // Only clips under the playhead get a key (Filmora: diamond at timer).
    const under = targets.filter(
      (c) => playhead >= c.startFrame && playhead <= c.startFrame + c.durationFrames,
    );
    if (!under.length) return;
    get().commit(under.length > 1 ? 'Toggle keyframes' : 'Toggle keyframe');
    const underIds = new Set(under.map((c) => c.id));
    set({
      clips: state.clips.map((c) => {
        if (!underIds.has(c.id)) return c;
        const local = clipLocalFrame(c, playhead);
        const sampled = sampleTransformAt(c, local);
        const value = sampled[prop as TransformProp];
        const keyframes = toggleKeyframeProp(c, local, prop as TransformProp, value);
        // The static field stays the channel's rest value (what it shows with
        // no keys); toggling a key never rewrites it.
        return { ...c, keyframes };
      }),
    });
  },

  moveTransformKeyframe: (clipId, fromAt, toAt) => {
    const clip = get().clips.find((c) => c.id === clipId);
    if (!clip) return;
    const to = Math.max(0, Math.min(clip.durationFrames, Math.round(toAt)));
    if (to === Math.round(fromAt)) return;
    const keyframes = moveKeyframe(clip.keyframes, fromAt, to);
    if (keyframes === clip.keyframes) return;
    get().commit('Move keyframe');
    set({ clips: get().clips.map((c) => (c.id === clipId ? { ...c, keyframes } : c)) });
  },

  removeTransformKeyframeAt: (clipId, at) => {
    const clip = get().clips.find((c) => c.id === clipId);
    if (!clip) return;
    const keyframes = removeKeyframeAt(clip.keyframes, at);
    if (keyframes === clip.keyframes) return;
    get().commit('Delete keyframe');
    set({ clips: get().clips.map((c) => (c.id === clipId ? { ...c, keyframes } : c)) });
  },

  resetClipTransform: (clipId) => get().resetClipsTransform([clipId]),

  resetClipsTransform: (clipIds) => {
    const ids = new Set(clipIds);
    if (!ids.size) return;
    const hits = get().clips.filter(
      (c) =>
        ids.has(c.id) &&
        (TRANSFORM_PROPS.some((p) => c[p] !== undefined) ||
          (c.keyframes?.length ?? 0) > 0),
    );
    if (!hits.length) return;
    get().commit(hits.length > 1 ? 'Reset transform' : 'Reset transform');
    const drop = new Set(hits.map((c) => c.id));
    set({
      clips: get().clips.map((c) =>
        drop.has(c.id)
          ? {
              ...c, scale: undefined, posX: undefined, posY: undefined,
              rotation: undefined, opacity: undefined,
              cropL: undefined, cropR: undefined, cropT: undefined, cropB: undefined,
              keyframes: undefined,
            }
          : c,
      ),
    });
  },

  setClipSpeed: (clipId, rate) => get().setClipsSpeed([clipId], rate),

  setClipsSpeed: (clipIds, rate) => {
    const state = get();
    if (!(Number.isFinite(rate) && rate > 0)) return;
    const nextRate = rate;
    const aRollId = aRollVideoTrackId(state.tracks);
    const group = new Set<string>();
    for (const id of clipIds) {
      const clip = state.clips.find((c) => c.id === id);
      if (!clip) continue;
      if (clip.kind !== 'video' && clip.kind !== 'audio') continue;
      // Overlay video speed must not pull / retime A1 (Relink is V1â†”audio only).
      const expandLink =
        state.relink &&
        (clip.kind === 'audio' || !aRollId || clip.trackId === aRollId);
      if (expandLink) {
        idsInLinkedGroup(clip, state.clips, state.relink).forEach((g) => group.add(g));
      } else {
        group.add(clip.id);
      }
    }
    if (!group.size) return;
    const targets = state.clips.filter((c) => group.has(c.id));
    if (
      targets.every((c) => Math.abs(nextRate - (c.playbackRate || 1)) < 1e-6)
    ) {
      return;
    }

    // Snapshot before any ripple so Relink can slide audio with picture.
    const before = state.clips;

    get().commit(targets.length > 1 ? 'Change speed' : 'Change speed');

    const originalStart = new Map(targets.map((c) => [c.id, c.startFrame]));
    const originalEnd = new Map(targets.map((c) => [c.id, c.startFrame + c.durationFrames]));
    const deltas = new Map<string, number>();
    const retimed = new Map<string, TimelineClip>();
    for (const c of targets) {
      const source = c.durationFrames * (c.playbackRate || 1);
      const durationFrames = Math.max(1, Math.round(source / nextRate));
      deltas.set(c.id, durationFrames - c.durationFrames);
      retimed.set(c.id, {
        ...c,
        playbackRate: nextRate,
        durationFrames,
        speedReason: 'Set in Properties',
        // Keys stay on the same source frames at the new speed.
        ...(c.keyframes?.length ? { keyframes: retimeKeyframes(c.keyframes, c.playbackRate || 1, nextRate) } : {}),
      });
    }

    // Magnet as each row sees it. With magnet on, a retime ripples the row as
    // before. With it off (globally, or for this row) nothing else moves: a
    // retimed clip keeps its start, grows into the gap if there is room, and
    // otherwise steps up to a free channel itself rather than pushing its
    // neighbours right.
    const rowMagnet = (trackId: string) => trackMagnet(state.magnet, state.tracks, trackId);

    const startShift = (clip: TimelineClip) => {
      if (!rowMagnet(clip.trackId)) return 0;
      let shift = 0;
      for (const t of targets) {
        if (t.trackId !== clip.trackId) continue;
        if (t.id === clip.id) continue;
        const end = originalEnd.get(t.id) as number;
        if (end <= clip.startFrame) shift += deltas.get(t.id) || 0;
      }
      return shift;
    };

    let nextClips = state.clips.map((c) => {
      const edited = retimed.get(c.id);
      const shift = startShift(c);
      if (edited) {
        const start = Math.max(0, (originalStart.get(c.id) as number) + shift);
        return start === edited.startFrame ? edited : { ...edited, startFrame: start };
      }
      if (!shift) return c;
      return { ...c, startFrame: Math.max(0, c.startFrame + shift) };
    });
    let nextTracks = state.tracks;

    // Magnet off: picture stays on its current lane unless it runs into a
    // neighbour, then spills down V1→V2→… without returning automatically.
    const spillPicture = new Set(
      [...retimed.values()]
        .filter((c) => (c.kind === 'video' || c.kind === 'image' || c.kind === 'compound') && !rowMagnet(c.trackId))
        .map((c) => c.id),
    );
    if (spillPicture.size) {
      const spilledPic = ensureVideoNoSameTrackOverlap(nextTracks, nextClips, spillPicture);
      nextClips = spilledPic.clips;
      nextTracks = spilledPic.tracks;
    }
    // Sound on a magnet-off row spills onto the next free audio lane instead.
    const spillSound = new Set(
      [...retimed.values()].filter((c) => c.kind === 'audio' && !rowMagnet(c.trackId)).map((c) => c.id),
    );
    if (spillSound.size) {
      const spilled = ensureAudioNoSameTrackOverlap(nextTracks, nextClips, spillSound);
      nextClips = spilled.clips;
      nextTracks = spilled.tracks;
    }

    // Pack picture without Relink inside - we always follow audio below when Relink is on,
    // including when pack is a no-op (startShift already closed the holes).
    if (state.magnet) {
      const packed = packVideoTracks(nextClips, nextTracks, false, state.dividers, state.magnet);
      nextClips = packed.clips;
      nextTracks = packed.tracks;
    }
    if (state.relink) {
      const spilled = relinkFollowWithAudioSpill(before, nextClips, nextTracks);
      set({ tracks: spilled.tracks, clips: spilled.clips });
      return;
    }
    set({ tracks: nextTracks, clips: nextClips });
  },

  expandClipsFull: (clipIds) => {
    const state = get();
    const none = { expanded: 0, droppedTransitions: 0 };
    // Picture clips that can grow (see expandFullBlock for what is refused).
    const pictures = [...new Set(clipIds)]
      .map((id) => state.clips.find((c) => c.id === id))
      .filter((c): c is TimelineClip => !!c && expandFullBlock(c, state.assets) === null);
    if (!pictures.length) return none;
    const pictureIds = new Set(pictures.map((c) => c.id));
    if (pictures.some((c) => clipGroupHasLocked(new Set([c.id]), state.clips, state.tracks))) return none;

    // Relink on: each picture's own linked audio grows with it, re-anchored so
    // its recording lines up with the picture's again. Relink off: picture only.
    const updated = new Map<string, TimelineClip>();
    for (const pic of pictures) {
      const next = expandClipFull(pic, expandSourceFrames(pic, state.assets));
      updated.set(pic.id, next);
      if (!state.relink) continue;
      for (const id of idsInLinkedGroup(pic, state.clips, true)) {
        if (id === pic.id || pictureIds.has(id) || updated.has(id)) continue;
        const companion = state.clips.find((c) => c.id === id);
        if (!companion || companion.kind !== 'audio') continue;
        const source = expandSourceFrames(companion, state.assets);
        if (!source) continue;
        const start = companionExpandedStart(pic, next.startFrame, companion);
        let grown = expandClipFull(companion, source, Math.max(0, start));
        if (start < 0) {
          // Its recording would begin before frame 0: keep the part from 0 on.
          const rate = companion.playbackRate && companion.playbackRate > 0 ? companion.playbackRate : 1;
          const trim = Math.min(source - 1, Math.round(-start * rate));
          grown = { ...grown, startFrame: 0, trimBefore: trim, durationFrames: fullTimelineFrames(source - trim, rate) };
        }
        const locked = clipGroupHasLocked(new Set([companion.id]), state.clips, state.tracks);
        if (!locked) updated.set(companion.id, grown);
      }
    }
    const targets = state.clips.filter((c) => updated.has(c.id));
    const before = state.clips;
    get().commit(pictures.length > 1 ? `Expand ${pictures.length} clips full` : 'Expand full');

    const rowMagnet = (trackId: string) => trackMagnet(state.magnet, state.tracks, trackId);
    // Magnet: later clips on a picture's row ripple right by every expanded
    // clip that ended before them on that row (same accounting as a speed
    // change). Audio rows never ripple on their own - Relink below carries
    // narration with the picture it sits under.
    const endDelta = targets
      .filter((c) => pictureIds.has(c.id))
      .map((c) => {
        const n = updated.get(c.id) as TimelineClip;
        return { trackId: c.trackId, id: c.id, oldEnd: c.startFrame + c.durationFrames, delta: n.startFrame + n.durationFrames - (c.startFrame + c.durationFrames) };
      });
    const startShift = (clip: TimelineClip) => {
      if (!rowMagnet(clip.trackId)) return 0;
      let shift = 0;
      for (const d of endDelta) {
        if (d.trackId !== clip.trackId || d.id === clip.id) continue;
        if (d.oldEnd <= clip.startFrame) shift += d.delta;
      }
      return shift;
    };
    let nextClips = state.clips.map((c) => {
      const grown = updated.get(c.id);
      const shift = startShift(c);
      if (grown) return shift ? { ...grown, startFrame: Math.max(0, grown.startFrame + shift) } : grown;
      return shift ? { ...c, startFrame: Math.max(0, c.startFrame + shift) } : c;
    });
    let nextTracks = state.tracks;

    // Magnet off: never overwrite a neighbour. A grown picture that now runs
    // into the next clip keeps its start and steps onto a free V layer
    // (creating one if needed) - the magnet-off rule a speed change follows.
    const spillPicture = new Set([...pictureIds].filter((id) => !rowMagnet((updated.get(id) as TimelineClip).trackId)));
    if (spillPicture.size) {
      const spilled = ensureVideoNoSameTrackOverlap(nextTracks, nextClips, spillPicture);
      nextClips = spilled.clips;
      nextTracks = spilled.tracks;
    }
    if (state.magnet) {
      const packed = packVideoTracks(nextClips, nextTracks, false, state.dividers, state.magnet);
      nextClips = packed.clips;
      nextTracks = packed.tracks;
    }
    const grownAudio = new Set([...updated.values()].filter((c) => c.kind === 'audio').map((c) => c.id));
    if (state.relink) {
      // Narration after the clip follows the picture it sits under; the grown
      // companions already have their synced start and must not be remapped.
      const followed = followVideoDisplacement(before, nextClips, nextTracks, { skipIds: grownAudio });
      const moved = shiftedClipIds(before, followed);
      grownAudio.forEach((id) => moved.add(id));
      const spilled = ensureAudioNoSameTrackOverlap(nextTracks, followed, moved);
      nextClips = spilled.clips;
      nextTracks = spilled.tracks;
    } else if (grownAudio.size) {
      const spilled = ensureAudioNoSameTrackOverlap(nextTracks, nextClips, grownAudio);
      nextClips = spilled.clips;
      nextTracks = spilled.tracks;
    }

    // Transitions on a grown clip's edges: the in-point now sits on the file's
    // first frame and the out-point on its last, so there are no source
    // handles to borrow. Keep what still fits, drop what cannot play.
    let dropped = 0;
    const byId = new Map(nextClips.map((c) => [c.id, c]));
    let transitions = state.transitions.flatMap((t) => {
      if (!updated.has(t.fromClipId) && !updated.has(t.toClipId)) return [t];
      const cap = maxTransitionFrames(byId.get(t.fromClipId), byId.get(t.toClipId), state.assets, state.sequences);
      if (cap < MIN_TRANSITION_FRAMES) { dropped++; return []; }
      return [t.durationFrames > cap ? { ...t, durationFrames: cap } : t];
    });
    const pruned = pruneTransitions(transitions, nextClips);
    dropped += transitions.length - pruned.length;
    transitions = pruned;

    set({ clips: nextClips, tracks: nextTracks, transitions });
    const after = get();
    const sequences = sequencesAfterSectionEdit(after);
    if (sequences !== after.sequences) set({ sequences });
    return { expanded: pictures.length, droppedTransitions: dropped };
  },

  applyRetimePlan: (updates, reason = 'Retime clips') => {
    const state = get();
    const byId = new Map(updates.map((u) => [u.id, u]));
    if (!byId.size) return;
    const known = state.clips.filter((c) => byId.has(c.id));
    if (!known.length) return;

    const before = state.clips;
    const oldEndByTrack = new Map<string, number>();
    for (const c of known) {
      const end = c.startFrame + c.durationFrames;
      oldEndByTrack.set(c.trackId, Math.max(oldEndByTrack.get(c.trackId) ?? 0, end));
    }

    get().commit(reason);

    let clips = state.clips.map((c) => {
      const u = byId.get(c.id);
      if (!u) return c;
      return {
        ...c,
        startFrame: u.startFrame,
        durationFrames: Math.max(1, Math.round(u.durationFrames)),
        playbackRate: u.playbackRate,
        speedReason: reason,
        ...(c.keyframes?.length ? { keyframes: retimeKeyframes(c.keyframes, c.playbackRate || 1, u.playbackRate) } : {}),
      };
    });

    const newEndByTrack = new Map<string, number>();
    for (const c of clips) {
      if (!byId.has(c.id)) continue;
      const end = c.startFrame + c.durationFrames;
      newEndByTrack.set(c.trackId, Math.max(newEndByTrack.get(c.trackId) ?? 0, end));
    }

    for (const [trackId, newEnd] of newEndByTrack) {
      const oldEnd = oldEndByTrack.get(trackId) ?? newEnd;
      const delta = newEnd - oldEnd;
      if (!delta) continue;
      clips = clips.map((c) =>
        !byId.has(c.id) && c.trackId === trackId && c.startFrame >= oldEnd
          ? { ...c, startFrame: c.startFrame + delta }
          : c,
      );
    }

    let nextTracks = state.tracks;
    if (state.magnet) {
      const packed = packVideoTracks(clips, nextTracks, false, state.dividers);
      clips = packed.clips;
      nextTracks = packed.tracks;
    }
    if (state.relink) {
      const spilled = relinkFollowWithAudioSpill(before, clips, nextTracks);
      set({ tracks: spilled.tracks, clips: spilled.clips });
      return;
    }
    set({ tracks: nextTracks, clips });
  },

  deleteSelected: (ripple = false) => {
    const state = get();
    if (state.selectedTransitionId) {
      const tid = state.selectedTransitionId;
      if (!state.transitions.some((t) => t.id === tid)) {
        set({ selectedTransitionId: null });
        return;
      }
      get().commit('Remove transition');
      set({
        transitions: state.transitions.filter((t) => t.id !== tid),
        selectedTransitionId: null,
      });
      return;
    }
    const ids = state.selectedClipIds.length
      ? state.selectedClipIds
      : state.selectedClipId
        ? [state.selectedClipId]
        : [];
    if (!ids.length) return;

    // Deleting audio must never cascade to linked video/image companions.
    // Relink still groups A/V for move/trim; for delete we unlink then drop
    // only the selected audio (plus any pure-audio companions on the same link).
    const group = new Set<string>();
    const unlinkLinkIds = new Set<string>();
    for (const id of ids) {
      const target = state.clips.find((c) => c.id === id);
      if (!target) continue;
      if (target.kind === 'audio') {
        group.add(target.id);
        if (state.relink && target.linkId) {
          state.clips
            .filter((c) => c.linkId === target.linkId && c.kind === 'audio')
            .forEach((c) => group.add(c.id));
          unlinkLinkIds.add(target.linkId);
        }
      } else {
        idsInLinkedGroup(target, state.clips, state.relink).forEach((g) => group.add(g));
      }
    }
    if (!group.size) return;

    get().commit(ripple ? 'Ripple delete' : group.size > 1 ? `Delete ${group.size} clips` : 'Delete clip');
    let next = state.clips
      .filter((c) => !group.has(c.id))
      .map((c) =>
        c.linkId && unlinkLinkIds.has(c.linkId) ? { ...c, linkId: undefined } : c,
      );
    const deleted = state.clips.filter((c) => group.has(c.id));
    const pictureTracks = new Set(
      deleted.filter((c) => isMagnetRippleKind(c.kind)).map((c) => c.trackId),
    );
    const aRollId = aRollVideoTrackId(state.tracks);
    const magnetRelink = state.relink && !!aRollId && pictureTracks.has(aRollId)
      && trackMagnet(state.magnet, state.tracks, aRollId);
    if (ripple) {
      for (const tid of new Set(deleted.map((c) => c.trackId))) {
        if (pictureTracks.has(tid) && trackMagnet(state.magnet, state.tracks, tid)) continue;
        if (magnetRelink && state.tracks.some((t) => t.id === tid && (t.kind === 'audio' || t.kind === 'text'))) continue;
        next = rippleCloseDeletedOnTrack(next, deleted, tid, state.dividers, true);
      }
    }
    if (state.magnet || ripple) {
      // Ripple-close holes left by removed picture. With Relink on, apply the
      // same A-roll time ranges to every audio/text row so narration slides
      // with picture on its existing channels â€” never spill to A2+ just to
      // "fit" a ripple that should stay collision-free on one lane.
      if (pictureTracks.size) {
        for (const tid of pictureTracks) {
          // A row with its own magnet off keeps the hole the delete left.
          if (!trackMagnet(state.magnet, state.tracks, tid)) continue;
          next = rippleCloseDeletedOnTrack(next, deleted, tid, state.dividers);
        }
        if (state.relink) {
          const aRollGone = aRollId && trackMagnet(state.magnet, state.tracks, aRollId)
            ? deleted.filter((c) => isMagnetRippleKind(c.kind) && c.trackId === aRollId)
            : [];
          if (aRollGone.length) {
            const ranges = mergeClipTimeRanges(aRollGone);
            for (const t of state.tracks) {
              if (t.kind !== 'audio' && t.kind !== 'text') continue;
              next = rippleCloseTimeRangesOnTrack(next, ranges, t.id, state.dividers);
            }
          }
        }
      }
    }
    if (ripple) {
      const beforePack = next;
      for (const tid of pictureTracks) {
        next = packMagnetVideoTrack(next, state.tracks, tid, state.dividers, state.magnet);
      }
      if (state.relink) next = followVideoDisplacement(beforePack, next, state.tracks);
    }
    // Deletion keeps every remaining clip on its current channel.
    const snappedAudio = ensureAudioNoSameTrackOverlap(state.tracks, next, new Set());
    const snapped = ensureVideoNoSameTrackOverlap(snappedAudio.tracks, snappedAudio.clips, new Set());
    set({
      tracks: snapped.tracks,
      clips: snapped.clips,
      selectedClipId: null,
      selectedClipIds: [],
      selectedTransitionId: null,
    });
  },

  copySelected: () => {
    const state = get();
    const ids = state.selectedClipIds.length
      ? state.selectedClipIds
      : state.selectedClipId
        ? [state.selectedClipId]
        : [];
    if (!ids.length) return;

    // Same grouping as delete for audio (no picture pull-in); video/image
    // pulls linked companions so A/V pairs stay together on paste.
    const group = new Set<string>();
    for (const id of ids) {
      const target = state.clips.find((c) => c.id === id);
      if (!target) continue;
      if (target.kind === 'audio') {
        group.add(target.id);
        if (state.relink && target.linkId) {
          state.clips
            .filter((c) => c.linkId === target.linkId && c.kind === 'audio')
            .forEach((c) => group.add(c.id));
        }
      } else {
        idsInLinkedGroup(target, state.clips, state.relink).forEach((g) => group.add(g));
      }
    }
    if (!group.size) return;

    const payload = state.clips
      .filter((c) => group.has(c.id))
      .slice()
      .sort((a, b) => a.startFrame - b.startFrame || a.id.localeCompare(b.id))
      .map((c) => ({ ...c }));
    const lanes: Record<string, number> = {};
    for (const c of payload) {
      const track = state.tracks.find((t) => t.id === c.trackId);
      if (!track) continue;
      const lane = laneTracks(state.tracks, track.kind).findIndex((t) => t.id === track.id);
      if (lane >= 0) lanes[c.id] = lane;
    }
    set({
      clipClipboard: payload,
      clipClipboardLanes: lanes,
      clipClipboardMeta: clipboardMetaFor(payload, state.assets, state.sequences, state.settings.fps),
    });
  },

  cutSelected: () => {
    get().copySelected();
    if (!get().clipClipboard.length) return;
    get().deleteSelected();
  },

  pasteClipboard: () => {
    const state = get();
    if (!state.clipClipboard.length) return;
    // Another project may run at another fps or lack the copied media/sections.
    const plan = adaptClipboardForPaste(state.clipClipboard, state.clipClipboardMeta, {
      fps: state.settings.fps,
      assets: state.assets,
      sequences: state.sequences,
    });
    const payload = plan.clips;

    const origin = Math.min(...payload.map((c) => c.startFrame));
    const pasteAt = Math.max(0, state.playhead);

    get().commit(payload.length > 1 ? `Paste ${payload.length} clips` : 'Paste clip');

    const linkMap = new Map<string, string>();
    const syncMap = new Map<string, string>();
    const trackMap = new Map<string, string>();
    const wantKind = (kind: TimelineClip['kind']): Track['kind'] =>
      kind === 'audio' ? 'audio' : kind === 'text' ? 'text' : 'video';

    const resolveTrack = (clip: TimelineClip, tracks: Track[]): string => {
      const cached = trackMap.get(clip.trackId);
      if (cached) return cached;
      const kind = wantKind(clip.kind);
      const existing = tracks.find((t) => t.id === clip.trackId);
      let trackId: string | undefined =
        existing && existing.kind === kind && !existing.locked
          ? existing.id
          : tracks.find((t) => t.kind === kind && !t.locked)?.id;
      if (!trackId) {
        const n = tracks.filter((t) => t.kind === kind).length + 1;
        const prefix = kind === 'audio' ? 'a' : kind === 'text' ? 't' : 'v';
        const label = kind === 'audio' ? `A${n}` : kind === 'text' ? `T${n}` : `V${n}`;
        const track: Track = {
          id: `track-${prefix}${n}-${uuid().slice(0, 8)}`,
          name: label,
          kind,
          locked: false,
          muted: false,
        };
        tracks.push(track);
        trackId = track.id;
      }
      trackMap.set(clip.trackId, trackId);
      return trackId;
    };

    let tracks = [...state.tracks];

    // Keep the copied channel layout: each clip goes to the lane it came from
    // (V1 -> V1, V2 -> V2...), channels are created when missing, and when a
    // lane cannot take the paste (locked, or busy with magnet off) the whole
    // kind's block moves up together so the stacking between channels holds.
    const laneOf = (clip: TimelineClip): number | undefined => state.clipClipboardLanes?.[clip.id];
    const spanOf = (clip: TimelineClip) => {
      const start = pasteAt + (clip.startFrame - origin);
      return { start, end: start + clip.durationFrames };
    };
    const laneShift = new Map<Track['kind'], number>();
    for (const kind of ['video', 'audio', 'text'] as Track['kind'][]) {
      const items = payload.filter((c) => wantKind(c.kind) === kind && typeof laneOf(c) === 'number');
      if (!items.length) continue;
      let shift = 0;
      for (; shift < 64; shift++) {
        const lanes = laneTracks(tracks, kind);
        const fits = items.every((c) => {
          const lane = lanes[(laneOf(c) as number) + shift];
          if (!lane) return true;
          if (lane.locked) return false;
          if (trackMagnet(state.magnet, tracks, lane.id)) return true;
          const { start, end } = spanOf(c);
          return !state.clips.some(
            (o) => o.trackId === lane.id && o.startFrame < end && start < o.startFrame + o.durationFrames,
          );
        });
        if (fits) break;
      }
      laneShift.set(kind, shift);
      const top = Math.max(...items.map((c) => (laneOf(c) as number) + shift));
      while (laneTracks(tracks, kind).length <= top) {
        tracks = orderTracks([...tracks, makeKindTrack(tracks, kind)]);
      }
    }

    const incoming: TimelineClip[] = payload.map((clip) => {
      const lane = laneOf(clip);
      const kind = wantKind(clip.kind);
      const trackId =
        typeof lane === 'number'
          ? laneTracks(tracks, kind)[lane + (laneShift.get(kind) || 0)].id
          : resolveTrack(clip, tracks);
      let linkId = clip.linkId;
      if (linkId) {
        if (!linkMap.has(linkId)) linkMap.set(linkId, `paste-${uuid().slice(0, 8)}`);
        linkId = linkMap.get(linkId);
      }
      let syncGroupId = clip.syncGroupId;
      if (syncGroupId) {
        if (!syncMap.has(syncGroupId)) syncMap.set(syncGroupId, `paste-sync-${uuid().slice(0, 8)}`);
        syncGroupId = syncMap.get(syncGroupId);
      }
      const next: TimelineClip = {
        ...clip,
        id: uuid(),
        trackId,
        startFrame: pasteAt + (clip.startFrame - origin),
      };
      if (linkId) next.linkId = linkId;
      else delete next.linkId;
      if (syncGroupId) next.syncGroupId = syncGroupId;
      else delete next.syncGroupId;
      return next;
    });

    tracks = orderTracks(tracks);
    // Magnet ON: shift later clips on each destination track so a paste at the
    // playhead inserts instead of stacking on top of the existing edit.
    let baseClips = state.clips;
    if (state.magnet) {
      // Only rows that still have magnet make room; an opted-out row takes the
      // paste on top, the way it would with magnet off.
      const rippling = incoming.filter((c) => trackMagnet(state.magnet, tracks, c.trackId));
      baseClips = rippleExistingForInsert(state.clips, rippling, pasteAt);
    }
    // Audio avoids stacking via placeAudioClips; picture/text keep free-move
    // overlaps resolved on drop by rippleTrackAfterMove (magnet on; noflip).
    const audioIncoming = incoming.filter((c) => c.kind === 'audio');
    const otherIncoming = incoming.filter((c) => c.kind !== 'audio');
    let clips: TimelineClip[] = [...baseClips, ...otherIncoming];
    let placedAll: TimelineClip[] = [...otherIncoming];
    if (audioIncoming.length) {
      const placement = placeAudioClips(tracks, clips, audioIncoming);
      tracks = placement.tracks;
      clips = placement.clips;
      placedAll = [...otherIncoming, ...placement.placed];
    }

    // Magnet ON: pack A-roll after paste. Do not collapse overlay gaps.
    if (state.magnet) {
      const packed = packVideoTracks(clips, tracks, state.relink, state.dividers);
      clips = packed.clips;
      tracks = packed.tracks;
    }

    const selectedClipIds = placedAll.map((c) => c.id);
    set({
      ...(plan.addAssets.length ? { assets: [...state.assets, ...plan.addAssets] } : {}),
      ...(plan.addSequences.length ? { sequences: [...state.sequences, ...plan.addSequences] } : {}),
      tracks,
      clips,
      selectedClipIds,
      selectedClipId: selectedClipIds[selectedClipIds.length - 1] ?? null,
      selectedAssetId: null,
      selectedAssetIds: [],
    });
  },

  nudgeSelected: (frames) => {
    const state = get();
    const id = state.selectedClipId;
    if (!id) {
      set({ playhead: Math.max(0, state.playhead + frames) });
      return;
    }
    const clip = state.clips.find((c) => c.id === id);
    if (!clip) return;
    get().commit('Nudge');
    const originStart = clip.startFrame;
    get().moveClip(clip.id, clip.startFrame + frames, clip.trackId);
    get().finishClipMove(clip.id, originStart);
  },

  closeGapsOnTrack: (trackId) => {
    get().commit('Close gaps');
    const before = get().clips;
    let packed = packTrack(before, trackId, get().dividers);
    if (get().relink) {
      const spilled = relinkFollowWithAudioSpill(before, packed, get().tracks);
      set({ tracks: spilled.tracks, clips: spilled.clips });
      return;
    }
    set({ clips: packed });
  },

  closeGap: (trackId, startFrame, endFrame) => {
    const state = get();
    const track = state.tracks.find((t) => t.id === trackId);
    if (!track || !trackShowsGapFill(track, state.magnet)) return;
    const adjacentOnly = track.kind === 'audio';
    if (!closeGapInClips(state.clips, trackId, startFrame, endFrame, state.dividers, adjacentOnly)) return;
    get().commit('Close gap');
    const before = get().clips;
    let next = closeGapInClips(before, trackId, startFrame, endFrame, get().dividers, adjacentOnly);
    if (!next) return;
    if (get().relink && track.kind === 'video') {
      const spilled = relinkFollowWithAudioSpill(before, next, get().tracks);
      set({ tracks: spilled.tracks, clips: spilled.clips });
      return;
    }
    set({ clips: next });
  },

  addTrackDivider: (trackId, frame) => {
    const state = get();
    const track = state.tracks.find((t) => t.id === trackId);
    if (!track || track.locked) return null;
    const at = Math.max(0, Math.round(frame));
    if (!Number.isFinite(at)) return null;
    const existing = state.dividers.find((d) => d.trackId === trackId && d.frame === at);
    if (existing) return existing.id;
    get().commit('Add divider');
    const id = uuid();
    set({ dividers: [...get().dividers, { id, trackId, frame: at }] });
    return id;
  },

  removeTrackDivider: (id) => {
    if (!get().dividers.some((d) => d.id === id)) return;
    get().commit('Remove divider');
    set({ dividers: get().dividers.filter((d) => d.id !== id) });
  },

  toggleTrackFlag: (trackId, flag) =>
    set({
      tracks: get().tracks.map((t) => (t.id === trackId ? { ...t, [flag]: !t[flag] } : t)),
    }),

  setTrackMagnet: (trackId, on) => {
    const state = get();
    const track = state.tracks.find((t) => t.id === trackId);
    if (!track) return;
    const effective = trackMagnet(state.magnet, state.tracks, trackId);
    if (effective === on) return;
    get().commit(on ? `Magnet on for ${track.name}` : `Magnet off for ${track.name}`);
    const tracks = state.tracks.map((t) => {
      if (t.id !== trackId) return t;
      const next = { ...t };
      // Match global => inherit (clear). Differ => store an explicit override.
      if (on === state.magnet) delete next.magnet;
      else next.magnet = on;
      return next;
    });
    // Turning a row on: pack that row now (works even when global magnet is off).
    if (on && track.kind === 'video') {
      const packed = packVideoTracks(state.clips, tracks, state.relink, state.dividers, state.magnet);
      set({ tracks: packed.tracks, clips: packed.clips, snapGuideFrame: null });
      return;
    }
    set({ tracks, snapGuideFrame: null });
  },

  setClipMask: (clipIds, mask) => {
    const state = get();
    const ids = new Set(clipIds);
    const locked = new Set(state.tracks.filter((t) => t.locked).map((t) => t.id));
    const clean = sanitizeMask(mask);
    const hit = new Set(
      state.clips.filter((c) => ids.has(c.id) && takesEffects(c) && !locked.has(c.trackId)).map((c) => c.id),
    );
    if (!hit.size) return;
    get().commit(clean ? `${clean.shape === 'circle' ? 'Circle' : 'Rectangle'} mask` : 'Remove mask');
    set({
      clips: get().clips.map((c) => {
        if (!hit.has(c.id)) return c;
        const next = { ...c };
        if (clean) next.mask = { ...clean };
        else delete next.mask;
        return next;
      }),
    });
  },

  patchClipMask: (clipIds, patch) => {
    const ids = new Set(clipIds);
    let changed = false;
    const clips = get().clips.map((c) => {
      if (!ids.has(c.id) || !c.mask) return c;
      const next = sanitizeMask({ ...c.mask, ...patch });
      if (!next) return c;
      changed = true;
      return { ...c, mask: next };
    });
    if (changed) set({ clips });
  },

  setMaskEditing: (on) => {
    if (get().maskEditing !== on) set({ maskEditing: on });
  },

  setEditingTextClip: (id) => {
    if (get().editingTextClipId !== id) set({ editingTextClipId: id });
  },

  applyEffect: (clipIds, effectId, amount) => {
    const spec = effectSpec(effectId);
    if (!spec) return 0;
    const state = get();
    const ids = new Set(clipIds);
    const locked = new Set(state.tracks.filter((t) => t.locked).map((t) => t.id));
    const targets = state.clips.filter((c) => ids.has(c.id) && takesEffects(c) && !locked.has(c.trackId));
    if (!targets.length) return 0;
    get().commit(targets.length > 1 ? `${spec.label} on ${targets.length} clips` : spec.label);
    const hit = new Set(targets.map((c) => c.id));
    set({
      clips: get().clips.map((c) => (hit.has(c.id) ? { ...c, effects: withEffect(c.effects, effectId, amount) } : c)),
    });
    return targets.length;
  },

  setEffectAmount: (clipIds, effectId, amount) => {
    const ids = new Set(clipIds);
    const value = Math.min(1, Math.max(0, Number.isFinite(amount) ? amount : 0));
    let changed = false;
    const clips = get().clips.map((c) => {
      if (!ids.has(c.id) || !c.effects?.some((e) => e.id === effectId)) return c;
      changed = true;
      return { ...c, effects: c.effects.map((e) => (e.id === effectId ? { ...e, amount: value } : e)) };
    });
    if (changed) set({ clips });
  },

  removeEffect: (clipIds, effectId) => {
    const ids = new Set(clipIds);
    const hit = new Set(
      get().clips.filter((c) => ids.has(c.id) && c.effects?.some((e) => e.id === effectId)).map((c) => c.id),
    );
    if (!hit.size) return;
    get().commit(`Remove ${effectSpec(effectId)?.label || 'effect'}`);
    set({
      clips: get().clips.map((c) => {
        if (!hit.has(c.id)) return c;
        const next = { ...c };
        const effects = (c.effects || []).filter((e) => e.id !== effectId);
        if (effects.length) next.effects = effects;
        else delete next.effects;
        return next;
      }),
    });
  },

  copyEffects: (clipId) => {
    const clip = get().clips.find((c) => c.id === clipId);
    if (!clip || clip.kind === 'audio') return false;
    set({ effectsClipboard: { from: clip.name, props: copyEffectsFrom(clip) } });
    return true;
  },

  pasteEffects: (clipIds) => {
    const copied = get().effectsClipboard;
    if (!copied) return 0;
    const state = get();
    const ids = new Set(clipIds);
    const locked = new Set(state.tracks.filter((t) => t.locked).map((t) => t.id));
    const targets = state.clips.filter((c) => ids.has(c.id) && c.kind !== 'audio' && !locked.has(c.trackId));
    if (!targets.length) return 0;
    get().commit(targets.length > 1 ? `Paste effects on ${targets.length} clips` : 'Paste effects');
    const hit = new Set(targets.map((c) => c.id));
    set({ clips: get().clips.map((c) => (hit.has(c.id) ? pasteEffectsOnto(c, copied.props) : c)) });
    return targets.length;
  },

  setCaptions: (cues, lookId) => {
    const look = textLookSpec(lookId) || textLookSpec('caption');
    if (!look) return 0;
    const state = get();
    const valid = cues.filter((c) => c.durationFrames >= 1 && c.text.trim());
    if (!valid.length) return 0;
    get().commit('Auto captions');
    const oldCaptionTracks = new Set(state.clips.filter((c) => c.caption).map((c) => c.trackId));
    let tracks = state.tracks;
    const clips = state.clips.filter((c) => !c.caption);
    // Reuse the row the last captions sat on (or one named Captions) when it
    // is now empty; otherwise a fresh text row, so captions never land on
    // top of a title.
    let track = tracks.find((t) => t.kind === 'text' && !t.locked
      && (oldCaptionTracks.has(t.id) || t.name === 'Captions')
      && !clips.some((c) => c.trackId === t.id));
    if (!track) {
      track = { id: `track-captions-${uuid().slice(0, 8)}`, name: 'Captions', kind: 'text', locked: false, muted: false, customName: true };
      tracks = orderTracks([...tracks, track]);
    }
    const base = textClipFromLook(look, state.settings.fps, state.settings.height);
    const made: TimelineClip[] = valid.map((cue) => ({
      ...base,
      id: uuid(),
      trackId: track!.id,
      name: 'Caption',
      text: cue.text.trim(),
      caption: true,
      startFrame: Math.max(0, Math.round(cue.startFrame)),
      durationFrames: Math.max(1, Math.round(cue.durationFrames)),
    }));
    set({ tracks, clips: [...clips, ...made] });
    return made.length;
  },

  setCaptionStyle: (lookId) => {
    const look = textLookSpec(lookId);
    if (!look) return;
    const state = get();
    if (!state.clips.some((c) => c.caption)) return;
    get().commit('Caption style');
    const base = textClipFromLook(look, state.settings.fps, state.settings.height);
    set({
      clips: get().clips.map((c) => c.caption
        ? {
            ...c, textLook: look.id, textMotion: base.textMotion, fontSize: base.fontSize,
            color: base.color, accentColor: base.accentColor, posX: base.posX, posY: base.posY,
          }
        : c),
    });
  },

  removeCaptions: () => {
    const state = get();
    if (!state.clips.some((c) => c.caption)) return;
    get().commit('Remove captions');
    const gone = new Set(state.clips.filter((c) => c.caption).map((c) => c.id));
    set({
      clips: state.clips.filter((c) => !gone.has(c.id)),
      selectedClipIds: state.selectedClipIds.filter((id) => !gone.has(id)),
      selectedClipId: state.selectedClipId && gone.has(state.selectedClipId) ? null : state.selectedClipId,
    });
  },

  addTextFromLook: (lookId, opts) => {
    const look = textLookSpec(lookId);
    if (!look) return null;
    const state = get();
    const placedAt =
      opts?.posX !== undefined || opts?.posY !== undefined
        ? { posX: opts.posX ?? 0, posY: opts.posY ?? 0 }
        : undefined;
    const base = textClipFromLook(look, state.settings.fps, state.settings.height, placedAt);
    const start = Math.max(0, Math.round(opts?.startFrame ?? state.playhead));
    const end = start + base.durationFrames;
    get().commit(`Add ${look.label} text`);
    const freeFor = (trackId: string) =>
      !get().clips.some((c) => c.trackId === trackId && c.startFrame < end && start < c.startFrame + c.durationFrames);
    let trackId = orderTracks(get().tracks)
      .filter((t) => t.kind === 'text' && !t.locked && !isChapterLabelTrack(t))
      .find((t) => freeFor(t.id))?.id;
    if (!trackId) {
      let n = 1;
      while (get().tracks.some((t) => t.name === `T${n}`)) n++;
      const track: Track = { id: `track-t${n}-${uuid().slice(0, 8)}`, name: `T${n}`, kind: 'text', locked: false, muted: false };
      set({ tracks: orderTracks([...get().tracks, track]) });
      trackId = track.id;
    }
    const clip: TimelineClip = { ...base, id: uuid(), trackId, startFrame: start };
    set({
      clips: [...get().clips, clip],
      selectedClipId: clip.id,
      selectedClipIds: [clip.id],
      selectedAssetId: null,
      selectedAssetIds: [],
    });
    return clip;
  },

  renameTrack: (trackId, name) => {
    const trimmed = (name || '').trim();
    if (!trimmed) return;
    const state = get();
    const track = state.tracks.find((t) => t.id === trackId);
    if (!track || track.name === trimmed) return;
    get().commit(`Rename ${track.name} to ${trimmed}`);
    set({
      tracks: orderTracks(
        state.tracks.map((t) =>
          t.id === trackId ? { ...t, name: trimmed, customName: true } : t,
        ),
      ),
    });
  },

  detachAudio: (clipIds) => {
    const state = get();
    const wanted = clipIds?.length
      ? clipIds
      : state.selectedClipIds.length
        ? state.selectedClipIds
        : state.selectedClipId
          ? [state.selectedClipId]
          : [];
    const assetsById = new Map(state.assets.map((a) => [a.id, a]));
    const targets = state.clips.filter(
      (c) =>
        wanted.includes(c.id) &&
        c.kind === 'video' &&
        !c.audioDetached &&
        assetsById.get(c.assetId || '')?.hasAudio !== false,
    );
    if (!targets.length) return [];

    get().commit(targets.length > 1 ? `Detach audio (${targets.length} clips)` : 'Detach audio');

    let tracks = [...state.tracks];
    let clips = [...state.clips];
    const created: TimelineClip[] = [];
    const overlaps = (trackId: string, start: number, dur: number) =>
      clips.some(
        (c) => c.trackId === trackId && c.startFrame < start + dur && c.startFrame + c.durationFrames > start,
      );

    for (const clip of targets) {
      // First audio track with room under this clip, else a fresh one. Stacked
      // video (V1 over V2) would otherwise pile two soundtracks onto A1.
      let trackId = tracks.find(
        (t) => t.kind === 'audio' && !t.locked && !overlaps(t.id, clip.startFrame, clip.durationFrames),
      )?.id;
      if (!trackId) {
        const n = tracks.filter((t) => t.kind === 'audio').length + 1;
        const track: Track = { id: `track-a${n}-${uuid().slice(0, 8)}`, name: `A${n}`, kind: 'audio', locked: false, muted: false };
        tracks = orderTracks([...tracks, track]);
        trackId = track.id;
      }
      const audio: TimelineClip = {
        ...clip,
        id: uuid(),
        // Its own link so Relink does not glue it straight back to the picture - 
        // being able to slip one against the other is the point of detaching.
        linkId: `detached-${uuid().slice(0, 8)}`,
        kind: 'audio',
        trackId,
        name: `${clip.name.replace(/ \(audio\)$/, '')} (audio)`,
        freeze: undefined,
        audioDetached: undefined,
        text: undefined,
        fontSize: undefined,
      };
      clips = clips.map((c) => (c.id === clip.id ? { ...c, volume: 0, audioDetached: true } : c));
      clips.push(audio);
      created.push(audio);
    }

    set({
      tracks,
      clips,
      selectedClipIds: created.map((c) => c.id),
      selectedClipId: created[created.length - 1].id,
    });
    return created;
  },

  setClipsVolume: (clipIds, volume) => {
    const ids = new Set(clipIds);
    const gain = Math.max(0, Math.min(2, volume));
    if (!get().clips.some((c) => ids.has(c.id))) return;
    get().commit(gain === 0 ? 'Mute' : 'Set volume');
    set({ clips: get().clips.map((c) => (ids.has(c.id) ? { ...c, volume: gain } : c)) });
  },

  setMagnet: (on) => {
    if (!on) {
      set({ magnet: false, snapGuideFrame: null });
      return;
    }
    const state = get();
    set({
      magnet: true,
      snapGuideFrame: state.snapGuideFrame,
      ...(() => { const packed = packVideoTracks(get().clips, get().tracks, get().relink, get().dividers, true); return { tracks: packed.tracks, clips: packed.clips }; })(),
    });
  },
  setRelink: (on) => set({ relink: on }),
  toggleMagnet: () => {
    const state = get();
    const next = !state.magnet;
    if (!next) {
      set({ magnet: false, snapGuideFrame: null });
      return;
    }
    set({
      magnet: true,
      snapGuideFrame: state.snapGuideFrame,
      ...(() => { const packed = packVideoTracks(get().clips, get().tracks, get().relink, get().dividers, true); return { tracks: packed.tracks, clips: packed.clips }; })(),
    });
  },
  toggleRelink: () => set({ relink: !get().relink }),

  setScrubbing: (on) => {
    if (get().scrubbing !== on) set({ scrubbing: on });
  },

  setSelectedClip: (id) => set({ selectedClipId: id, selectedClipIds: id ? [id] : [], selectedTransitionId: null, selectedAssetId: null, selectedAssetIds: [] }),

  setSelectedClips: (ids, anchor) =>
    set({ selectedClipIds: ids, selectedClipId: anchor ?? ids[ids.length - 1] ?? null, selectedTransitionId: null, selectedAssetId: null, selectedAssetIds: [] }),

  setSelectedTransition: (id) =>
    set({
      selectedTransitionId: id,
      selectedClipId: null,
      selectedClipIds: [],
      selectedAssetId: null,
      selectedAssetIds: [],
    }),

  toggleSelectedClip: (id) => {
    const current = get().selectedClipIds;
    const next = current.includes(id) ? current.filter((c) => c !== id) : [...current, id];
    set({ selectedClipIds: next, selectedClipId: next.length ? id : null, selectedTransitionId: null, selectedAssetId: null, selectedAssetIds: [] });
  },

  selectRangeTo: (id) => {
    const { clips, selectedClipId } = get();
    const target = clips.find((c) => c.id === id);
    if (!target) return;
    const anchor = clips.find((c) => c.id === selectedClipId);
    // No anchor yet, or anchor is on another track - fall back to a plain select.
    if (!anchor || anchor.trackId !== target.trackId) {
      set({ selectedClipId: id, selectedClipIds: [id], selectedTransitionId: null, selectedAssetId: null, selectedAssetIds: [] });
      return;
    }
    const lo = Math.min(anchor.startFrame, target.startFrame);
    const hi = Math.max(
      anchor.startFrame + anchor.durationFrames,
      target.startFrame + target.durationFrames,
    );
    const ids = clips
      .filter(
        (c) =>
          c.trackId === target.trackId &&
          c.startFrame < hi &&
          c.startFrame + c.durationFrames > lo,
      )
      .sort((a, b) => a.startFrame - b.startFrame)
      .map((c) => c.id);
    set({ selectedClipIds: ids, selectedClipId: id, selectedTransitionId: null, selectedAssetId: null, selectedAssetIds: [] });
  },

  selectTrack: (trackId) => {
    const ids = get()
      .clips.filter((c) => c.trackId === trackId)
      .sort((a, b) => a.startFrame - b.startFrame)
      .map((c) => c.id);
    set({ selectedClipIds: ids, selectedClipId: ids[ids.length - 1] ?? null, selectedTransitionId: null, selectedAssetId: null, selectedAssetIds: [] });
  },

  replaceClips: (clips) =>
    set((s) => ({
      clips,
      selectedClipId: null,
      selectedClipIds: [],
      // A transition whose clips are gone has nothing to join.
      transitions: pruneTransitions(s.transitions, clips),
    })),

  reorderTimelineTabs: (fromId, toId, side) => {
    const state = get();
    const tabs = timelineTabsFor(state.sequences, state.clips, state.activeSequenceId);
    if (tabs.length < 2) return;
    const ordered = reorderIdList(tabs.map((t) => t.id), fromId, toId, side);
    if (!ordered) return;
    const rootSet = new Set(tabs.map((t) => t.id));
    let i = 0;
    const next = state.sequences.map((seq) => {
      if (!rootSet.has(seq.id)) return seq;
      const id = ordered[i++];
      return state.sequences.find((x) => x.id === id) || seq;
    });
    get().commit('Reorder timelines');
    set({ sequences: next });
  },

  reorderSectionTabs: (fromId, toId, side) => {
    const state = get();
    const nav = sectionTabsFor(state.activeSequenceId, state.sequences, state.clips);
    if (fromId === nav.mainId || toId === nav.mainId) return;
    const sectionIds = nav.tabs.filter((t) => t.id !== nav.mainId).map((t) => t.id);
    if (sectionIds.length < 2) return;
    if (!sectionIds.includes(fromId) || !sectionIds.includes(toId)) return;
    const ordered = reorderIdList(sectionIds, fromId, toId, side);
    if (!ordered) return;

    get().commit('Reorder sections');

    const childSet = new Set(sectionIds);
    let ci = 0;
    let sequences = state.sequences.map((seq) => {
      if (!childSet.has(seq.id)) return seq;
      const id = ordered[ci++];
      return state.sequences.find((x) => x.id === id) || seq;
    });

    const applyMainClips = (mainClips: TimelineClip[]): TimelineClip[] => {
      const bySection = new Map<string, TimelineClip>();
      for (const c of mainClips) {
        if (c.kind === 'compound' && c.sequenceId && ordered.includes(c.sequenceId) && !bySection.has(c.sequenceId)) {
          bySection.set(c.sequenceId, c);
        }
      }
      const movers = ordered.map((id) => bySection.get(id)).filter(Boolean) as TimelineClip[];
      if (movers.length < 2) return mainClips;
      const startAt = Math.min(...movers.map((c) => c.startFrame));
      const nextStart = new Map<string, number>();
      let at = startAt;
      for (const c of movers) {
        nextStart.set(c.id, at);
        at += c.durationFrames;
      }
      return mainClips.map((c) => {
        const ns = nextStart.get(c.id);
        return ns === undefined || ns === c.startFrame ? c : { ...c, startFrame: ns };
      });
    };

    if (state.activeSequenceId === nav.mainId) {
      const clips = applyMainClips(state.clips);
      set({ sequences, clips });
      return;
    }
    sequences = sequences.map((seq) => {
      if (seq.id !== nav.mainId) return seq;
      return { ...seq, clips: applyMainClips(seq.clips || []) };
    });
    set({ sequences });
  },

  addSequence: (name) => {
    settleHistoryStep();
    const state = get();
    parkSequenceHistory(state.activeSequenceId, state.past, state.future, state.lastHistoryLabel);
    const id = uuid();
    const label = name || uniqueSequenceName('Timeline', state.sequences);
    // Park the open timeline before its arrays are swapped out from under it.
    const parked = state.sequences.map((s) =>
      s.id === state.activeSequenceId
        ? parkLiveSequence(s, state)
        : s,
    );
    set({
      sequences: [...parked, { id, name: label, role: 'timeline', tracks: [], clips: [], transitions: [], dividers: [] }],
      activeSequenceId: id,
      tracks: createDefaultTracks(),
      clips: [],
      transitions: [],
      dividers: [],
      selectedClipId: null,
      selectedClipIds: [],
      playhead: 0,
      isPlaying: false,
      viewRestoreToken: state.viewRestoreToken + 1,
      // History is per-timeline; carrying the previous one's undo stack across
      // would let Ctrl+Z resurrect clips into a timeline they never belonged to.
      past: [],
      future: [],
      lastHistoryLabel: null,
    });
    return id;
  },

  makeCompoundFromSelection: (clipIds) => get().createSectionFromSelection(clipIds),

  createEmptySection: (name, opts) => {
    const state = get();
    const open = opts?.open !== false;
    const mainId = opts?.mainId && state.sequences.some((seq) => seq.id === opts.mainId)
      ? opts.mainId
      : resolveMainSequenceId(state.activeSequenceId, state.sequences, state.clips);
    if (!mainId) return null;
    const main = state.sequences.find((seq) => seq.id === mainId);
    if (!main) return null;

    get().commit('Create section');

    const seqId = uuid();
    const label = (name && name.trim()) || uniqueSequenceName('Section', state.sequences);
    const durationFrames = Math.max(1, Math.round((state.settings?.fps || 30) * 5));
    const onMain = state.activeSequenceId === mainId;
    const mainTracks = onMain
      ? state.tracks
      : orderTracks(main.tracks?.length ? main.tracks : createDefaultTracks());
    const mainClips = onMain ? state.clips : main.clips || [];
    const videoTrack =
      mainTracks.find((t) => t.kind === 'video' && !t.locked)?.id ||
      mainTracks.find((t) => t.kind === 'video')?.id ||
      mainTracks[0]?.id ||
      'track-v1';
    // Drop the holder at the playhead when editing Main; otherwise at the end of Main.
    const startFrame = onMain && open
      ? Math.max(0, Math.round(state.playhead))
      : mainClips.reduce((end, c) => Math.max(end, c.startFrame + c.durationFrames), 0);
    const compound: TimelineClip = {
      id: uuid(),
      kind: 'compound',
      sequenceId: seqId,
      trackId: videoTrack,
      name: label,
      startFrame,
      durationFrames,
      trimBefore: 0,
      volume: 1,
    };
    const section: Sequence = {
      id: seqId,
      name: label,
      role: 'section',
      parentSequenceId: mainId,
      tracks: createDefaultTracks(),
      clips: [],
      transitions: [],
      dividers: [],
    };
    const nextMainClips: TimelineClip[] = [...mainClips, compound];
    let sequences: Sequence[] = state.sequences.map((seq) =>
      seq.id === mainId
        ? {
            ...seq,
            clips: nextMainClips,
            tracks: mainTracks,
            transitions: onMain ? state.transitions : seq.transitions || [],
            dividers: onMain ? state.dividers : seq.dividers || [],
          }
        : seq,
    );
    sequences = [...sequences, section];
    // Stay on Main visually for a beat is worse UX - open the empty section to edit.
    set({
      sequences,
      ...(onMain
        ? {
            clips: nextMainClips,
            ...(open ? { selectedClipId: compound.id, selectedClipIds: [compound.id] } : {}),
            transitions: pruneTransitions(state.transitions, nextMainClips),
          }
        : {}),
    });
    if (open) get().switchSequence(seqId);
    return seqId;
  },

  createSectionFromSelection: (clipIds, name) => {
    const state = get();
    // Sections may nest: an existing section/compound can be part of the selection.
    const group = state.clips.filter((c) => clipIds.includes(c.id));
    if (group.length < 1) return null;

    const boundStart = Math.min(...group.map((c) => c.startFrame));
    const boundEnd = Math.max(...group.map((c) => c.startFrame + c.durationFrames));
    const anchor = group.find((c) => c.id === state.selectedClipId) || group[0];

    const seqId = uuid();
    const innerClips = group.map((c) => ({ ...c, startFrame: c.startFrame - boundStart }));
    const usedTrackIds = new Set(innerClips.map((c) => c.trackId));
    const innerTracks = state.tracks.filter((t) => usedTrackIds.has(t.id));

    get().commit('Create section');

    const label = (name && name.trim()) || uniqueSequenceName('Section', state.sequences);
    const compound: TimelineClip = {
      id: uuid(),
      kind: 'compound',
      sequenceId: seqId,
      trackId: anchor.trackId,
      name: label,
      startFrame: boundStart,
      durationFrames: boundEnd - boundStart,
      trimBefore: 0,
      volume: 1,
    };
    const groupIds = new Set(group.map((c) => c.id));
    const nextClips = [...state.clips.filter((c) => !groupIds.has(c.id)), compound];

    set({
      sequences: [
        ...state.sequences,
        {
          id: seqId,
          name: label,
          role: 'section',
          parentSequenceId: state.activeSequenceId,
          tracks: innerTracks,
          clips: innerClips,
          transitions: [],
          dividers: [],
        },
      ],
      clips: nextClips,
      selectedClipId: compound.id,
      selectedClipIds: [compound.id],
      transitions: pruneTransitions(state.transitions, nextClips),
    });
    return seqId;
  },

  switchSequence: (id, fromClipId) => {
    // An edit that opens what it made (a new section) is done by now; leaving
    // the timeline is not part of it.
    settleHistoryStep();
    const state = get();
    if (id === state.activeSequenceId) return;
    const target = state.sequences.find((s) => s.id === id);
    if (!target) return;
    const entryClip = state.clips.find((clip) =>
      clip.kind === 'compound' && clip.sequenceId === id &&
      (fromClipId === undefined || clip.id === fromClipId) &&
      state.playhead >= clip.startFrame && state.playhead < clip.startFrame + clip.durationFrames,
    );
    const parkedId = state.activeSequenceId;
    parkSequenceHistory(parkedId, state.past, state.future, state.lastHistoryLabel);
    const parkedClips = state.clips;
    let parked = state.sequences.map((seq) =>
      seq.id === parkedId ? parkLiveSequence(seq, state) : seq,
    );
    // Leaving a section resizes its compound holder on the parent timeline.
    const synced = syncSectionHolders(parked, parkedId, parkedClips);
    const holderResized = synced.some((seq, index) => seq !== parked[index]);
    parked = synced;
    // Navigation alone must not close unrelated gaps on the parent. Pack only
    // when this section actually changed length and needs room.
    if (state.magnet && holderResized) {
      parked = packSequencesForMagnet(parked, state.relink);
    }
    // Prefer the post-sync copy so Main picks up resized section holders.
    const syncedTarget = parked.find((s) => s.id === id) || target;
    const hist = takeSequenceHistory(id);
    clipMoveOrigin = null;
    let liveTracks = orderTracks(
      syncedTarget.tracks?.length ? syncedTarget.tracks : createDefaultTracks(),
    );
    let liveClips = syncedTarget.clips || [];
    const liveDividers = normalizeTrackDividers(syncedTarget.dividers);
    if (state.magnet && holderResized) {
      const packed = packVideoTracks(liveClips, liveTracks, state.relink, liveDividers);
      liveClips = packed.clips;
      liveTracks = packed.tracks;
      parked = parked.map((seq) =>
        seq.id === id ? { ...seq, clips: liveClips, tracks: liveTracks } : seq,
      );
    }
    const view = restoredView(syncedTarget, state.zoom);
    if (entryClip) {
      const rate = entryClip.playbackRate && entryClip.playbackRate > 0 ? entryClip.playbackRate : 1;
      view.playhead = Math.min(spanOfClips(liveClips) - 1, Math.max(0, Math.round(
        (entryClip.trimBefore || 0) + (state.playhead - entryClip.startFrame) * rate,
      )));
    }
    set({
      sequences: parked,
      activeSequenceId: id,
      tracks: liveTracks,
      clips: liveClips,
      transitions: syncedTarget.transitions || [],
      dividers: liveDividers,
      selectedClipId: null,
      selectedClipIds: [],
      // Follow the parent playhead when entering a section; otherwise restore its saved view.
      playhead: view.playhead,
      zoom: view.zoom,
      isPlaying: false,
      viewRestoreToken: state.viewRestoreToken + 1,
      past: hist.past,
      future: hist.future,
      lastHistoryLabel: hist.lastHistoryLabel,
      snapGuideFrame: null,
      clipMovePreview: null,
      mediaDropPreview: null,
    });
  },

  renameSequence: (id, name) => {
    const trimmed = name.trim();
    if (!trimmed) return;
    const state = get();
    const renameIn = (clips: TimelineClip[]) =>
      clips.map((c) =>
        c.kind === 'compound' && c.sequenceId === id ? { ...c, name: trimmed } : c,
      );
    set({
      sequences: state.sequences.map((seq) => {
        const base = seq.id === id ? { ...seq, name: trimmed } : seq;
        if (seq.id === state.activeSequenceId) return base;
        return { ...base, clips: renameIn(base.clips || []) };
      }),
      clips: renameIn(state.clips),
    });
  },

  duplicateSection: (sectionId) => {
    const state = get();
    const source = state.sequences.find((seq) => seq.id === sectionId);
    if (!source || (source.role !== 'section' && !source.parentSequenceId)) return null;
    const parentId = source.parentSequenceId || state.sequences.find((seq) =>
      (seq.id === state.activeSequenceId ? state.clips : seq.clips || []).some((c) =>
        c.kind === 'compound' && c.sequenceId === sectionId))?.id;
    if (!parentId) return null;
    const parent = state.sequences.find((seq) => seq.id === parentId);
    if (!parent) return null;
    const parentClips = parentId === state.activeSequenceId ? state.clips : parent.clips || [];
    const holder = parentClips.find((c) => c.kind === 'compound' && c.sequenceId === sectionId);
    const sectionClips = sectionId === state.activeSequenceId ? state.clips : source.clips || [];
    const sectionTransitions = sectionId === state.activeSequenceId ? state.transitions : source.transitions || [];
    const id = uuid();
    const copyName = `${source.name} Copy`;
    const name = state.sequences.some((seq) => seq.name === copyName)
      ? uniqueSequenceName(copyName, state.sequences) : copyName;
    const clipIds = new Map(sectionClips.map((c) => [c.id, uuid()]));
    const linkIds = new Map<string, string>();
    const syncIds = new Map<string, string>();
    const copyGroupId = (map: Map<string, string>, key?: string) => {
      if (!key) return key;
      if (!map.has(key)) map.set(key, uuid());
      return map.get(key);
    };
    const copy: Sequence = {
      ...source, id, name, role: 'section', parentSequenceId: parentId,
      tracks: structuredClone(sectionId === state.activeSequenceId ? state.tracks : source.tracks || []),
      clips: sectionClips.map((c) => ({ ...structuredClone(c), id: clipIds.get(c.id) as string,
        linkId: copyGroupId(linkIds, c.linkId), syncGroupId: copyGroupId(syncIds, c.syncGroupId) })),
      transitions: sectionTransitions.map((t) => ({ ...t, id: uuid(),
        fromClipId: clipIds.get(t.fromClipId) || t.fromClipId,
        toClipId: clipIds.get(t.toClipId) || t.toClipId })),
      dividers: structuredClone(sectionId === state.activeSequenceId ? state.dividers : source.dividers || []),
    };
    get().commit('Duplicate section');
    const after = get();
    const sourceIndex = after.sequences.findIndex((seq) => seq.id === sectionId);
    const sequences = after.sequences.slice();
    sequences.splice(sourceIndex + 1, 0, copy);
    if (holder) {
      const at = holder.startFrame + holder.durationFrames;
      const duration = sectionId === after.activeSequenceId ? spanOfClips(sectionClips) : holder.durationFrames;
      const growth = duration - holder.durationFrames;
      const insertAt = Math.min(at, ...parentClips.filter((c) => c.id !== holder.id &&
        c.trackId === holder.trackId && c.startFrame > holder.startFrame).map((c) => c.startFrame));
      const shift = at + growth + duration - insertAt;
      const shifted = parentClips.map((c) => c.id === holder.id
        ? { ...c, durationFrames: duration, trimBefore: 0 }
        : c.startFrame >= insertAt ? { ...c, startFrame: c.startFrame + shift } : c);
      const nextClips = [...shifted, { ...structuredClone(holder), id: uuid(), sequenceId: id,
        name, startFrame: at + growth, durationFrames: duration, trimBefore: 0 }];
      if (parentId === after.activeSequenceId) {
        set({ sequences, clips: nextClips, transitions: pruneTransitions(after.transitions, nextClips) });
        return id;
      }
      const parentIndex = sequences.findIndex((seq) => seq.id === parentId);
      sequences[parentIndex] = { ...sequences[parentIndex], clips: nextClips,
        transitions: pruneTransitions(sequences[parentIndex].transitions || [], nextClips) };
    }
    set({ sequences });
    return id;
  },

  deleteSection: (sectionId) => {
    const state = get();
    const target = state.sequences.find((seq) => seq.id === sectionId);
    if (!target) return { ok: false, error: 'That section is already gone.' };

    const mainId = resolveMainSequenceId(state.activeSequenceId, state.sequences, state.clips);
    if (sectionId === mainId) {
      return { ok: false, error: 'Main cannot be deleted.' };
    }
    // Sections are nested timelines (role/parent) or holders referenced as
    // compounds. Plain root timelines use removeSequence instead.
    const referencedAsSection =
      state.clips.some((c) => c.kind === 'compound' && c.sequenceId === sectionId) ||
      state.sequences.some((seq) =>
        (seq.id === state.activeSequenceId ? false : (seq.clips || []).some(
          (c) => c.kind === 'compound' && c.sequenceId === sectionId,
        )),
      );
    const isSection =
      target.role === 'section' ||
      !!target.parentSequenceId ||
      referencedAsSection;
    if (!isSection) {
      return { ok: false, error: 'Only sections can be deleted this way.' };
    }

    // Leave the section before deleting it so history lands on the parent and
    // the live arrays are the timeline we unwrap into.
    if (state.activeSequenceId === sectionId) {
      const parentId =
        (target.parentSequenceId &&
          state.sequences.some((seq) => seq.id === target.parentSequenceId) &&
          target.parentSequenceId) ||
        mainId;
      get().switchSequence(parentId);
    }

    const live = get();
    const section = live.sequences.find((seq) => seq.id === sectionId);
    if (!section) return { ok: false, error: 'That section is already gone.' };
    // Prefer the parked copy after a switch; if somehow still active, use live.
    const sectionClips =
      live.activeSequenceId === sectionId ? live.clips : section.clips || [];
    const sectionTracks =
      live.activeSequenceId === sectionId ? live.tracks : section.tracks || [];
    const sectionTransitions =
      live.activeSequenceId === sectionId ? live.transitions : section.transitions || [];

    get().commit('Delete section');

    const after = get();
    let clips = after.clips;
    let tracks = after.tracks;
    let transitions = after.transitions;
    let dividers = after.dividers;
    const activeSequenceId = after.activeSequenceId;

    const liveUnwrapped = unwrapSectionUses(
      clips,
      tracks,
      sectionId,
      sectionClips,
      sectionTracks,
      sectionTransitions,
    );
    clips = liveUnwrapped.clips;
    tracks = liveUnwrapped.tracks;
    transitions = pruneTransitions([...transitions, ...liveUnwrapped.transitions], clips);

    let sequences = after.sequences
      .filter((seq) => seq.id !== sectionId)
      .map((seq) => {
        if (seq.id === activeSequenceId) {
          return {
            ...seq,
            clips,
            tracks,
            transitions,
            dividers,
          };
        }
        const result = unwrapSectionUses(
          seq.clips || [],
          seq.tracks || [],
          sectionId,
          sectionClips,
          sectionTracks,
          sectionTransitions,
        );
        if (!result.changed) return seq;
        return { ...seq, clips: result.clips, tracks: result.tracks,
          transitions: pruneTransitions([...(seq.transitions || []), ...result.transitions], result.clips) };
      });

    if (after.magnet) {
      const packed = packVideoTracks(clips, tracks, after.relink, dividers);
      clips = packed.clips;
      tracks = packed.tracks;
      sequences = sequences.map((seq) =>
        seq.id === activeSequenceId ? { ...seq, clips, tracks } : seq,
      );
    }

    sequenceHistory.delete(sectionId);
    removedSequenceIds.add(sectionId);

    const keptIds = new Set(clips.map((c) => c.id));
    const selectedClipIds = after.selectedClipIds.filter((id) => keptIds.has(id));
    const selectedClipId =
      after.selectedClipId && keptIds.has(after.selectedClipId)
        ? after.selectedClipId
        : selectedClipIds[0] || null;

    set({
      sequences,
      clips,
      tracks,
      transitions: pruneTransitions(transitions, clips),
      selectedClipId,
      selectedClipIds,
    });
    return { ok: true };
  },

  removeSequence: (id) => {
    settleHistoryStep();
    const state = get();
    if (state.sequences.length <= 1) {
      return { ok: false, error: 'The last timeline in a project cannot be deleted.' };
    }
    const target = state.sequences.find((s) => s.id === id);
    if (!target) return { ok: false, error: 'That timeline is already gone.' };
    // A compound clip anywhere in the project - including the open timeline's
    // live clips, which the parked copy in `sequences` does not yet reflect - 
    // can point at this sequence. Deleting it out from under that clip would
    // leave a compound with nothing to expand into.
    const referencedBy = (clips: TimelineClip[]) => clips.some((c) => c.kind === 'compound' && c.sequenceId === id);
    const isReferenced =
      referencedBy(state.clips) ||
      state.sequences.some((s) => (s.id === state.activeSequenceId ? false : referencedBy(s.clips)));
    if (isReferenced) {
      return { ok: false, error: `"${target.name}" is used as a compound clip elsewhere - remove that clip first.` };
    }

    const index = state.sequences.findIndex((s) => s.id === id);
    // Park the live arrays into the removed copy before it is set aside, or
    // restoring the active timeline would bring back its state from before
    // this session's edits instead of what was actually on screen.
    const removed =
      id === state.activeSequenceId
        ? parkLiveSequence(target, state)
        : target;
    const label = `Delete ${target.name}`;

    const remaining = state.sequences.filter((s) => s.id !== id);
    sequenceHistory.delete(id);
    removedSequenceIds.add(id);
    // Deleting a timeline is an undo step like any other edit, so Ctrl+Z
    // brings it back long after the notice that offers Undo has gone.
    if (id !== state.activeSequenceId) {
      get().commit(label);
      const step = get().past[get().past.length - 1];
      set({ sequences: remaining, lastDeletedSequence: { sequence: removed, index, step } });
      return { ok: true };
    }
    // Closing the open one: fall through to a neighbour and load it.
    const next = remaining[Math.min(index, remaining.length - 1)];
    const hist = takeSequenceHistory(next.id);
    const view = restoredView(next, state.zoom);
    const tracks = orderTracks(next.tracks?.length ? next.tracks : createDefaultTracks());
    const clips = next.clips || [];
    const transitions = next.transitions || [];
    const dividers = normalizeTrackDividers(next.dividers);
    // The step goes on the neighbour's stack, which is the one open afterwards:
    // its own contents as they are now, and every timeline including this one.
    const step: HistoryEntry = {
      label,
      tracks,
      assets: state.assets,
      mediaFolders: state.mediaFolders,
      clips,
      transitions,
      dividers,
      sequences: state.sequences.map((s) => (s.id === id ? removed : s)),
      sequencesAfter: remaining,
      selectedClipId: null,
      playhead: view.playhead,
    };
    set({
      sequences: remaining,
      lastDeletedSequence: { sequence: removed, index, step },
      activeSequenceId: next.id,
      tracks,
      clips,
      transitions,
      dividers,
      selectedClipId: null,
      selectedClipIds: [],
      playhead: view.playhead,
      zoom: view.zoom,
      isPlaying: false,
      viewRestoreToken: state.viewRestoreToken + 1,
      past: [...hist.past, step].slice(-HISTORY_LIMIT),
      future: [],
      lastHistoryLabel: label,
      snapGuideFrame: null,
      clipMovePreview: null,
      mediaDropPreview: null,
    });
    return { ok: true };
  },

  restoreLastDeletedSequence: () => {
    settleHistoryStep();
    const { lastDeletedSequence, sequences, past } = get();
    if (!lastDeletedSequence) return false;
    const { sequence, index, step } = lastDeletedSequence;
    removedSequenceIds.delete(sequence.id);
    // Already back (Ctrl+Z got there first): just show it.
    if (sequences.some((s) => s.id === sequence.id)) {
      set({ lastDeletedSequence: null });
      get().switchSequence(sequence.id);
      return true;
    }
    const at = Math.max(0, Math.min(index, sequences.length));
    const restored = [...sequences.slice(0, at), sequence, ...sequences.slice(at)];
    // Switching to it goes through the normal park-and-load path, which is
    // also what makes the restore visible instead of just present in a tab
    // strip nobody is looking at. The delete's own undo step is spent.
    const top = past[past.length - 1];
    set({
      sequences: restored,
      lastDeletedSequence: null,
      ...(step && top === step ? { past: past.slice(0, -1), lastHistoryLabel: past[past.length - 2]?.label ?? null } : {}),
    });
    get().switchSequence(sequence.id);
    return true;
  },

  normalizeClips: async (clipIds, options = {}) => {
    const mix = getAudioMixSettings();
    const state = get();
    const pool = state.clips.filter((c) => {
      if (clipIds && !clipIds.includes(c.id)) return false;
      if (c.audioDetached) return false;
      if (c.kind !== 'audio' && c.kind !== 'video') return false;
      if ((c.volume ?? 1) <= 0) return false;
      return true;
    });
    if (!pool.length) return { ok: false, error: 'No clips with sound in that selection.' };
    const resolved = options.targetLufs != null
      ? { targetLufs: options.targetLufs, truePeakDb: mix.truePeakDb, matched: false }
      : await resolveVoiceTarget(state.activeSequenceId, pool.map((c) => c.id));
    const target = resolved.targetLufs;

    const audioIds = pool.filter((c) => c.kind === 'audio').map((c) => c.id);
    const videoIds = pool.filter((c) => c.kind === 'video').map((c) => c.id);
    get().commit('Normalize audio');
    let adjusted = 0;
    let lastError = '';

    if (audioIds.length) {
      const rewritten = await get().processAudioClips(audioIds, {
        enhance: false,
        targetLufs: target,
        truePeakDb: resolved.truePeakDb,
        skipCommit: true,
      });
      if (rewritten.ok) adjusted += rewritten.processed || 0;
      else lastError = rewritten.error || lastError;
    }

    if (videoIds.length) {
      const bridge = window.cuetwin;
      if (!bridge?.analyzeLoudness) {
        if (!adjusted) return { ok: false, error: 'Loudness matching is only available in the desktop app.' };
      } else {
        const measured: Array<{ id: string; lufs: number }> = [];
        const fps = get().settings.fps;
        for (const id of videoIds) {
          const c = get().clips.find((clip) => clip.id === id);
          if (!c) continue;
          const asset = get().assets.find((a) => a.id === c.assetId);
          if (!asset?.path || !/[\\/]/.test(asset.path)) continue;
          const rate = c.playbackRate && c.playbackRate > 0 ? c.playbackRate : 1;
          const res = await bridge.analyzeLoudness(asset.path, {
            startSeconds: c.trimBefore / fps,
            durationSeconds: (c.durationFrames * rate) / fps,
          });
          if (res?.ok && typeof res.lufs === 'number' && res.lufs > -70) {
            measured.push({ id: c.id, lufs: res.lufs });
          }
        }
        if (measured.length) {
          const gains = new Map(
            measured.map((m) => {
              const linear = Math.pow(10, (target - m.lufs) / 20);
              return [m.id, Math.min(2, Math.max(0.05, linear))];
            }),
          );
          set({
            clips: get().clips.map((c) =>
              gains.has(c.id) ? { ...c, volume: Number((gains.get(c.id) as number).toFixed(3)) } : c,
            ),
          });
          adjusted += gains.size;
        } else if (!adjusted) {
          lastError = 'Could not measure any of those clips.';
        }
      }
    }

    if (!adjusted) return { ok: false, error: lastError || 'Could not normalize those clips.' };
    return { ok: true, adjusted, targetLufs: Number(target.toFixed(1)), matched: resolved.matched };
  },

  processAudioClips: async (clipIds, options = {}) => {
    const bridge = window.cuetwin;
    if (!bridge?.processAudioFile) {
      return { ok: false, error: 'Loudness matching is only available in the desktop app.' };
    }
    const mix = getAudioMixSettings();
    const wanted = [...new Set((clipIds || []).filter(Boolean))];
    const state = get();
    const targets = wanted
      .map((id) => state.clips.find((c) => c.id === id))
      .filter((c): c is TimelineClip => !!c && c.kind === 'audio');
    if (!targets.length) {
      return { ok: false, error: 'Select audio clips to normalize or improve.' };
    }
    const resolved = options.targetLufs != null
      ? { targetLufs: options.targetLufs, truePeakDb: options.truePeakDb ?? mix.truePeakDb, matched: false }
      : await resolveVoiceTarget(state.activeSequenceId, targets.map((c) => c.id));
    if (!options.skipCommit) get().commit(options.enhance ? 'Improve voice' : 'Normalize take');
    let processed = 0;
    let lastError = '';
    const fps = get().settings.fps;
    const doneAssets = new Map<string, { path: string; url: string; durationFrames: number; extracted: boolean }>();
    for (const clip of targets) {
      const asset = get().assets.find((a) => a.id === clip.assetId);
      if (!asset?.path || !/[\\/]/.test(asset.path)) {
        lastError = 'That take is missing from disk.';
        continue;
      }
      const rate = clip.playbackRate && clip.playbackRate > 0 ? clip.playbackRate : 1;
      const startSeconds = clip.trimBefore / fps;
      const durationSeconds = (clip.durationFrames * rate) / fps;
      const fullFile =
        !(clip.trimBefore > fps * 0.05) &&
        Math.abs(clip.durationFrames - (asset.durationFrames || clip.durationFrames)) < fps * 0.25;
      const shared = get().clips.some((other) => other.assetId === asset.id && other.id !== clip.id);
      const extract = !fullFile;
      const cacheKey = extract
        ? `${asset.id}:${Math.round(clip.trimBefore)}:${Math.round(clip.durationFrames)}`
        : asset.id;
      let leveled = doneAssets.get(cacheKey);
      if (!leveled) {
        const res = await bridge.processAudioFile(asset.path, {
          targetLufs: resolved.targetLufs,
          truePeakDb: resolved.truePeakDb,
          evenDynamics: mix.evenDynamics,
          enhanceWithAi: !!options.enhance,
          startEngine: !!options.enhance,
          startSeconds: extract ? startSeconds : 0,
          durationSeconds: extract ? durationSeconds : 0,
        });
        if (!res?.ok || !res.path || !res.url) {
          lastError = res?.error || 'Could not process that take.';
          continue;
        }
        const durationFrames = res.durationSeconds
          ? Math.max(1, Math.ceil(res.durationSeconds * fps))
          : extract
            ? clip.durationFrames
            : asset.durationFrames;
        leveled = { path: res.path, url: res.url, durationFrames, extracted: extract };
        doneAssets.set(cacheKey, leveled);
        invalidatePreview(asset.path);
        invalidatePreview(res.path);
      }
      // Safety net: if the rewritten file is still hotter than the target,
      // pull the clip gain down so Normalize always sounds quieter.
      let playVolume = 1;
      const targetLufs = resolved.targetLufs;
      if (bridge.analyzeLoudness) {
        try {
          const measured = await bridge.analyzeLoudness(leveled.path);
          if (measured?.ok && typeof measured.lufs === 'number' && measured.lufs > targetLufs + 0.8) {
            const linear = Math.pow(10, (targetLufs - measured.lufs) / 20);
            playVolume = Math.min(1, Math.max(0.05, Number(linear.toFixed(3))));
          }
        } catch {
          /* volume stays 1 */
        }
      }
      if (shared || extract) {
        const nextAsset: MediaAsset = {
          ...asset,
          id: uuid(),
          path: leveled.path,
          url: leveled.url,
          durationFrames: leveled.durationFrames,
          probed: true,
        };
        set({ assets: [...get().assets, nextAsset] });
        get().updateClip(clip.id, {
          assetId: nextAsset.id,
          src: leveled.url,
          volume: playVolume,
          ...(leveled.extracted ? { trimBefore: 0, durationFrames: leveled.durationFrames } : {}),
        });
      } else {
        get().updateAsset(asset.id, {
          path: leveled.path,
          url: leveled.url,
          durationFrames: leveled.durationFrames,
          probed: true,
        });
        get().updateClip(clip.id, { src: leveled.url, volume: playVolume });
      }
      processed += 1;
    }
    if (!processed) return { ok: false, error: lastError || 'Could not process those takes.' };
    return { ok: true, processed, targetLufs: Number(resolved.targetLufs.toFixed(1)), matched: resolved.matched };
  },

  trimSilenceOnClip: async (clipId, options = {}) => {
    const result = await get().trimSilenceOnClips([clipId], options);
    if (!result.ok) return result;
    return {
      ok: true,
      pieces: result.pieces,
      removedSeconds: result.removedSeconds,
    };
  },

  trimSilenceOnClips: async (clipIds, options = {}) => {
    const bridge = window.cuetwin;
    if (!bridge?.analyzeSilence) {
      return { ok: false, error: 'Media analysis is only available in the desktop app.' };
    }
    const state = get();
    const wanted = [...new Set((clipIds || []).filter(Boolean))];
    const targets = wanted
      .map((id) => state.clips.find((c) => c.id === id))
      .filter((c): c is TimelineClip => !!c && (c.kind === 'audio' || c.kind === 'video'));
    if (!targets.length) {
      return { ok: false, error: 'Select audio or video clips to trim silence.' };
    }

    const fps = state.settings.fps;
    const prefs = getTrimSilenceSettings();
    const breatherFrames = Math.max(0, Math.round((options.breatherSeconds ?? prefs.breatherSeconds) * fps));
    const thresholdDb = options.thresholdDb ?? prefs.thresholdDb;
    const minSilenceSeconds = options.minSilenceSeconds ?? prefs.minSilenceSeconds;
    const padSeconds = options.padSeconds ?? prefs.padSeconds;

    type Plan = { clip: TimelineClip; pieces: TimelineClip[]; removedSourceFrames: number };
    const plans: Plan[] = [];
    const errors: string[] = [];

    await Promise.all(
      targets.map(async (clip) => {
        const asset = state.assets.find((a) => a.id === clip.assetId);
        if (!asset?.path || !/[\\/]/.test(asset.path)) {
          errors.push(`No file on disk for "${clip.name}".`);
          return;
        }
        const rate = clip.playbackRate && clip.playbackRate > 0 ? clip.playbackRate : 1;
        const srcStart = clip.trimBefore;
        const srcEnd = clip.trimBefore + clip.durationFrames * rate;
        const analysis = await bridge.analyzeSilence(asset.path, {
          thresholdDb,
          minSilenceSeconds,
          padSeconds,
          // The audio envelope finds silence without waiting in the ASR queue.
          // Word recognition is only needed for the optional breath removal.
          speechAware: options.speechAware ?? prefs.speechAware,
          startSeconds: srcStart / fps,
          durationSeconds: Math.max(0.05, (srcEnd - srcStart) / fps),
        });
        if (!analysis?.ok || !analysis.segments?.length) {
          errors.push(analysis?.error || `No speech found in "${clip.name}".`);
          return;
        }
        const kept = analysis.segments
          .map((seg) => ({
            start: Math.max(srcStart, seg.start * fps),
            end: Math.min(srcEnd, seg.end * fps),
          }))
          .filter((seg) => seg.end - seg.start >= Math.max(2, 0.12 * fps));
        if (!kept.length) {
          errors.push(`Everything in "${clip.name}" read as silence.`);
          return;
        }
        const keptSourceFrames = kept.reduce((sum, seg) => sum + (seg.end - seg.start), 0);
        const originalSourceFrames = srcEnd - srcStart;
        if (kept.length === 1 && originalSourceFrames - keptSourceFrames < 0.04 * fps) {
          errors.push(noDeadAirMessage(clip.name, analysis, minSilenceSeconds));
          return;
        }
        const pieces: TimelineClip[] = kept.map((seg, i) => {
          const timelineLen = Math.max(1, Math.round((seg.end - seg.start) / rate));
          return {
            ...clip,
            id: i === 0 ? clip.id : uuid(),
            linkId: undefined,
            startFrame: clip.startFrame,
            durationFrames: timelineLen,
            trimBefore: Math.round(seg.start),
            name: kept.length > 1 ? `${clip.name.replace(/ \(\d+\)$/, '')} (${i + 1})` : clip.name,
          };
        });
        plans.push({
          clip,
          pieces,
          removedSourceFrames: originalSourceFrames - keptSourceFrames,
        });
      }),
    );

    if (!plans.length) {
      return { ok: false, error: errors[0] || 'No dead air worth cutting in the selection.' };
    }

    get().commit(plans.length > 1 ? 'Trim silence on selection' : 'Trim silence');

    const byOriginal = new Map(plans.map((p) => [p.clip.id, p]));
    const replaced: TimelineClip[] = [];
    // Only the trimmed clip changes. Its pieces start where it started, each
    // gap is the breather but never longer than the silence actually cut
    // there, so the pieces stay inside the clip's old span. Every other clip
    // stays exactly where it was - this used to re-pack the whole track to the
    // right of the trim, pulling later takes left and closing every gap.
    const next = state.clips.flatMap((c) => {
      const plan = byOriginal.get(c.id);
      if (!plan) return [c];
      const rate = c.playbackRate && c.playbackRate > 0 ? c.playbackRate : 1;
      let cursor = c.startFrame;
      const placed = plan.pieces.map((piece, i) => {
        const out = { ...piece, startFrame: cursor };
        const following = plan.pieces[i + 1];
        const cutFrames = following
          ? Math.max(0, Math.floor((following.trimBefore - (piece.trimBefore + piece.durationFrames * rate)) / rate))
          : 0;
        cursor += piece.durationFrames + (following ? Math.min(breatherFrames, cutFrames) : 0);
        return out;
      });
      replaced.push(...placed);
      return placed;
    });

    set({
      clips: next,
      selectedClipId: replaced[0]?.id || state.selectedClipId,
      selectedClipIds: replaced.map((p) => p.id),
    });

    const removedSeconds = Number(
      (plans.reduce((sum, p) => sum + p.removedSourceFrames, 0) / fps).toFixed(2),
    );
    return {
      ok: true,
      clips: plans.length,
      pieces: replaced.length,
      removedSeconds,
      skipped: Math.max(0, targets.length - plans.length),
    };
  },

  hydrate: (snapshot) => {
    sequenceHistory.clear();
    removedSequenceIds.clear();
    unsettledStep = null;
    // Clone so a parked tab snapshot cannot share arrays with the live store.
    // Heal stuck recording placeholders first so boot never mounts a black preview.
    const healed = healProjectSnapshot(snapshot).snapshot;
    const next = JSON.parse(JSON.stringify(healed)) as ProjectSnapshot;
    const magnetOn = next.magnet !== false;
    const relinkOn = next.relink !== false;
    let rootTracks = orderTracks(next.tracks?.length ? next.tracks : createDefaultTracks());
    let clips = Array.isArray(next.clips) ? next.clips : [];
    if (magnetOn) {
      const packed = packVideoTracks(clips, rootTracks, relinkOn, normalizeTrackDividers(next.dividers));
      clips = packed.clips;
      rootTracks = packed.tracks;
    }
    const rootAudio = ensureAudioNoSameTrackOverlap(rootTracks, clips);
    clips = rootAudio.clips;
    const healedRootTracks = rootAudio.tracks;
    const sequences: Sequence[] = next.sequences?.length
      ? next.sequences.map((seq) => {
          let seqTracksBase =
            Array.isArray(seq.tracks) && seq.tracks.length ? seq.tracks : healedRootTracks;
          let seqClips = seq.clips || [];
          if (magnetOn) {
            const packed = packVideoTracks(
              seqClips,
              seqTracksBase,
              relinkOn,
              normalizeTrackDividers(seq.dividers),
            );
            seqClips = packed.clips;
            seqTracksBase = packed.tracks;
          }
          const resolved = ensureAudioNoSameTrackOverlap(seqTracksBase, seqClips);
          return { ...seq, tracks: resolved.tracks, clips: resolved.clips, dividers: normalizeTrackDividers(seq.dividers) };
        })
      : [{ id: ROOT_SEQUENCE_ID, name: 'Timeline 1', role: 'timeline', tracks: [], clips: [], transitions: [], dividers: [] }];
    const activeSequenceId =
      next.activeSequenceId && sequences.some((s) => s.id === next.activeSequenceId)
        ? next.activeSequenceId
        : sequences[0]?.id ?? ROOT_SEQUENCE_ID;
    const activeSeq = sequences.find((seq) => seq.id === activeSequenceId);
    let liveTracks = healedRootTracks;
    let liveClips = clips;
    if (!liveClips.length && (activeSeq?.clips?.length || 0) > 0) {
      let seqTracksBase =
        Array.isArray(activeSeq!.tracks) && activeSeq!.tracks.length ? activeSeq!.tracks : healedRootTracks;
      let seqClips = activeSeq!.clips;
      if (magnetOn) {
        const packed = packVideoTracks(
          seqClips,
          seqTracksBase,
          relinkOn,
          normalizeTrackDividers(activeSeq!.dividers),
        );
        seqClips = packed.clips;
        seqTracksBase = packed.tracks;
      }
      const resolved = ensureAudioNoSameTrackOverlap(seqTracksBase, seqClips);
      liveTracks = resolved.tracks;
      liveClips = resolved.clips;
    }
    set({
      settings: { plan: 'free', ...next.settings },
      assets: Array.isArray(next.assets) ? next.assets : [],
      mediaFolders: Array.isArray(next.mediaFolders) ? next.mediaFolders : [],
      selectedMediaFolderId: null,
      dismissedMediaPaths: Array.isArray(next.dismissedMediaPaths) ? next.dismissedMediaPaths : [],
      dismissedCaptureIds: Array.isArray(next.dismissedCaptureIds) ? next.dismissedCaptureIds : [],
      // A deleted-timeline undo buffer from a previous project has nothing
      // valid to restore into once the project itself has changed underneath it.
      lastDeletedSequence: null,
      tracks: liveTracks,
      clips: liveClips,
      transitions: pruneTransitions(next.transitions ?? [], liveClips),
      dividers: normalizeTrackDividers(
        Array.isArray(next.dividers) ? next.dividers : activeSeq?.dividers,
      ),
      sequences,
      activeSequenceId,
      playhead: next.playhead ?? 0,
      zoom: next.zoom ?? 1,
      viewRestoreToken: get().viewRestoreToken + 1,
      magnet: next.magnet ?? true,
      relink: next.relink ?? true,
      lastHistoryLabel: null,
      // Missing chat is a new/legacy project - never inherit the previous tab's thread.
      aiMessages: next.aiMessages?.length ? next.aiMessages : defaultAiMessages(),
      selectedClipId: null,
      selectedClipIds: [],
      selectedAssetId: null,
      selectedAssetIds: [],
      past: [],
      future: [],
      isPlaying: false,
      snapGuideFrame: null,
      clipMovePreview: null,
      mediaDropPreview: null,
    });
  },
  setSelectedAsset: (id) =>
    set({ selectedAssetId: id, selectedAssetIds: id ? [id] : [], selectedClipId: null, selectedClipIds: [], isPlaying: false }),

  requestLocateAssetInMediaPanel: (assetId) => {
    if (!assetId) return;
    set({
      mediaLocateAssetId: assetId,
      mediaLocateToken: get().mediaLocateToken + 1,
    });
  },

  clearSelectedAssets: () => {
    const { selectedAssetId, selectedAssetIds } = get();
    if (!selectedAssetId && selectedAssetIds.length === 0) return;
    // Leaving media preview: show timeline again and stop source playback.
    // Playhead is intentionally untouched.
    set({ selectedAssetId: null, selectedAssetIds: [], isPlaying: false });
  },

  setSelectedAssets: (ids, anchor) =>
    set({
      selectedAssetIds: ids,
      selectedAssetId: anchor ?? ids[ids.length - 1] ?? null,
      selectedClipId: null,
      selectedClipIds: [],
      isPlaying: false,
    }),

  toggleSelectedAsset: (id) => {
    const current = get().selectedAssetIds;
    const next = current.includes(id) ? current.filter((a) => a !== id) : [...current, id];
    set({
      selectedAssetIds: next,
      selectedAssetId: next.length ? id : null,
      selectedClipId: null,
      selectedClipIds: [],
      isPlaying: false,
    });
  },

  selectAssetRangeTo: (id, orderedIds) => {
    const { selectedAssetId } = get();
    const anchorId =
      selectedAssetId && orderedIds.includes(selectedAssetId) ? selectedAssetId : id;
    const a = orderedIds.indexOf(anchorId);
    const b = orderedIds.indexOf(id);
    if (a < 0 || b < 0) {
      set({
        selectedAssetId: id,
        selectedAssetIds: [id],
        selectedClipId: null,
        selectedClipIds: [],
        isPlaying: false,
      });
      return;
    }
    const lo = Math.min(a, b);
    const hi = Math.max(a, b);
    const ids = orderedIds.slice(lo, hi + 1);
    set({
      selectedAssetIds: ids,
      selectedAssetId: id,
      selectedClipId: null,
      selectedClipIds: [],
        isPlaying: false,
    });
  },

  /**
   * Take media out of the project.
   *
   * This removes it from the panel and from the timeline, and nothing else - 
   * the file on disk is never touched. That is deliberate: media often lives in
   * a shared footage folder, one project having finished with a clip says
   * nothing about the others, and an editor that quietly deletes source files
   * is an editor you cannot trust. Deleting for real is a trip to the folder.
   *
   * Committed as one history entry so a mistaken Delete is one Ctrl+Z, clips
   * and all.
   */
  removeAssets: (ids) => {
    const drop = new Set(ids.filter(Boolean));
    if (!drop.size) return { assets: 0, clips: 0 };
    const state = get();
    const going = state.assets.filter((a) => drop.has(a.id));
    if (!going.length) return { assets: 0, clips: 0 };
    const orphanedClips = state.clips.filter((c) => c.assetId && drop.has(c.assetId));

    get().commit(going.length === 1 ? `Remove ${going[0].name}` : `Remove ${going.length} items`);
    const orphaned = dismissedFromAssets(going, state.dismissedMediaPaths, state.dismissedCaptureIds);
    const goneClipIds = new Set(orphanedClips.map((c) => c.id));
    set({
      assets: state.assets.filter((a) => !drop.has(a.id)),
      clips: state.clips.filter((c) => !goneClipIds.has(c.id)),
      // A transition only means something between two clips that are both
      // still there; leaving one behind would draw over an empty cut.
      transitions: state.transitions.filter(
        (t) => !goneClipIds.has(t.fromClipId) && !goneClipIds.has(t.toClipId),
      ),
      dismissedMediaPaths: orphaned.dismissedMediaPaths,
      dismissedCaptureIds: orphaned.dismissedCaptureIds,
      selectedAssetIds: state.selectedAssetIds.filter((id) => !drop.has(id)),
      selectedAssetId: (() => {
        const nextIds = state.selectedAssetIds.filter((id) => !drop.has(id));
        if (state.selectedAssetId && !drop.has(state.selectedAssetId)) return state.selectedAssetId;
        return nextIds[nextIds.length - 1] ?? null;
      })(),
      selectedClipId: state.selectedClipId && goneClipIds.has(state.selectedClipId)
        ? null
        : state.selectedClipId,
      selectedClipIds: state.selectedClipIds.filter((id) => !goneClipIds.has(id)),
    });
    return { assets: going.length, clips: orphanedClips.length };
  },
  setPlayhead: (frame) => {
    const state = get();
    const playhead = playheadPaintFrame(frame, state.clips);
    if (state.playhead !== playhead) set({ playhead });
  },
  setPlaying: (playing) => {
    if (get().isPlaying === playing) return;
    if (!playing) {
      set({ isPlaying: false });
      return;
    }
    // Cross-sequence selection switches into that section so Play covers the
    // right content. Same-sequence selection must not snap the playhead to the
    // selected clip (planPlaybackFromSelection returns none in that case).
    const plan = planPlaybackFromSelection(get());
    if (plan.action === 'switch') {
      get().switchSequence(plan.sequenceId);
      const after = get();
      const live = after.clips.find((c) => c.id === plan.clipId);
      set({
        selectedClipId: live ? live.id : null,
        selectedClipIds: live ? [live.id] : [],
        playhead: playheadPaintFrame(plan.frame, after.clips),
      });
    } else if (plan.action === 'seek') {
      get().setPlayhead(plan.frame);
    }
    const last = lastContentFrame(get().clips);
    const playhead = get().playhead;
    // Play again at the end starts this section over. Keep the end parked on
    // its last real picture until the user actually presses Play.
    if (get().clips.length && playhead >= last) {
      get().setPlayhead(0);
    }
    set({ isPlaying: true });
  },
  // Lower bound has to reach multi-hour timelines: at 4 px/frame base and 30fps,
  // 0.0008 is roughly 4 hours across a 1500px viewport. The old floor of 0.25
  // made a 100-minute recording physically impossible to fit on screen.
  setZoom: (zoom) => set({ zoom: Math.min(40, Math.max(0.0008, zoom)) }),
  updateClip: (clipId, patch) =>
    set({ clips: get().clips.map((c) => (c.id === clipId ? { ...c, ...patch } : c)) }),
  updateClips: (clipIds, patch) => {
    const ids = new Set(clipIds);
    if (!ids.size) return;
    if (!get().clips.some((c) => ids.has(c.id))) return;
    set({ clips: get().clips.map((c) => (ids.has(c.id) ? { ...c, ...patch } : c)) });
  },

  pushAIMessage: (role, content, extra) => {
    const id = uuid();
    set({
      aiMessages: [
        ...get().aiMessages,
        {
          id,
          role,
          content,
          timestamp: Date.now(),
          ...(extra?.kind ? { kind: extra.kind } : {}),
          ...(extra?.meta ? { meta: extra.meta } : {}),
          ...(extra?.composerAction ? { composerAction: extra.composerAction } : {}),
        },
      ],
    });
    return id;
  },

  /**
   * Drop a message and everything after it, returning what was removed.
   *
   * This is what "run this again" and "edit and resend" are built on: the turn
   * is re-run from that point, so every reply that followed the old wording is
   * no longer part of the conversation and must not be left on screen implying
   * the model still said it.
   */
  truncateAIMessagesFrom: (messageId) => {
    const all = get().aiMessages;
    const at = all.findIndex((m) => m.id === messageId);
    if (at < 0) return [];
    set({ aiMessages: all.slice(0, at) });
    return all.slice(at);
  },

  editAIMessage: (messageId, content) =>
    set({
      aiMessages: get().aiMessages.map((m) => {
        if (m.id !== messageId) return m;
        if (m.kind === 'script_draft' && m.meta) {
          const intro = m.meta.intro?.trim() || '';
          return {
            ...m,
            content: intro ? `${intro}\n\n${content}` : content,
            meta: { ...m.meta, script: content },
          };
        }
        return { ...m, content };
      }),
    }),

  updateAIMessage: (messageId, patch) =>
    set({
      aiMessages: get().aiMessages.map((m) => (m.id === messageId ? { ...m, ...patch } : m)),
    }),

  supersedePendingScriptDrafts: () =>
    set({
      aiMessages: get().aiMessages.map((m) =>
        m.kind === 'script_draft' && m.meta?.status === 'pending'
          ? { ...m, meta: { ...m.meta, status: 'superseded' } }
          : m,
      ),
    }),

  clearAIChat: () => set({ aiMessages: defaultAiMessages() }),

  setAIListening: (listening) => set({ aiListening: listening }),
  setExportJob: (job) => set({ exportJob: { ...get().exportJob, ...job } }),
  dismissExportNotice: () => {
    const job = get().exportJob;
    if (job.status === 'preparing' || job.status === 'rendering') {
      set({ exportJob: { ...job, hidden: true } });
      return;
    }
    set({ exportJob: { status: 'idle', progress: 0, message: '', outputPath: undefined, hidden: false } });
  },

  clearTimeline: () => {
    if (get().clips.length || get().dividers.length) get().commit('Clear timeline');
    set({ clips: [], transitions: [], dividers: [], selectedClipId: null, playhead: 0, isPlaying: false });
  },

  appendClips: (incoming) => {
    if (!incoming.length) return [];
    const placement = placeAudioClips(get().tracks, get().clips, incoming);
    set({
      tracks: placement.tracks,
      clips: placement.clips,
      selectedClipId: incoming[incoming.length - 1]?.id ?? get().selectedClipId,
      selectedClipIds: incoming.map((clip) => clip.id),
      selectedAssetId: null,
      selectedAssetIds: [],
    });
    return placement.placed;
  },

  assembleEdit: ({ title, subtitle, assetIds, clipDurationSec = 4, replace = true }) => {
    const { settings, tracks, assets } = get();
    const fps = settings.fps;
    const videoTrack = tracks.find((t) => t.kind === 'video')!.id;
    const audioTrack = tracks.find((t) => t.kind === 'audio')!.id;
    const textTrack = tracks.find((t) => t.kind === 'text')!.id;
    const shotFrames = Math.max(fps * 2, Math.round(clipDurationSec * fps));
    const titleFrames = Math.round(fps * 2.5);
    const selected = assetIds
      .map((id) => assets.find((a) => a.id === id))
      .filter((a): a is MediaAsset => Boolean(a));

    const next: TimelineClip[] = [];
    let cursor = 0;

    next.push({
      id: uuid(),
      kind: 'text',
      trackId: textTrack,
      name: title.slice(0, 28) || 'Title',
      startFrame: 0,
      durationFrames: titleFrames,
      trimBefore: 0,
      volume: 1,
      text: title,
      color: '#f4f7fb',
      fontSize: 78,
    });
    cursor = titleFrames;

    if (subtitle) {
      next.push({
        id: uuid(),
        kind: 'text',
        trackId: textTrack,
        name: subtitle.slice(0, 28),
        startFrame: Math.round(fps * 0.8),
        durationFrames: titleFrames - Math.round(fps * 0.6),
        trimBefore: 0,
        volume: 1,
        text: subtitle,
        color: '#3dd6c6',
        fontSize: 36,
      });
    }

    const visuals = selected.filter((a) => a.kind === 'video' || a.kind === 'image');
    const audios = selected.filter((a) => a.kind === 'audio');

    for (const asset of visuals) {
      const dur = Math.min(asset.durationFrames, shotFrames);
      next.push({
        id: uuid(),
        assetId: asset.id,
        linkId: linkKeyForAsset(asset.id),
        kind: asset.kind as ClipKind,
        trackId: videoTrack,
        name: asset.name,
        startFrame: cursor,
        durationFrames: dur,
        trimBefore: 0,
        volume: 1,
        src: asset.url,
        color: asset.thumbColor,
      });
      cursor += dur;
    }

    if (audios[0]) {
      const bed = audios[0];
      next.push({
        id: uuid(),
        assetId: bed.id,
        linkId: linkKeyForAsset(bed.id),
        kind: 'audio',
        trackId: audioTrack,
        name: bed.name,
        startFrame: 0,
        durationFrames: Math.max(cursor, bed.durationFrames),
        trimBefore: 0,
        volume: 0.75,
        src: bed.url,
        color: bed.thumbColor,
      });
    }

    next.push({
      id: uuid(),
      kind: 'text',
      trackId: textTrack,
      name: 'Outro',
      startFrame: cursor,
      durationFrames: Math.round(fps * 2),
      trimBefore: 0,
      volume: 1,
      text: title,
      color: '#e8eef6',
      fontSize: 64,
    });
    cursor += Math.round(fps * 2);

    set({
      clips: replace ? next : [...get().clips, ...next],
      selectedClipId: next[0]?.id ?? null,
      playhead: 0,
      isPlaying: false,
    });

    return {
      clipCount: next.length,
      durationSec: Number((cursor / fps).toFixed(1)),
      usedNames: visuals.map((v) => v.name),
    };
  },

  addTransition: (fromClipId, toClipId, kind) => {
    const { clips, assets, transitions, settings, sequences } = get();
    const fromFound = clips.find((c) => c.id === fromClipId);
    const toFound = clips.find((c) => c.id === toClipId);
    if (!fromFound || !toFound) return false;
    let from: TimelineClip = fromFound;
    let to: TimelineClip = toFound;

    // Close a small gap so near-joins count as cuts (drag targets).
    const fromEnd = from.startFrame + from.durationFrames;
    const gap = to.startFrame - fromEnd;
    // Close near-joins so section bars with a small magnet slip still accept a drop.
    // Magnet ON: pull the incoming clip flush even across a longer hole.
    const softGap = Math.max(12, Math.round(settings.fps * 2));
    if (gap > 1 && (gap <= softGap || get().magnet)) {
      to = { ...to, startFrame: fromEnd };
    } else if (gap < -1) {
      // Slight overlap: the incoming head is hidden under the outgoing tail, so
      // trim it flush. Left as an overlap the pair is not a butt join and
      // pruneTransitions would drop the transition again.
      const overlap = -gap;
      if (overlap < to.durationFrames / 2) {
        to = {
          ...to,
          startFrame: fromEnd,
          durationFrames: to.durationFrames - overlap,
          trimBefore: to.trimBefore + Math.round(overlap * (to.playbackRate || 1)),
        };
      }
    } else if (Math.abs(gap) > 1) {
      return false;
    }

    let workingClips: TimelineClip[] = clips;
    if (to !== toFound) {
      workingClips = clips.map((c) => (c.id === to.id ? to : c));
    }
    const toBeforeCarve = to;

    let cap = maxTransitionFrames(from, to, assets, sequences);
    const wantedDur = Math.min(DEFAULT_TRANSITION_FRAMES, Math.round(settings.fps));
    // Carve when there are no (or too few) source handles - common for section bars.
    if (cap < wantedDur) {
      const wantedHalf = Math.floor(wantedDur / 2);
      const bodyHalf = Math.floor(
        Math.min(from.durationFrames, to.durationFrames) / 2,
      );
      const needHalf = Math.max(
        Math.floor(MIN_TRANSITION_FRAMES / 2),
        Math.ceil((wantedDur - cap) / 2),
      );
      const half = Math.min(wantedHalf, Math.max(needHalf, 1), Math.max(1, bodyHalf - 1));
      const carvedPair = carveTransitionHandles(from, to, half);
      if (!carvedPair) {
        if (cap < MIN_TRANSITION_FRAMES) return false;
      } else {
        from = carvedPair.from;
        to = carvedPair.to;
        // Both clips gave up frames, so close the hole behind them: whatever
        // follows the incoming clip on its track moves up by the same amount.
        const oldToEnd = toBeforeCarve.startFrame + toBeforeCarve.durationFrames;
        const pulled = oldToEnd - (to.startFrame + to.durationFrames);
        workingClips = workingClips.map((c) => {
          if (c.id === from.id) return from;
          if (c.id === to.id) return to;
          if (c.trackId === to.trackId && c.startFrame >= oldToEnd - 1) {
            return { ...c, startFrame: c.startFrame - pulled };
          }
          return c;
        });
        cap = maxTransitionFrames(from, to, assets, sequences);
        if (cap < MIN_TRANSITION_FRAMES) return false;
      }
    }

    const existing = transitions.find(
      (t) => t.fromClipId === fromClipId && t.toClipId === toClipId,
    );
    get().commit(existing ? 'Change transition' : 'Add transition');

    if (existing) {
      set({
        clips: workingClips,
        transitions: transitions.map((t) => (t.id === existing.id ? { ...t, kind } : t)),
      });
      return true;
    }
    const wanted = Math.min(DEFAULT_TRANSITION_FRAMES, Math.round(settings.fps), cap);
    set({
      clips: workingClips,
      transitions: [
        ...transitions,
        {
          id: uuid(),
          kind,
          fromClipId,
          toClipId,
          durationFrames: Math.max(MIN_TRANSITION_FRAMES, wanted),
        },
      ],
    });
    return true;
  },

  setTransitionDuration: (id, durationFrames) => {
    const { clips, assets, transitions, sequences } = get();
    const t = transitions.find((x) => x.id === id);
    if (!t) return;
    const cap = maxTransitionFrames(
      clips.find((c) => c.id === t.fromClipId),
      clips.find((c) => c.id === t.toClipId),
      assets,
      sequences,
    );
    // Even frames only: the two halves have to be whole frames.
    const clamped = Math.max(
      MIN_TRANSITION_FRAMES,
      Math.min(cap, Math.round(durationFrames / 2) * 2),
    );
    if (clamped === t.durationFrames) return;
    set({
      transitions: transitions.map((x) =>
        x.id === id ? { ...x, durationFrames: clamped } : x,
      ),
    });
  },

  removeTransition: (id) => {
    if (!get().transitions.some((t) => t.id === id)) return;
    get().commit('Remove transition');
    const st = get();
    set({
      transitions: st.transitions.filter((t) => t.id !== id),
      selectedTransitionId: st.selectedTransitionId === id ? null : st.selectedTransitionId,
    });
  },

  commit: (label) => {
    settleHistoryStep();
    const state = get();
    const { assets, mediaFolders, tracks, clips, transitions, dividers, selectedClipId, playhead, past } = state;
    // Park the open timeline into sequences so undo of section create/delete
    // can tell which timelines the step made, deleted or changed.
    const entry: HistoryEntry = {
      label,
      tracks,
      assets,
      mediaFolders,
      clips,
      transitions,
      dividers,
      sequences: sequencesWithLive(state),
      selectedClipId,
      playhead,
    };
    set({
      past: [...past, entry].slice(-HISTORY_LIMIT),
      future: [],
      lastHistoryLabel: label,
    });
    unsettledStep = entry;
    queueMicrotask(() => {
      if (unsettledStep === entry) settleHistoryStep();
    });
  },

  undo: () => {
    settleHistoryStep();
    const state = get();
    const { past, future, assets, mediaFolders, tracks, clips, transitions, dividers, sequences, selectedClipId, playhead } = state;
    const previous = past[past.length - 1];
    if (!previous) return;
    const { live, sequences: restored } = restoreStep(state, previous);
    noteSequenceListChange(sequences, restored);
    set({
      past: past.slice(0, -1),
      future: [
        {
          label: previous.label,
          tracks,
          assets,
          mediaFolders,
          clips,
          transitions,
          dividers,
          // Redo takes back exactly what this undo did to the other timelines.
          ...(previous.sequences ? { sequences: sequencesWithLive(state), sequencesAfter: restored } : {}),
          selectedClipId,
          playhead,
        },
        ...future,
      ].slice(0, HISTORY_LIMIT),
      assets: previous.assets,
      mediaFolders: previous.mediaFolders ?? [],
      ...live,
      sequences: restored,
      selectedClipId: previous.selectedClipId,
      playhead: previous.playhead,
      isPlaying: false,
      clipMovePreview: null,
    });
  },

  redo: () => {
    settleHistoryStep();
    const state = get();
    const { past, future, assets, mediaFolders, tracks, clips, transitions, dividers, sequences, selectedClipId, playhead } = state;
    const next = future[0];
    if (!next) return;
    const { live, sequences: restored } = restoreStep(state, next);
    noteSequenceListChange(sequences, restored);
    set({
      past: [
        ...past,
        {
          label: next.label,
          assets,
          mediaFolders,
          tracks,
          clips,
          transitions,
          dividers,
          ...(next.sequences ? { sequences: sequencesWithLive(state), sequencesAfter: restored } : {}),
          selectedClipId,
          playhead,
        },
      ].slice(-HISTORY_LIMIT),
      future: future.slice(1),
      assets: next.assets,
      mediaFolders: next.mediaFolders ?? [],
      ...live,
      sequences: restored,
      selectedClipId: next.selectedClipId,
      playhead: next.playhead,
      isPlaying: false,
      clipMovePreview: null,
    });
  },

  canUndo: () => get().past.length > 0,
  canRedo: () => get().future.length > 0,
  undoLabel: () => get().past[get().past.length - 1]?.label ?? null,
  redoLabel: () => get().future[0]?.label ?? null,

  totalDuration: () => {
    const clips = get().clips;
    const fps = get().settings.fps;
    const max = clips.reduce((m, c) => Math.max(m, c.startFrame + c.durationFrames), fps * 5);
    return Math.max(fps * 5, max);
  },

}));

/**
 * Keep transitions honest about the timeline.
 *
 * Delete, move, split, ripple-close, undo and the agent's own edits can all
 * break the join a transition sits on. Pruning inside each of those would mean
 * remembering to do it in a dozen places and forgetting in the thirteenth, so
 * the clip list is watched instead - one rule, no matter what caused the edit.
 */
useProjectStore.subscribe((state, prev) => {
  if (state.clips === prev.clips || !state.transitions.length) return;
  const kept = pruneTransitions(state.transitions, state.clips);
  if (kept !== state.transitions) useProjectStore.setState({ transitions: kept });
});

/**
 * Editing inside a section must update its Main holder immediately. Waiting
 * until magnet is toggled left the longer section sitting on top of the next
 * shot. Skip live drag/scrub so parent packing is not per-pointer-move.
 */
useProjectStore.subscribe((state, prev) => {
  if (state.clips === prev.clips) return;
  if (state.clipMovePreview || state.scrubbing) return;
  const sequences = sequencesAfterSectionEdit(state);
  if (sequences !== state.sequences) useProjectStore.setState({ sequences });
});

export { ASPECT_SIZES };
