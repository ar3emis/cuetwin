/**
 * Shape masks - the Mask tab.
 *
 * The preview draws a mask as an SVG image used for CSS `mask-image`; the
 * export draws the same shape with ffmpeg's geq in electron/render.cjs
 * (maskGraph). Both work from the numbers on the clip:
 *
 *   hard shape (ellipse or rounded rectangle, rotated about its centre)
 *   -> inverted if asked -> Gaussian feather -> blend between "outside"
 *   (hidden to black at `opacity`, or a blurred copy) and the picture.
 *
 * Feathering the shape and then blending is linear in the mask value, so
 * blurring the white shape over its background here equals ffmpeg blurring the
 * 0/255 mask and merging with it.
 */
import type { ClipMask } from '../types';

export const MASK_SHAPES: Array<{ shape: ClipMask['shape']; label: string }> = [
  { shape: 'rectangle', label: 'Rectangle' },
  { shape: 'circle', label: 'Circle' },
];

/** A new mask: centred, a little inside the frame, round for circles whatever the aspect. */
export function defaultMask(shape: ClipMask['shape'], aspect: number): ClipMask {
  const ratio = Number.isFinite(aspect) && aspect > 0 ? aspect : 16 / 9;
  const width = shape === 'circle' ? Math.min(0.5, 0.6 / ratio) : 0.6;
  const height = shape === 'circle' ? width * ratio : 0.6;
  return {
    shape,
    x: 0,
    y: 0,
    width: round4(width),
    height: round4(height),
    rotation: 0,
    radius: shape === 'rectangle' ? 0.08 : 0,
    feather: 0.01,
    opacity: 1,
    invert: false,
    outside: 'hide',
    blur: 0.02,
  };
}

const round4 = (n: number) => Math.round(n * 10000) / 10000;
const clamp = (n: unknown, lo: number, hi: number, fallback: number) => {
  const v = Number(n);
  return Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : fallback;
};

/** Mask values kept inside the ranges both renderers accept. */
export function sanitizeMask(mask: Partial<ClipMask> | undefined): ClipMask | undefined {
  if (!mask || (mask.shape !== 'rectangle' && mask.shape !== 'circle')) return undefined;
  return {
    shape: mask.shape,
    x: clamp(mask.x, -2, 2, 0),
    y: clamp(mask.y, -2, 2, 0),
    width: clamp(mask.width, 0.01, 4, 0.5),
    height: clamp(mask.height, 0.01, 4, 0.5),
    rotation: clamp(mask.rotation, -360, 360, 0),
    radius: clamp(mask.radius, 0, 0.5, 0),
    feather: clamp(mask.feather, 0, 0.5, 0),
    opacity: clamp(mask.opacity, 0, 1, 1),
    invert: mask.invert === true,
    outside: mask.outside === 'blur' ? 'blur' : 'hide',
    blur: clamp(mask.blur, 0, 0.2, 0.02),
  };
}

/** The shape as an SVG element in a W x H box. */
function shapeMarkup(mask: ClipMask, w: number, h: number, fill: string): string {
  const cx = w * (0.5 + mask.x);
  const cy = h * (0.5 + mask.y);
  const rw = Math.max(0.01, w * mask.width);
  const rh = Math.max(0.01, h * mask.height);
  const rotate = `rotate(${mask.rotation.toFixed(4)} ${cx.toFixed(3)} ${cy.toFixed(3)})`;
  if (mask.shape === 'circle') {
    return `<ellipse cx='${cx.toFixed(3)}' cy='${cy.toFixed(3)}' rx='${(rw / 2).toFixed(3)}' ry='${(rh / 2).toFixed(3)}' fill='${fill}' transform='${rotate}'/>`;
  }
  const r = Math.min(rw, rh) * mask.radius;
  return `<rect x='${(cx - rw / 2).toFixed(3)}' y='${(cy - rh / 2).toFixed(3)}' width='${rw.toFixed(3)}' height='${rh.toFixed(3)}' rx='${r.toFixed(3)}' ry='${r.toFixed(3)}' fill='${fill}' transform='${rotate}'/>`;
}

const grey = (v: number) => {
  const c = Math.round(Math.min(1, Math.max(0, v)) * 255);
  return `rgb(${c},${c},${c})`;
};

/**
 * CSS mask image for a W x H layer. `part` 'picture' is where the picture
 * shows (hide mode); 'outside' is where the blurred copy shows (blur mode).
 */
export function maskImage(mask: ClipMask, w: number, h: number, part: 'picture' | 'outside'): string {
  const width = Math.max(1, Math.round(w));
  const height = Math.max(1, Math.round(h));
  // Inside and outside values of the final mask, before the feather mixes them.
  let inside: number;
  let outside: number;
  if (part === 'picture') {
    inside = 1;
    outside = 1 - mask.opacity;
  } else {
    inside = 0;
    outside = 1;
  }
  if (mask.invert) [inside, outside] = [outside, inside];
  const sigma = mask.feather * width;
  const filter = sigma >= 0.05
    ? `<filter id='f' filterUnits='userSpaceOnUse' x='${-width}' y='${-height}' width='${width * 3}' height='${height * 3}'><feGaussianBlur stdDeviation='${sigma.toFixed(3)}'/></filter>`
    : '';
  const svg =
    `<svg xmlns='http://www.w3.org/2000/svg' width='${width}' height='${height}' viewBox='0 0 ${width} ${height}' preserveAspectRatio='none'>` +
    `<defs>${filter}<mask id='m' maskUnits='userSpaceOnUse' x='0' y='0' width='${width}' height='${height}'>` +
    `<rect width='${width}' height='${height}' fill='${grey(outside)}'/>` +
    `<g${filter ? " filter='url(#f)'" : ''}>${shapeMarkup(mask, width, height, grey(inside))}</g>` +
    `</mask></defs><rect width='${width}' height='${height}' fill='white' mask='url(#m)'/></svg>`;
  return `url("data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}")`;
}

/** CSS properties that apply a mask image to a full-size layer. */
export function maskStyle(image: string): Record<string, string> {
  return {
    maskImage: image,
    WebkitMaskImage: image,
    maskSize: '100% 100%',
    WebkitMaskSize: '100% 100%',
    maskRepeat: 'no-repeat',
    WebkitMaskRepeat: 'no-repeat',
  };
}
