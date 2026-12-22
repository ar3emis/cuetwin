/**
 * Fit a run of clips into an audio span by retiming.
 *
 * Timeline length is `durationFrames`; source coverage is
 * `durationFrames * playbackRate`. We keep source coverage and solve for a
 * new rate so the clips pack into [spanStart, spanStart + spanDuration].
 *
 * Images and freeze frames stretch by duration only (rate stays 1).
 */

export type FitClip = {
  id: string;
  kind: string;
  freeze?: boolean;
  startFrame: number;
  durationFrames: number;
  playbackRate?: number;
};

export type FitUpdate = {
  id: string;
  startFrame: number;
  durationFrames: number;
  playbackRate: number;
};

export type FitToSpanResult = {
  ok: boolean;
  error?: string;
  updates: FitUpdate[];
  exact: boolean;
  rates: number[];
};

const MIN_RATE = 0.01;
/** No practical upper cap — was 8; fit-to-audio must not silently clamp. */
const MAX_RATE = Number.POSITIVE_INFINITY;

function canStretchWithoutSpeed(clip: FitClip): boolean {
  return clip.kind === 'image' || clip.kind === 'text' || !!clip.freeze;
}

export function planFitToSpan(
  clips: FitClip[],
  spanStart: number,
  spanDuration: number,
  opts?: { minRate?: number; maxRate?: number },
): FitToSpanResult {
  const minRate = opts?.minRate ?? MIN_RATE;
  const maxRate = opts?.maxRate ?? MAX_RATE;
  const ordered = [...clips].sort((a, b) => a.startFrame - b.startFrame || a.id.localeCompare(b.id));
  if (!ordered.length) {
    return { ok: false, error: 'No clips to retime.', updates: [], exact: false, rates: [] };
  }
  if (!(spanDuration >= 1)) {
    return { ok: false, error: 'Audio span is empty.', updates: [], exact: false, rates: [] };
  }

  const total = ordered.reduce((sum, clip) => sum + Math.max(0, clip.durationFrames), 0);
  if (total < 1) {
    return { ok: false, error: 'Selected clips have no duration.', updates: [], exact: false, rates: [] };
  }

  const raw = ordered.map((clip) => (clip.durationFrames / total) * spanDuration);
  const durations = raw.map((d) => Math.max(1, Math.round(d)));
  const drift = spanDuration - durations.reduce((sum, d) => sum + d, 0);
  durations[durations.length - 1] = Math.max(1, durations[durations.length - 1] + drift);

  let cursor = spanStart;
  let exact = true;
  const updates: FitUpdate[] = [];
  const rates: number[] = [];

  for (let i = 0; i < ordered.length; i++) {
    const clip = ordered[i];
    let durationFrames = durations[i];
    const currentRate = clip.playbackRate && clip.playbackRate > 0 ? clip.playbackRate : 1;
    const source = clip.durationFrames * currentRate;
    let playbackRate = currentRate;

    if (!canStretchWithoutSpeed(clip)) {
      playbackRate = source / durationFrames;
      if (playbackRate < minRate) {
        playbackRate = minRate;
        durationFrames = Math.max(1, Math.round(source / playbackRate));
        exact = false;
      } else if (playbackRate > maxRate) {
        playbackRate = maxRate;
        durationFrames = Math.max(1, Math.round(source / playbackRate));
        exact = false;
      }
    } else {
      playbackRate = 1;
    }

    updates.push({
      id: clip.id,
      startFrame: cursor,
      durationFrames,
      playbackRate,
    });
    rates.push(playbackRate);
    cursor += durationFrames;
  }

  return { ok: true, updates, exact, rates };
}
