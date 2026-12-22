/**
 * Largest box of `aspect` (width/height) that fits in the stage.
 * Uses the full pane - a pixel cap left a postage stamp on a large canvas.
 */
export function fitPreviewFrame(availW: number, availH: number, aspect: number) {
  const wLimit = Math.max(2, availW);
  const hLimit = Math.max(2, availH);
  if (!(aspect > 0) || !Number.isFinite(aspect)) return { width: wLimit, height: hLimit };
  let width = wLimit;
  let height = width / aspect;
  if (height > hLimit) {
    height = hLimit;
    width = height * aspect;
  }
  return { width: Math.max(2, Math.round(width)), height: Math.max(2, Math.round(height)) };
}

/**
 * Remotion composition pixels. Cap the long edge so the player is not a 4K
 * React tree; the CSS box still fills the pane.
 */
export function previewCompositionSize(width: number, height: number) {
  const long = Math.max(width, height);
  if (long <= 1920) return { width, height };
  const scale = 1920 / long;
  return {
    width: Math.max(2, Math.round((width * scale) / 2) * 2),
    height: Math.max(2, Math.round((height * scale) / 2) * 2),
  };
}
