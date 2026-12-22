/**
 * Draws a picture with its filter, video effects and mask.
 *
 * One component for every place a clip's look is shown - the Remotion preview,
 * the cached scrub still, the Filters/VFX tile thumbnails - so none of them
 * can drift from the others, and all of them mirror what the export's ffmpeg
 * chain does (see catalog.ts and mask.ts for the pairing).
 *
 * The layer structure is the same with or without a look, so adding the first
 * filter to a clip restyles its video element instead of remounting it.
 */
import React from 'react';
import type { ClipEffect, ClipMask } from '../types';
import { previewLook, type SvgPrimitive } from './catalog';
import { maskImage, maskStyle, sanitizeMask } from './mask';

const FILL: React.CSSProperties = { position: 'absolute', inset: 0 };

let grainUrl: string | null = null;
/** A tile of grey noise, made once; film grain shifts it every frame. */
function grainTile(): string {
  if (grainUrl) return grainUrl;
  if (typeof document === 'undefined') return '';
  const canvas = document.createElement('canvas');
  canvas.width = 128;
  canvas.height = 128;
  const ctx = canvas.getContext('2d');
  if (!ctx) return '';
  const img = ctx.createImageData(128, 128);
  // Deterministic, so a paused frame does not shimmer between repaints.
  let seed = 1234567;
  for (let i = 0; i < img.data.length; i += 4) {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    const v = seed & 255;
    img.data[i] = v;
    img.data[i + 1] = v;
    img.data[i + 2] = v;
    img.data[i + 3] = 255;
  }
  ctx.putImageData(img, 0, 0);
  grainUrl = canvas.toDataURL('image/png');
  return grainUrl;
}

function SvgNode({ node }: { node: SvgPrimitive }): React.ReactElement {
  return React.createElement(
    node.tag,
    node.attrs,
    ...(node.children || []).map((child, i) => <SvgNode key={i} node={child} />),
  );
}

export interface LookSource {
  effects?: ClipEffect[];
  mask?: ClipMask;
}

export const LookLayer: React.FC<{
  clip: LookSource;
  /** Size of the layer the picture fills, in CSS pixels. */
  width: number;
  height: number;
  /** Clip-local frame, for moving grain. */
  frame?: number;
  children: React.ReactNode;
}> = ({ clip, width, height, frame = 0, children }) => {
  const uid = React.useId().replace(/[^A-Za-z0-9_-]/g, '');
  const look = React.useMemo(() => previewLook(clip, width, `fx${uid}`), [clip.effects, width, uid]);
  const mask = React.useMemo(() => sanitizeMask(clip.mask), [clip.mask]);
  const pictureMask = React.useMemo(
    () => (mask && mask.outside === 'hide' ? maskStyle(maskImage(mask, width, height, 'picture')) : undefined),
    [mask, width, height],
  );
  const outsideMask = React.useMemo(
    () => (mask && mask.outside === 'blur' ? maskStyle(maskImage(mask, width, height, 'outside')) : undefined),
    [mask, width, height],
  );

  return (
    <div style={{ ...FILL, ...pictureMask }}>
      {look.svgFilters.length > 0 && (
        <svg width={0} height={0} style={{ position: 'absolute' }} aria-hidden>
          <defs>
            {look.svgFilters.map((f) => (
              <filter key={f.id} id={f.id} colorInterpolationFilters="sRGB" x="0" y="0" width="100%" height="100%">
                {f.primitives.map((p, i) => <SvgNode key={i} node={p} />)}
              </filter>
            ))}
          </defs>
        </svg>
      )}
      <div style={{ ...FILL, filter: look.filter, transform: look.transform }}>{children}</div>
      {look.overlays.map((o) => (
        <div
          key={o.key}
          style={{
            ...FILL,
            ...o.style,
            ...(o.grain
              ? {
                  backgroundImage: `url(${grainTile()})`,
                  backgroundPosition: `${(frame * 53) % 128}px ${(frame * 97) % 128}px`,
                  mixBlendMode: 'overlay' as const,
                }
              : {}),
          }}
        />
      ))}
      {mask && outsideMask && (
        <div
          style={{
            ...FILL,
            ...outsideMask,
            backdropFilter: `blur(${(mask.blur * width).toFixed(2)}px)`,
            WebkitBackdropFilter: `blur(${(mask.blur * width).toFixed(2)}px)`,
          }}
        />
      )}
    </div>
  );
};
