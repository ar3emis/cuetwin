type FrameClip = {
  startFrame: number;
  durationFrames: number;
  kind: string;
};

function paintsOnMonitor(kind: string) {
  return kind === 'video' || kind === 'image' || kind === 'compound' || kind === 'text';
}

/** Inclusive last timeline frame a clip paints. The out-point handle sits on the next tick. */
export function clipPreviewFrameForTrim(
  startFrame: number,
  durationFrames: number,
  side: 'start' | 'end',
) {
  const start = Math.max(0, Math.round(startFrame));
  const duration = Math.max(1, Math.round(durationFrames));
  if (side === 'start') return start;
  return start + duration - 1;
}

/** Inclusive last frame that still belongs to a clip (not the empty tick after it). */
export function lastContentFrame(clips: Array<{ startFrame: number; durationFrames: number }>) {
  const end = clips.reduce((m, c) => Math.max(m, c.startFrame + c.durationFrames), 0);
  return Math.max(0, end - 1);
}

/**
 * Clips occupy `[start, start+duration)`. The out-point tick is the next frame
 * after the last painted picture. Magnet snap, End, and the last pixel of a
 * clip bar all land there - and the monitor used to go black because nothing
 * covers that frame. Map it to the last picture when no other shot starts on it.
 */
export function playheadPaintFrame(playhead: number, clips: FrameClip[]) {
  const frame = Math.max(0, Math.round(playhead));
  let painted: number | null = null;
  for (const clip of clips) {
    if (!paintsOnMonitor(clip.kind)) continue;
    const end = clip.startFrame + clip.durationFrames;
    if (frame >= clip.startFrame && frame < end) return frame;
    if (frame === end) painted = Math.max(clip.startFrame, end - 1);
  }
  return painted ?? frame;
}

/**
 * ffmpeg / HTML5 currentTime at EOF is often a black buffer. Stay one picture
 * before duration so the last tile and scrub still are real frames.
 */
export function lastPictureSeconds(durationSeconds: number, fps = 30) {
  if (!(durationSeconds > 0)) return 0;
  return Math.max(0, durationSeconds - 1 / Math.max(1, fps));
}

/** Source time for a pixel column of a clip, never past the last painted frame. */
export function clipSourceSecondsAt(
  clip: {
    trimBefore: number;
    durationFrames: number;
    playbackRate?: number;
    freeze?: boolean;
  },
  xPx: number,
  pxPerFrame: number,
  fps: number,
  clipWidthPx?: number,
) {
  const width = clipWidthPx ?? Number.POSITIVE_INFINITY;
  const x = Math.min(Math.max(0, xPx), Math.max(0, width - 1e-6));
  if (clip.freeze) return clip.trimBefore / fps;
  const rate = clip.playbackRate || 1;
  const local = (x / pxPerFrame) * rate;
  const lastLocal = Math.max(0, clip.durationFrames - 1) * rate;
  return (clip.trimBefore + Math.min(local, lastLocal)) / fps;
}
