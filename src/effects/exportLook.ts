/**
 * The export-job fields for a clip's look: ffmpeg filters for its filter and
 * video effects, and its mask geometry (electron/render.cjs turns that into a
 * filter graph). Omitted entirely for an untouched clip, so its export args
 * stay byte-for-byte what they were.
 */
import type { ClipMask, TimelineClip } from '../types';
import { exportEffectFilters } from './catalog';
import { sanitizeMask } from './mask';

export function exportLookFields(
  clip: Pick<TimelineClip, 'effects' | 'mask'>,
  opts: { alpha?: boolean } = {},
): { effectFilters?: string[]; mask?: ClipMask } {
  const out: { effectFilters?: string[]; mask?: ClipMask } = {};
  const filters = exportEffectFilters(clip, opts);
  if (filters.length) out.effectFilters = filters;
  const mask = sanitizeMask(clip.mask);
  if (mask) out.mask = mask;
  return out;
}
