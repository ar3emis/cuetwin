/**
 * Timeline clipboard across projects.
 *
 * The clip clipboard lives in the store and survives switching project tabs,
 * so a paste can land in a project with another frame rate or without the
 * copied media / nested sections. Frames are counted at the project's fps, so
 * pasting 60 fps numbers into a 30 fps project doubled every length (and every
 * keyframe time). This module converts the payload the same way a project fps
 * change does (see timelineFps.ts) and brings along the assets and section
 * sequences the clips reference when the target project lacks them.
 * Pure - no store import - so tests can load it.
 */
import type { MediaAsset, Sequence, TimelineClip } from '../types';
import { rescaleAssets, rescaleClips, rescaleSequences } from './timelineFps';

export interface ClipboardMeta {
  /** Timeline fps of the project the clips were copied from. */
  fps: number;
  /** Library assets the copied clips (and their nested sections) point at. */
  assets: MediaAsset[];
  /** Section / compound sequences the copied clips reference, nested ones included. */
  sequences: Sequence[];
}

function referencedSequences(clips: TimelineClip[], sequences: Sequence[]): Sequence[] {
  const byId = new Map(sequences.map((s) => [s.id, s]));
  const out: Sequence[] = [];
  const seen = new Set<string>();
  const queue = clips.filter((c) => c.sequenceId).map((c) => c.sequenceId as string);
  while (queue.length) {
    const id = queue.shift() as string;
    if (seen.has(id)) continue;
    seen.add(id);
    const seq = byId.get(id);
    if (!seq) continue;
    out.push(seq);
    for (const c of seq.clips || []) if (c.sequenceId && !seen.has(c.sequenceId)) queue.push(c.sequenceId);
  }
  return out;
}

export function clipboardMetaFor(
  clips: TimelineClip[],
  assets: MediaAsset[],
  sequences: Sequence[],
  fps: number,
): ClipboardMeta {
  const seqs = referencedSequences(clips, sequences || []);
  const assetIds = new Set<string>();
  for (const c of clips) if (c.assetId) assetIds.add(c.assetId);
  for (const s of seqs) for (const c of s.clips || []) if (c.assetId) assetIds.add(c.assetId);
  return {
    fps,
    assets: (assets || []).filter((a) => assetIds.has(a.id)).map((a) => ({ ...a })),
    sequences: JSON.parse(JSON.stringify(seqs)) as Sequence[],
  };
}

const pathKey = (p: string | undefined) => String(p || '').trim().replace(/\\/g, '/').toLowerCase();

export interface PastePlan {
  clips: TimelineClip[];
  /** Assets to append to the target library (missing there). */
  addAssets: MediaAsset[];
  /** Sequences to append to the target project (missing there). */
  addSequences: Sequence[];
  /** newFps / sourceFps applied to every frame number (1 = same rate). */
  scale: number;
}

export function adaptClipboardForPaste(
  clips: TimelineClip[],
  meta: ClipboardMeta | null | undefined,
  target: { fps: number; assets: MediaAsset[]; sequences: Sequence[] },
): PastePlan {
  if (!meta) return { clips, addAssets: [], addSequences: [], scale: 1 };
  const k = meta.fps > 0 && target.fps > 0 && meta.fps !== target.fps ? target.fps / meta.fps : 1;
  const assetMap = new Map<string, string>();
  const addAssets: MediaAsset[] = [];
  const haveIds = new Set((target.assets || []).map((a) => a.id));
  const byPath = new Map((target.assets || []).map((a) => [pathKey(a.path), a.id]));
  for (const asset of rescaleAssets(meta.assets, k)) {
    if (haveIds.has(asset.id)) continue;
    const samePath = asset.path ? byPath.get(pathKey(asset.path)) : undefined;
    if (samePath) {
      assetMap.set(asset.id, samePath);
      continue;
    }
    addAssets.push(asset);
    haveIds.add(asset.id);
    if (asset.path) byPath.set(pathKey(asset.path), asset.id);
  }
  const remap = (c: TimelineClip): TimelineClip =>
    c.assetId && assetMap.has(c.assetId) ? { ...c, assetId: assetMap.get(c.assetId) } : c;
  const haveSeq = new Set((target.sequences || []).map((s) => s.id));
  const addSequences = rescaleSequences(
    meta.sequences.filter((s) => !haveSeq.has(s.id)),
    k,
  ).map((s) => ({ ...s, clips: (s.clips || []).map(remap) }));
  return { clips: rescaleClips(clips, k).map(remap), addAssets, addSequences, scale: k };
}
