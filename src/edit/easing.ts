/**
 * Keyframe easing curves. u in [0,1] -> eased progress in [0,1].
 * Mirrored exactly (same closed forms) by electron/transformKeys.cjs so the
 * export follows the preview curve; tests compare the two.
 */
import type { KeyEase } from '../types';

export const KEY_EASES: { id: KeyEase; label: string }[] = [
  { id: 'linear', label: 'Linear' },
  { id: 'in', label: 'Ease in' },
  { id: 'out', label: 'Ease out' },
  { id: 'in-out', label: 'Ease in-out' },
];

export function easeProgress(kind: KeyEase | undefined, u: number): number {
  const t = u <= 0 ? 0 : u >= 1 ? 1 : u;
  switch (kind) {
    case 'in':
      return t * t * t;
    case 'out':
      return 1 - Math.pow(1 - t, 3);
    case 'in-out':
      return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
    default:
      return t;
  }
}
