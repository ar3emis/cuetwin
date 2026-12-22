/** Give the decoder source times, including when a cut is premounted or frozen. */
export function videoSourceRange(
  src: string,
  trim: number,
  duration: number,
  rate: number,
  fps: number,
  freeze = false,
  includeRange = true,
) {
  const start = trim / fps;
  const end = (trim + (freeze ? 1 : Math.max(1, duration * rate))) / fps;
  const base = src.split('#')[0];
  // Keep an explicit, stable fragment: without one Remotion appends changing
  // trim boundaries itself and reloads the decoder on every handle move.
  // Actual preview source time comes from trimBefore and the frame clock.
  if (!includeRange) return `${base}#t=0`;
  return `${base}#t=${start.toFixed(6)},${end.toFixed(6)}`;
}
