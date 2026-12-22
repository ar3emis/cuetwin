type TimedClip = {
  kind: string;
  trackId: string;
  startFrame: number;
  durationFrames: number;
  sequenceId?: string;
};

function spanEnd(clips: TimedClip[]) {
  return clips.reduce((m, c) => Math.max(m, c.startFrame + c.durationFrames), 0);
}

/**
 * Compound/section under the playhead, including its last painted frame and
 * the exclusive out-point (End / magnet snap). Last match wins so a nested
 * section on top of another is the one that receives the take.
 */
export function sectionUnderPlayhead<T extends TimedClip>(clips: T[], playhead: number): T | null {
  const frame = Math.max(0, Math.round(playhead));
  let hit: T | null = null;
  for (const clip of clips) {
    if (clip.kind !== 'compound' || !clip.sequenceId) continue;
    const start = clip.startFrame;
    const end = clip.startFrame + clip.durationFrames;
    if (frame >= start && frame <= end) hit = clip;
  }
  return hit;
}

/**
 * Where a finished recording should start on this track.
 * Parked on the last picture (or past it) means append after the last clip - 
 * overlapping the last frame is what made takes look like they never landed.
 */
export function recordingAppendFrame(playhead: number, clips: TimedClip[], trackId?: string) {
  const pool = trackId ? clips.filter((c) => c.trackId === trackId) : clips;
  const end = spanEnd(pool);
  const frame = Math.max(0, Math.round(playhead));
  if (end > 0 && frame >= end - 1) return end;
  return frame;
}
