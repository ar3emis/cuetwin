/** Clip gain as dB relative to unity (0 dB = volume 1). */

export const VOLUME_DB_MIN = -24;
export const VOLUME_DB_MAX = 12;
/** Linear gain ceiling (~+12 dB). */
export const VOLUME_LINEAR_MAX = Math.pow(10, VOLUME_DB_MAX / 20);

export function linearToDb(linear: number): number {
  const n = Number(linear);
  if (!Number.isFinite(n) || n <= 0) return VOLUME_DB_MIN;
  return Math.max(VOLUME_DB_MIN, Math.min(VOLUME_DB_MAX, 20 * Math.log10(n)));
}

export function dbToLinear(db: number): number {
  const n = Number(db);
  if (!Number.isFinite(n)) return 1;
  if (n <= VOLUME_DB_MIN) return 0;
  return Math.min(VOLUME_LINEAR_MAX, Math.pow(10, n / 20));
}

export function formatVolumeDb(linear: number): string {
  if ((Number(linear) || 0) <= 0) return '-inf dB';
  const db = linearToDb(linear);
  const rounded = Math.round(db * 10) / 10;
  const sign = rounded > 0 ? '+' : '';
  return sign + rounded.toFixed(1) + ' dB';
}
