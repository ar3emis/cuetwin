import { pruneTransitions, type HistoryEntry } from '../store/projectStore';
import type { MediaAsset, Sequence, TimelineClip, Track, TrackDivider, Transition } from '../types';

/**
 * Merging a section that automation edited in a hidden editor back into the
 * project the user has open (see shadowHost.ts for who calls this and when).
 *
 * Pure functions over plain project data: nothing here touches the store.
 */

/** Everything a timeline holds; what the hidden editor sends back after a command. */
export interface SequenceContent {
  tracks: Track[];
  clips: TimelineClip[];
  transitions: Transition[];
  dividers: TrackDivider[];
}

/**
 * A project as the store (or one undo step) sees it: every timeline in
 * `sequences`, except that the open one's real contents are the top-level
 * arrays and its own entry in `sequences` is stale.
 */
export interface ProjectView extends SequenceContent {
  sequences: Sequence[];
  activeSequenceId: string;
}

/** Guard against compounds that end up containing each other. */
const MAX_NESTING = 8;
const parkedContent = new WeakMap<Sequence, SequenceContent>();

function spanOfClips(clips: TimelineClip[]): number {
  if (!clips.length) return 1;
  return Math.max(1, ...clips.map((c) => c.startFrame + c.durationFrames));
}

function cyrb53(text: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

/**
 * Fingerprint of a timeline's contents at a frame rate. Two copies with the
 * same key hold the same edit, so the hidden editor's work can replace the
 * editor's copy without overwriting anything the user did to it meanwhile.
 * The rate is part of it: the same numbers at another rate are another edit.
 */
export function sequenceContentKey(content: SequenceContent, fps: number): string {
  // A clip made from library media plays whatever file its asset points at:
  // `src` is rewritten in every timeline when the editor finishes a preview
  // proxy or a remux. That is bookkeeping, not an edit, so it is left out -
  // otherwise importing a video would make every timeline using it look
  // changed by the user a minute later.
  const clips = (content.clips || []).map((clip) => (clip.assetId && clip.src !== undefined ? { ...clip, src: undefined } : clip));
  const text = JSON.stringify([content.tracks || [], clips, content.transitions || [], content.dividers || []]);
  return `${fps}:${text.length}:${cyrb53(text)}`;
}

/**
 * Point clips made from library media at the file their asset has now, as the
 * store does whenever an asset's url changes. `only` limits it to some assets.
 * Returns the same array when nothing had to change.
 */
export function followAssetUrls(clips: TimelineClip[], urlOf: Map<string, string>, only?: Set<string>): TimelineClip[] {
  let changed = false;
  const next = clips.map((clip) => {
    if (!clip.assetId || (only && !only.has(clip.assetId))) return clip;
    const url = urlOf.get(clip.assetId);
    if (!url || clip.src === url) return clip;
    changed = true;
    return { ...clip, src: url };
  });
  return changed ? next : clips;
}

/** The top timeline a section belongs to: follow its parents up. */
export function rootSequenceOf(view: ProjectView, sequenceId: string): string {
  const parentOf = (id: string): string | null => {
    const declared = view.sequences.find((s) => s.id === id)?.parentSequenceId;
    if (declared && view.sequences.some((s) => s.id === declared)) return declared;
    const holder = view.sequences.find((s) => s.id !== id
      && (contentOf(view, s.id)?.clips || []).some((c) => c.kind === 'compound' && c.sequenceId === id));
    return holder ? holder.id : null;
  };
  let current = sequenceId;
  for (let depth = 0; depth < MAX_NESTING; depth++) {
    const parent = parentOf(current);
    if (!parent) break;
    current = parent;
  }
  return current;
}

/** The contents of one timeline in a view; null when it does not exist there. */
export function contentOf(view: ProjectView, sequenceId: string): SequenceContent | null {
  if (sequenceId === view.activeSequenceId) {
    return { tracks: view.tracks, clips: view.clips, transitions: view.transitions, dividers: view.dividers };
  }
  const seq = view.sequences.find((s) => s.id === sequenceId);
  if (!seq) return null;
  // The same arrays every time for the same timeline object: callers compare
  // these by identity, and a fresh [] for a timeline saved without one (older
  // projects have no dividers or transitions) would look like a change.
  let content = parkedContent.get(seq);
  if (!content) {
    content = { tracks: seq.tracks || [], clips: seq.clips || [], transitions: seq.transitions || [], dividers: seq.dividers || [] };
    parkedContent.set(seq, content);
  }
  return content;
}

/**
 * Resize the compound clips that stand for a section whose length changed,
 * and move what follows them by the same amount so picture and narration
 * after the section stay together.
 *
 * Growing always ripples. Shrinking ripples only when nothing else spans the
 * part that went away: pulling the later clips back under a clip that crosses
 * that point would overlap it, so the gap is left for the user instead.
 */
function resizeHolders(clips: TimelineClip[], sectionId: string, span: number): TimelineClip[] {
  const resized = clips
    .filter((c) => c.kind === 'compound' && c.sequenceId === sectionId && (c.durationFrames !== span || (c.trimBefore || 0) !== 0))
    .map((c) => ({ id: c.id, end: c.startFrame + c.durationFrames, delta: span - c.durationFrames }));
  if (!resized.length) return clips;
  const ripple = resized.filter((r) => {
    if (r.delta > 0) return true;
    if (r.delta === 0) return false;
    const newEnd = r.end + r.delta;
    return !clips.some((c) => c.id !== r.id && c.startFrame < r.end && c.startFrame + c.durationFrames > newEnd);
  });
  return clips.map((c) => {
    const shift = ripple.filter((r) => r.id !== c.id && c.startFrame >= r.end).reduce((sum, r) => sum + r.delta, 0);
    const holder = resized.some((r) => r.id === c.id);
    if (!holder && !shift) return c;
    return {
      ...c,
      ...(holder ? { durationFrames: span, trimBefore: 0 } : {}),
      ...(shift ? { startFrame: Math.max(0, c.startFrame + shift) } : {}),
    };
  });
}

/**
 * Put new contents into one timeline of a view and bring every timeline that
 * holds it as a section back in step - its parents, and theirs.
 *
 * Returns the same `sequences` array and top-level arrays when nothing in
 * them had to change, so callers can tell what to write back.
 */
export function applySectionContent(view: ProjectView, sequenceId: string, content: SequenceContent): ProjectView {
  const active = view.activeSequenceId;
  let live: SequenceContent = { tracks: view.tracks, clips: view.clips, transitions: view.transitions, dividers: view.dividers };
  let sequences = view.sequences;
  const clipsOf = (id: string) => (id === active ? live.clips : sequences.find((s) => s.id === id)?.clips || []);

  if (sequenceId === active) {
    live = { tracks: content.tracks, clips: content.clips, transitions: content.transitions, dividers: content.dividers };
  } else {
    const held = sequences.find((s) => s.id === sequenceId);
    if (!held) return view;
    if (held.tracks !== content.tracks || held.clips !== content.clips || held.transitions !== content.transitions || held.dividers !== content.dividers) {
      sequences = sequences.map((s) => (s.id === sequenceId
        ? { ...s, tracks: content.tracks, clips: content.clips, transitions: content.transitions, dividers: content.dividers }
        : s));
    }
  }

  const queue = [sequenceId];
  const seen = new Set<string>();
  for (let depth = 0; queue.length && depth < MAX_NESTING * 4; depth++) {
    const sectionId = queue.shift()!;
    if (seen.has(sectionId)) continue;
    seen.add(sectionId);
    const span = spanOfClips(clipsOf(sectionId));
    for (const parent of sequences) {
      if (parent.id === sectionId) continue;
      const before = clipsOf(parent.id);
      const after = resizeHolders(before, sectionId, span);
      if (after === before) continue;
      if (parent.id === active) {
        live = { ...live, clips: after, transitions: pruneTransitions(live.transitions, after) };
      } else {
        sequences = sequences.map((s) => (s.id === parent.id
          ? { ...s, clips: after, transitions: pruneTransitions(s.transitions || [], after) }
          : s));
      }
      if (spanOfClips(after) !== spanOfClips(before)) queue.push(parent.id);
    }
  }
  if (sequences === view.sequences && live.clips === view.clips && live.tracks === view.tracks
    && live.transitions === view.transitions && live.dividers === view.dividers) return view;
  return { sequences, activeSequenceId: active, ...live };
}

/** Assets the hidden editor made, minus any the project already has. */
export function assetsToAdd(existing: MediaAsset[], incoming: MediaAsset[]): MediaAsset[] {
  const have = new Set(existing.map((a) => a.id));
  const fresh: MediaAsset[] = [];
  for (const asset of incoming || []) {
    if (!asset || typeof asset.id !== 'string' || have.has(asset.id)) continue;
    have.add(asset.id);
    fresh.push(asset);
  }
  return fresh;
}

/** Apply field-level changes the hidden editor made to assets the project already had (a probe, a new length). */
export function patchAssets(assets: MediaAsset[], patches: Record<string, Partial<MediaAsset>>): MediaAsset[] {
  const ids = Object.keys(patches || {});
  if (!ids.length) return assets;
  let changed = false;
  const next = assets.map((asset) => {
    const patch = patches[asset.id];
    if (!patch) return asset;
    changed = true;
    return { ...asset, ...patch, id: asset.id };
  });
  return changed ? next : assets;
}

/**
 * Bring one undo/redo step of another timeline up to date with a merged
 * section, so undoing an older edit there cannot take the section back to
 * what it held before automation worked on it, or drop the media it made.
 *
 * `ownerId` is the timeline whose stack the step is on: its contents are the
 * step's top-level arrays. Steps from before the section existed are left
 * alone - undoing past its creation removes it, as it always did.
 */
export function rebaseHistoryEntry(
  entry: HistoryEntry,
  ownerId: string,
  sequenceId: string,
  content: SequenceContent,
  added: MediaAsset[],
  patches: Record<string, Partial<MediaAsset>>,
): HistoryEntry {
  if (ownerId === sequenceId) return entry;
  let assets = patchAssets(entry.assets || [], patches);
  const fresh = assetsToAdd(assets, added);
  if (fresh.length) assets = [...assets, ...fresh];
  if (!entry.sequences || !entry.sequences.some((s) => s.id === sequenceId)) {
    return assets === entry.assets ? entry : { ...entry, assets };
  }
  const view = applySectionContent({
    sequences: entry.sequences,
    activeSequenceId: ownerId,
    tracks: entry.tracks,
    clips: entry.clips,
    transitions: entry.transitions || [],
    dividers: entry.dividers || [],
  }, sequenceId, content);
  // How the step left the timelines gets the merged section too, so undoing
  // the step still sees the merge as not part of it. Every timeline there,
  // the owner's included, holds its own contents: none is the open one.
  const after = entry.sequencesAfter && entry.sequencesAfter.some((s) => s.id === sequenceId)
    ? applySectionContent({ sequences: entry.sequencesAfter, activeSequenceId: '', tracks: [], clips: [], transitions: [], dividers: [] }, sequenceId, content).sequences
    : entry.sequencesAfter;
  return { ...entry, assets, sequences: view.sequences, sequencesAfter: after, tracks: view.tracks, clips: view.clips, transitions: view.transitions, dividers: view.dividers };
}

/**
 * Field-level differences between an asset as the hidden editor was given it
 * and as it is now. Only what the editor changed travels back, so a change
 * the user's window made to another field of the same asset is kept.
 */
export function assetPatch(before: MediaAsset, after: MediaAsset): Partial<MediaAsset> | null {
  const patch: Record<string, unknown> = {};
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  for (const key of keys) {
    if (key === 'id') continue;
    const a = (before as unknown as Record<string, unknown>)[key];
    const b = (after as unknown as Record<string, unknown>)[key];
    if (a === b) continue;
    if (JSON.stringify(a) === JSON.stringify(b)) continue;
    // JSON drops undefined; a cleared field has to arrive as something.
    patch[key] = b === undefined ? null : b;
  }
  return Object.keys(patch).length ? (patch as Partial<MediaAsset>) : null;
}
