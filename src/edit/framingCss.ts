/**
 * CSS for a clip's framing layer from its sampled transform. Shared by the
 * player (Composition) and the scrub still (PreviewPanel) so both draw the
 * same picture; the export draws the same geometry in electron/render.cjs
 * (scale / position) and electron/transformKeys.cjs styleFilters (crop,
 * opacity, rotation).
 *
 * Order matters and matches the export: the crop is cut in the frame box
 * (clip-path is in the element's own coordinates), then opacity, then the
 * element is rotated, scaled about its centre and moved.
 */
import type React from 'react';
import type { SampledTransform } from './transformKeyframes';

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

export function framingCss(t: SampledTransform): React.CSSProperties | undefined {
  const { scale, posX: x, posY: y } = t;
  const rotation = t.rotation || 0;
  const opacity = clamp(t.opacity ?? 1, 0, 1);
  const crop = [t.cropT, t.cropR, t.cropB, t.cropL].map((v) => clamp(v || 0, 0, 0.45));
  const moved = !(scale === 1 && x === 0 && y === 0 && rotation === 0);
  const cropped = crop.some((v) => v > 0);
  if (!moved && opacity >= 1 && !cropped) return undefined;
  const style: React.CSSProperties = {};
  if (moved) {
    style.transform =
      `translate(${(x * 100).toFixed(4)}%, ${(y * 100).toFixed(4)}%) scale(${scale})` +
      (rotation ? ` rotate(${rotation.toFixed(4)}deg)` : '');
  }
  if (opacity < 1) style.opacity = opacity;
  if (cropped) style.clipPath = `inset(${crop.map((v) => `${(v * 100).toFixed(4)}%`).join(' ')})`;
  return style;
}
