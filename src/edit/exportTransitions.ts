import type { RenderTransition, Sequence, TimelineClip, Transition } from '../types';

/** Inspect only occurrences that contribute to this export, including trimmed compounds. */
export function hasVisibleExportTransitions(
  clips: TimelineClip[], transitions: Transition[], sequences: Sequence[], renderedClips: TimelineClip[],
): boolean {
  const renderedIds = renderedClips.filter(clip => clip.durationFrames > 0).map(clip => clip.id);
  const bySequence = new Map(sequences.map(sequence => [sequence.id, sequence]));
  const present = (id: string) => renderedIds.some(rendered => rendered === id || rendered.startsWith(`${id}:`));
  const visit = (items: TimelineClip[], joins: Transition[], prefix: string, start: number, end: number, depth: number): boolean => {
    const byId = new Map(items.map(clip => [clip.id, clip]));
    for (const join of joins) {
      const from = byId.get(join.fromClipId), to = byId.get(join.toClipId);
      if (!from || !to || join.durationFrames <= 0) continue;
      if (!present(`${prefix}${from.id}`) && !present(`${prefix}${to.id}`)) continue;
      const half = join.durationFrames / 2;
      if (to.startFrame + half > start && to.startFrame - half < end) return true;
    }
    if (depth >= 8) return false;
    for (const holder of items) {
      if (holder.kind !== 'compound' || !holder.sequenceId || !present(`${prefix}${holder.id}`)) continue;
      const sequence = bySequence.get(holder.sequenceId);
      if (!sequence) continue;
      const visibleStart = Math.max(start, holder.startFrame);
      const visibleEnd = Math.min(end, holder.startFrame + holder.durationFrames);
      if (visibleEnd <= visibleStart) continue;
      const rate = holder.playbackRate && holder.playbackRate > 0 ? holder.playbackRate : 1;
      if (visit(sequence.clips || [], sequence.transitions || [], `${prefix}${holder.id}:`,
        holder.trimBefore + (visibleStart - holder.startFrame) * rate,
        holder.trimBefore + (visibleEnd - holder.startFrame) * rate, depth + 1)) return true;
    }
    return false;
  };
  return visit(clips, transitions, '', 0, Infinity, 0);
}

type FrameMap = (frame: number) => number;
const clipRate = (clip: TimelineClip) => clip.playbackRate && clip.playbackRate > 0 ? clip.playbackRate : 1;
const picture = (clip: TimelineClip) => clip.kind === 'video' || clip.kind === 'image';

/** Map joins against the same occurrence IDs and per-level rounding as flattenCompounds. */
function mappedTransitions(clips: TimelineClip[], transitions: Transition[], sequences: Sequence[], renderedClips: TimelineClip[], strict: boolean): RenderTransition[] {
  const bySequence = new Map(sequences.map(sequence => [sequence.id, sequence]));
  const visible = renderedClips.filter(clip => clip.durationFrames > 0);
  const byRenderedId = new Map(visible.map(clip => [clip.id, clip]));
  const present = (id: string) => visible.some(clip => clip.id === id || clip.id.startsWith(`${id}:`));
  const mapped: RenderTransition[] = [];
  const childMap = (holder: TimelineClip, outer: FrameMap): FrameMap => frame =>
    outer(Math.round(holder.startFrame + (frame - holder.trimBefore) / clipRate(holder)));

  // A compound boundary may borrow more of its boundary shot, but must not
  // silently replace a different shot just outside the holder's trim window.
  const boundaryContent = (holder: TimelineClip, prefix: string, outer: FrameMap) => {
    const content: Array<{ id: string; kind: TimelineClip['kind']; start: number; end: number }> = [];
    const collect = (item: TimelineClip, stem: string, map: FrameMap, start: number, end: number, depth: number): void => {
      const id = `${stem}${item.id}`;
      if (item.kind !== 'compound') {
        content.push({ id, kind: item.kind, start: Math.max(start, map(item.startFrame)), end: Math.min(end, map(item.startFrame + item.durationFrames)) });
        return;
      }
      if (depth >= 8 || !item.sequenceId) return;
      const sequence = bySequence.get(item.sequenceId);
      if (!sequence) return;
      const nextStart = depth === 0 ? start : Math.max(start, map(item.startFrame));
      const nextEnd = depth === 0 ? end : Math.min(end, map(item.startFrame + item.durationFrames));
      const nextMap = childMap(item, map);
      for (const child of sequence.clips || []) {
        collect(child, `${id}:`, nextMap, nextStart, nextEnd, depth + 1);
      }
    };
    collect(holder, prefix, outer, -Infinity, Infinity, 0);
    return content;
  };

  const endpoint = (item: TimelineClip, prefix: string, cut: number, half: number, side: 'from' | 'to', map: FrameMap): { clip: TimelineClip; handleFrames?: number } => {
    const id = `${prefix}${item.id}`;
    if (item.kind !== 'compound') {
      const result = byRenderedId.get(id);
      if (!result) throw new Error('A transition includes hidden clips. Show both endpoint clips before exporting.');
      return { clip: result };
    }
    const leaves = visible.filter(clip => clip.id.startsWith(`${id}:`));
    const atBoundary = (clip: TimelineClip) => side === 'from'
      ? clip.startFrame < cut && clip.startFrame + clip.durationFrames >= cut
      : clip.startFrame <= cut && clip.startFrame + clip.durationFrames > cut;
    const pictures = leaves.filter(clip => picture(clip) && atBoundary(clip));
    const candidates = pictures.length ? pictures : leaves.filter(clip => clip.kind === 'audio' && atBoundary(clip));
    if (candidates.length !== 1) throw new Error('This compound transition needs one visible shot or audio clip at each boundary. Layered or empty boundaries cannot be exported yet.');
    const result = candidates[0];
    const content = boundaryContent(item, prefix, map);
    const range = content.find(leaf => leaf.id === result.id);
    // Do not borrow a different shot outside the compound. Use the available
    // boundary-shot frames, then hold its edge for the rest of the dissolve.
    let handleFrames = Math.max(0, Math.min(half, side === 'from'
      ? (range?.end ?? cut) - cut : cut - (range?.start ?? cut)));
    for (const leaf of content) {
      if (leaf.id === result.id || leaf.end <= leaf.start || leaf.kind === 'audio') continue;
      if (side === 'from' && leaf.start >= cut) handleFrames = Math.min(handleFrames, leaf.start - cut);
      if (side === 'to' && leaf.end <= cut) handleFrames = Math.min(handleFrames, cut - leaf.end);
    }
    const windowStart = side === 'from' ? cut - half : cut - handleFrames;
    const windowEnd = side === 'from' ? cut + handleFrames : cut + half;
    if (content.some(leaf => leaf.id !== result.id && leaf.end > leaf.start && leaf.start < windowEnd && leaf.end > windowStart
      && (result.kind === 'audio' ? leaf.kind === 'audio' : leaf.kind !== 'audio'))) {
      throw new Error('This compound transition includes layered pictures or titles. Move the join into one unlayered shot before exporting.');
    }
    if (result.kind === 'audio' && handleFrames < half) throw new Error('This audio transition needs more source audio at the compound boundary.');
    return { clip: result, ...(handleFrames < half ? { handleFrames: Math.floor(handleFrames) } : {}) };
  };

  const visit = (items: TimelineClip[], joins: Transition[], prefix: string, start: number, end: number, map: FrameMap, depth: number) => {
    const byId = new Map(items.map(clip => [clip.id, clip]));
    for (const join of joins) {
      const from = byId.get(join.fromClipId), to = byId.get(join.toClipId);
      if (!from || !to || join.durationFrames <= 0 || (!present(`${prefix}${from.id}`) && !present(`${prefix}${to.id}`))) continue;
      const cut = to.startFrame, localHalf = join.durationFrames / 2;
      if (cut + localHalf <= start || cut - localHalf >= end) continue;
      try {
        if (cut - localHalf < start || cut + localHalf > end) {
          throw new Error('A compound trim cuts through a transition. Include the complete transition window or remove that join before exporting.');
        }
        const frame = map(cut);
        // Each half must fit the rounded output-frame grid without borrowing
        // beyond the original source window at faster compound playback rates.
        const half = Math.min(frame - map(cut - localHalf), map(cut + localHalf) - frame);
        if (half < 1) throw new Error('A compound transition is shorter than two output frames at this playback speed. Lengthen it before exporting.');
        const fromEndpoint = endpoint(from, prefix, frame, half, 'from', map);
        const toEndpoint = endpoint(to, prefix, frame, half, 'to', map);
        const a = fromEndpoint.clip, b = toEndpoint.clip;
        if (a.startFrame + a.durationFrames !== frame || b.startFrame !== frame) {
          throw new Error('Compound frame rounding leaves a gap or overlap at this transition. Adjust the compound playback speed or trim before exporting.');
        }
        mapped.push({ ...join, id: `${prefix}${join.id}`, fromClipId: a.id, toClipId: b.id, durationFrames: half * 2,
          ...(fromEndpoint.handleFrames !== undefined ? { fromHandleFrames: fromEndpoint.handleFrames } : {}),
          ...(toEndpoint.handleFrames !== undefined ? { toHandleFrames: toEndpoint.handleFrames } : {}),
          ...((from.kind === 'compound' || to.kind === 'compound') ? { compoundBoundary: true } : {}) });
      } catch (error) {
        if (strict) throw error;
      }
    }
    if (depth >= 8) return;
    for (const holder of items) {
      if (holder.kind !== 'compound' || !holder.sequenceId || !present(`${prefix}${holder.id}`)) continue;
      const sequence = bySequence.get(holder.sequenceId);
      if (!sequence) continue;
      const visibleStart = Math.max(start, holder.startFrame);
      const visibleEnd = Math.min(end, holder.startFrame + holder.durationFrames);
      if (visibleEnd <= visibleStart) continue;
      const rate = clipRate(holder);
      visit(sequence.clips || [], sequence.transitions || [], `${prefix}${holder.id}:`,
        holder.trimBefore + (visibleStart - holder.startFrame) * rate,
        holder.trimBefore + (visibleEnd - holder.startFrame) * rate, childMap(holder, map), depth + 1);
    }
  };
  visit(clips, transitions, '', 0, Infinity, frame => Math.round(frame), 0);
  return mapped;
}

/** Export refuses a visible join it cannot reproduce instead of silently cutting. */
export function exportTransitionsForRender(clips: TimelineClip[], transitions: Transition[], sequences: Sequence[], renderedClips: TimelineClip[]): RenderTransition[] {
  return mappedTransitions(clips, transitions, sequences, renderedClips, true);
}

/** A malformed/partial join must not crash preview or hide other valid joins. */
export function previewTransitionsForRender(clips: TimelineClip[], transitions: Transition[], sequences: Sequence[], renderedClips: TimelineClip[]): RenderTransition[] {
  return mappedTransitions(clips, transitions, sequences, renderedClips, false);
}
