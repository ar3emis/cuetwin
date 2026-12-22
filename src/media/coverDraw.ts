/**
 * object-fit: cover for canvas. Contain letterboxes; cover fills the frame
 * the same way Composition's Html5Video does, so a 16:9 capture in a 16:9
 * preview never grows false side bars from a 1-pixel aspect mismatch.
 */
export function coverDrawRect(
  srcW: number,
  srcH: number,
  destW: number,
  destH: number,
): { x: number; y: number; w: number; h: number } {
  const scale = Math.max(destW / srcW, destH / srcH);
  const w = srcW * scale;
  const h = srcH * scale;
  return { x: (destW - w) / 2, y: (destH - h) / 2, w, h };
}

export function drawVideoCover(
  ctx: CanvasRenderingContext2D,
  video: CanvasImageSource & { videoWidth: number; videoHeight: number },
  destW: number,
  destH: number,
) {
  if (!video.videoWidth || !video.videoHeight) return;
  const r = coverDrawRect(video.videoWidth, video.videoHeight, destW, destH);
  ctx.drawImage(video, r.x, r.y, r.w, r.h);
}
