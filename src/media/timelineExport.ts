import type { MediaAsset, RenderTransition, Sequence, TimelineClip, Track, TransformKeyframe } from '../types';
import { exportLookFields } from '../effects/exportLook';
import { duckSpansFor } from '../edit/ducking';
import { keyHasChannel } from '../edit/transformKeyframes';
import { envelopeExportFields } from '../edit/clipGain';

/** Transform keys as plain data (undefined when the clip has none). */
function exportKeyframes(clip: TimelineClip): TransformKeyframe[] | undefined {
  const keys = (clip.keyframes || []).filter(k => k && Number.isFinite(k.at) && keyHasChannel(k));
  return keys.length ? keys.map(k => ({ ...k })) : undefined;
}

/** Rotation / opacity / crop static fields (picture clips only; text draws itself). */
function styleExportFields(clip: TimelineClip) {
  if (clip.kind !== 'video' && clip.kind !== 'image') return {};
  const out: Partial<Record<'rotation' | 'opacity' | 'cropL' | 'cropR' | 'cropT' | 'cropB', number>> = {};
  for (const p of ['rotation', 'opacity', 'cropL', 'cropR', 'cropT', 'cropB'] as const) {
    const v = clip[p];
    if (typeof v === 'number' && Number.isFinite(v)) out[p] = v;
  }
  return out;
}

/**
 * True when some of the frame behind the picture shows through at some point:
 * opacity below 1, a rotation, or a crop (static or keyed). Such a clip must be
 * laid over whatever is underneath rather than replace it.
 */
function revealsBehind(clip: TimelineClip): boolean {
  if (clip.kind !== 'video' && clip.kind !== 'image') return false;
  const t = (p: 'rotation' | 'opacity' | 'cropL' | 'cropR' | 'cropT' | 'cropB', v: number | undefined) =>
    typeof v === 'number' && Number.isFinite(v) && Math.abs(v - (p === 'opacity' ? 1 : 0)) > 1e-6;
  const props = ['rotation', 'opacity', 'cropL', 'cropR', 'cropT', 'cropB'] as const;
  if (props.some(p => t(p, clip[p]))) return true;
  return (clip.keyframes || []).some(k => props.some(p => t(p, k[p])));
}

/** File-renderer payload shared by the Export dialog and automation. */
export function timelineExportPayload(clips: TimelineClip[], assets: MediaAsset[], tracks: Track[], fps: number, transitions: RenderTransition[] = [], sequences: Sequence[] = []) {
  const nestedRows = new Map(sequences.flatMap(sequence => (sequence.clips || []).map(clip =>
    [clip.id, (sequence.tracks || []).findIndex(track => track.id === clip.trackId)] as const)));
  const rowOf = (clip: TimelineClip) => {
    const nestedRow = clip.id.includes(':') ? nestedRows.get(clip.id.split(':').at(-1) || '') : undefined;
    if (nestedRow !== undefined && nestedRow >= 0) return nestedRow;
    const row = tracks.findIndex(track => track.id === clip.trackId);
    return row >= 0 ? row : 0;
  };
  const overlaps = (a: TimelineClip, b: TimelineClip) => a.startFrame < b.startFrame + b.durationFrames && b.startFrame < a.startFrame + a.durationFrames;
  const stackedStills = clips.filter(clip => clip.kind === 'image' && clips.some(other => other.kind === 'video' && overlaps(clip, other)));
  const compositedVideos = new Set(clips.filter(clip => clip.kind === 'video' && !clip.freeze
    && ((clip.mask && clip.mask.outside !== 'blur') || revealsBehind(clip))
    && clips.some(other => other.id !== clip.id && (other.kind === 'video' || other.kind === 'image') && rowOf(other) > rowOf(clip) && overlaps(clip, other))).map(clip => clip.id));
  const sourceFor = (clip: TimelineClip) => {
    const asset = assets.find(item => item.id === clip.assetId);
    if (!asset?.path || !/[\\/]/.test(asset.path)) throw new Error(`No source file for "${clip.name}". Re-import through the Import button.`);
    return asset as MediaAsset & { path: string };
  };
  const audible = clips.filter(clip => (clip.volume ?? 1) > 0 && !clip.freeze && (clip.kind === 'audio'
    || (clip.kind === 'video' && !clip.audioDetached && assets.find(asset => asset.id === clip.assetId)?.hasAudio !== false)));
  const ordered = clips.filter(clip => clip.kind === 'video' || clip.kind === 'audio' || (clip.kind === 'image' && !stackedStills.includes(clip)))
    .sort((a, b) => a.startFrame - b.startFrame);
  if (!ordered.length) throw new Error('Timeline has no video or audio clips.');
  return {
    transitions,
    clips: ordered.map(clip => {
      const asset = sourceFor(clip);
      const rate = clip.playbackRate || 1;
      return {
        id: clip.id,
        sourceDurationSeconds: asset.durationFrames / fps,
        kind: (clip.kind === 'image' ? 'video' : clip.kind) as 'video' | 'audio',
        still: clip.kind === 'image', sourcePath: asset.path,
        timelineStartSeconds: clip.startFrame / fps, startSeconds: clip.trimBefore / fps,
        timelineStartFrame: Math.round(clip.startFrame), timelineFrames: Math.round(clip.durationFrames),
        durationSeconds: clip.durationFrames * rate / fps, playbackRate: rate, volume: clip.volume,
        hasAudio: clip.kind !== 'image' && (clip.kind === 'audio' || (asset.hasAudio !== false && !clip.audioDetached && !clip.freeze)) && (clip.volume ?? 1) > 0,
        freeze: clip.freeze, scale: clip.scale, posX: clip.posX, posY: clip.posY, ...styleExportFields(clip),
        // Clip-local timeline frames; the renderer converts them to export frames.
        keyframes: clip.kind !== 'audio' ? exportKeyframes(clip) : undefined,
        // Fades and volume keys (seconds), drawn by electron/clipGain.cjs.
        ...(clip.kind !== 'image' ? envelopeExportFields(clip, fps) : {}),
        duckSpans: duckSpansFor(clip, audible).map(span => ({ startSeconds: span.startFrame / fps, endSeconds: span.endFrame / fps, gain: span.gain })),
        overlayPicture: compositedVideos.has(clip.id) || undefined, trackRow: Math.max(0, rowOf(clip)),
        ...(clip.kind !== 'audio' ? exportLookFields(clip, { alpha: compositedVideos.has(clip.id) }) : {}),
      };
    }),
    overlays: clips.filter(clip => clip.kind === 'text' && clip.durationFrames > 0),
    imageOverlays: stackedStills.map(clip => ({
      sourcePath: sourceFor(clip).path, startSeconds: clip.startFrame / fps, durationSeconds: clip.durationFrames / fps,
      scale: clip.scale, posX: clip.posX, posY: clip.posY, ...styleExportFields(clip), keyframes: exportKeyframes(clip), ...exportLookFields(clip, { alpha: true }), order: Math.max(0, rowOf(clip)),
    })).sort((a, b) => b.order - a.order || a.startSeconds - b.startSeconds),
  };
}
