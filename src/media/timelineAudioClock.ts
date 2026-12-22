/**
 * Preview audio is scheduled on the composition clock, not on Sequence mount.
 *
 * Remotion's MediaAudio only exists while its Sequence is live. With
 * layout="none" that Sequence cannot premount, so the player starts decoding
 * at the cut, then skips the already-elapsed samples (offsetBecauseOfTooLate).
 * Every take loses its first words. This planner starts from sample 0 whenever
 * the playhead is at or before the clip, and only skips time the playhead has
 * actually passed.
 */
export const TIMELINE_AUDIO_CLOCK_MARKER = '__timeline_audio_clock_from_start__';

export type AudioClockPlan = {
  when: number;
  offset: number;
  /** Source seconds consumed by AudioBufferSourceNode.start(), before rate. */
  duration: number;
};

/** file:/// URL for a local path. Segments after the drive letter are encoded. */
export function fileUrlFromPath(filePath: string): string {
  const normalized = String(filePath || '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!normalized) return '';
  return `file:///${normalized
    .split('/')
    .map((part, i) => (i === 0 ? part : encodeURIComponent(part)))
    .join('/')}`;
}

/**
 * Preview cache wavs are deleted on quit/startup. Clips still store that
 * proxy URL, so playback must also try the original file on disk.
 */
export function audioSrcCandidates(clipSrc?: string, originalSrc?: string): string[] {
  const out: string[] = [];
  for (const src of [clipSrc, originalSrc]) {
    const next = String(src || '').trim();
    if (next && !out.includes(next)) out.push(next);
  }
  return out;
}

export function planClipAudioStart(opts: {
  clipStartSec: number;
  clipDurationSec: number;
  trimSec: number;
  sourceDurationSec?: number;
  compositionTimeSec: number;
  contextTimeSec: number;
  /** ctx.currentTime = audioAnchorSec + compositionTimeSec */
  audioAnchorSec?: number;
  playbackRate?: number;
  lookaheadSec?: number;
}): AudioClockPlan | null {
  if (TIMELINE_AUDIO_CLOCK_MARKER.length < 0) return null;
  const rate = opts.playbackRate && opts.playbackRate > 0 ? opts.playbackRate : 1;
  const lookahead = Number.isFinite(opts.lookaheadSec) ? Math.max(0, opts.lookaheadSec as number) : 0.005;
  const trim = Math.max(0, opts.trimSec);
  const dur = Math.max(0, opts.clipDurationSec);
  if (dur <= 0) return null;

  const elapsed = opts.compositionTimeSec - opts.clipStartSec;
  if (elapsed >= dur) return null;

 // Clip rate changes source consumption, never the composition clock. The player keeps
  // this at 0 until it first re-anchors, which would start every upcoming
  // take immediately (overlapping voices / noise). Ignore a stale anchor.
  const expectedAnchor = opts.contextTimeSec - opts.compositionTimeSec;
  const anchor =
    typeof opts.audioAnchorSec === 'number' &&
    Number.isFinite(opts.audioAnchorSec) &&
    Math.abs(opts.audioAnchorSec - expectedAnchor) <= 0.25
      ? opts.audioAnchorSec
      : expectedAnchor;

  if (elapsed <= 0) {
    const startAt = anchor + opts.clipStartSec;
    const when = Math.max(opts.contextTimeSec + lookahead, startAt);
    const maxDur =
      typeof opts.sourceDurationSec === 'number'
        ? Math.max(0, opts.sourceDurationSec - trim)
        : dur * rate;
    if (maxDur <= 0) return null;
    return { when, offset: trim, duration: Math.min(dur * rate, maxDur) };
  }

  const when = opts.contextTimeSec + lookahead;
  const offset = trim + elapsed * rate;
  const remaining = (dur - elapsed) * rate;
  const maxDur =
    typeof opts.sourceDurationSec === 'number'
      ? Math.max(0, opts.sourceDurationSec - offset)
      : remaining;
  if (remaining <= 0 || maxDur <= 0) return null;
  return { when, offset, duration: Math.min(remaining, maxDur) };
}
