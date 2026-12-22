/**
 * Named editorial styles, trained from the user's finished videos.
 *
 * This is not a generative-video fine-tune. Scene cuts, speech ratio, and
 * canvas size from the source videos become pacing defaults the chat agent
 * (and remove_dead_air / trailers) actually follows. Multiple styles can
 * live side by side; "none" means the agent uses its own judgement.
 */
import type { MotionAnalysis, SilenceAnalysis } from '../types';

export const EDIT_STYLES_KEY = 'cuetwin_edit_styles_v1';
export const ACTIVE_EDIT_STYLE_KEY = 'cuetwin_active_edit_style';
export const EDIT_STYLES_CHANGED = 'cuetwin:edit-styles-changed';
export const STYLE_VIDEOS_KEY = 'cuetwin_style_videos_v1';
export const STYLE_VIDEOS_CHANGED = 'cuetwin:style-videos-changed';

export interface StyleVideo {
  id: string;
  name: string;
  path: string;
  added: number;
}

export interface EditStyleSource {
  assetId: string;
  name: string;
  durationSeconds: number;
  shotCount: number;
  medianShotSec: number;
}

export interface EditStyle {
  id: string;
  name: string;
  created: number;
  updated: number;
  sources: EditStyleSource[];
  medianShotSec: number;
  p10ShotSec: number;
  p90ShotSec: number;
  cutsPerMinute: number;
  speechRatio: number;
  width?: number;
  height?: number;
  mergeGapSeconds: number;
  minSilenceSeconds: number;
  padSeconds: number;
  minKeepSeconds: number;
  trailerShotSeconds: number;
  summary: string;
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, n));
}

function pct(sorted: number[], p: number): number {
  if (!sorted.length) return 0;
  const i = (sorted.length - 1) * p;
  const lo = Math.floor(i);
  const hi = Math.ceil(i);
  if (lo === hi) return sorted[lo];
  return sorted[lo] * (1 - (i - lo)) + sorted[hi] * (i - lo);
}

function shotLengths(changes: number[], duration: number): number[] {
  const cuts = [0, ...changes.filter((t) => t > 0.25 && t < duration - 0.25), duration]
    .sort((a, b) => a - b)
    .filter((t, i, arr) => i === 0 || t - arr[i - 1] > 0.12);
  const shots: number[] = [];
  for (let i = 1; i < cuts.length; i++) shots.push(cuts[i] - cuts[i - 1]);
  return shots.filter((s) => s > 0.12);
}

function slugify(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'style';
}

export function listStyles(): EditStyle[] {
  try {
    const raw = localStorage.getItem(EDIT_STYLES_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as EditStyle[];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function persist(styles: EditStyle[]): void {
  localStorage.setItem(EDIT_STYLES_KEY, JSON.stringify(styles));
  window.dispatchEvent(new CustomEvent(EDIT_STYLES_CHANGED));
}

export function getActiveStyleId(): string {
  return localStorage.getItem(ACTIVE_EDIT_STYLE_KEY) || '';
}

export function getActiveStyle(): EditStyle | null {
  const id = getActiveStyleId();
  if (!id) return null;
  return listStyles().find((s) => s.id === id) || null;
}

export function setActiveStyleId(id: string): void {
  if (!id || id === 'none') localStorage.removeItem(ACTIVE_EDIT_STYLE_KEY);
  else localStorage.setItem(ACTIVE_EDIT_STYLE_KEY, id);
  window.dispatchEvent(new CustomEvent(EDIT_STYLES_CHANGED));
}

export function deleteStyle(id: string): boolean {
  const next = listStyles().filter((s) => s.id !== id);
  if (next.length === listStyles().length) return false;
  persist(next);
  if (getActiveStyleId() === id) setActiveStyleId('');
  return true;
}

export function saveStyle(style: EditStyle): EditStyle {
  const styles = listStyles();
  const idx = styles.findIndex((s) => s.id === style.id);
  if (idx >= 0) styles[idx] = style;
  else styles.unshift(style);
  persist(styles);
  return style;
}

export function stylePromptBlock(): string {
  const style = getActiveStyle();
  if (!style) {
    return 'Active edit style: none. Use your own editorial judgement. Do not pretend a user-trained style is selected.';
  }
  return [
    `Active edit style: "${style.name}" (trained on ${style.sources.length} video${style.sources.length === 1 ? '' : 's'}).`,
    style.summary,
    `Pass these unless the user overrides them: merge_gap_seconds=${style.mergeGapSeconds}, min_silence_seconds=${style.minSilenceSeconds}, pad_seconds=${style.padSeconds}, min_keep_seconds=${style.minKeepSeconds}.`,
    `Target shot length about ${style.medianShotSec.toFixed(1)}s (typical ${style.p10ShotSec.toFixed(1)}-${style.p90ShotSec.toFixed(1)}s, ${style.cutsPerMinute.toFixed(1)} cuts/min).`,
    'Match this pacing. Do not switch to a different editorial feel unless they ask.',
  ].join(' ');
}

function buildStyle(
  id: string,
  name: string,
  created: number,
  sources: EditStyleSource[],
  shots: number[],
  speechSeconds: number,
  totalSeconds: number,
  width?: number,
  height?: number,
): EditStyle {
  const sorted = [...shots].sort((a, b) => a - b);
  const medianShotSec = pct(sorted, 0.5) || 2.4;
  const p10ShotSec = pct(sorted, 0.1) || 0.8;
  const p90ShotSec = pct(sorted, 0.9) || 6;
  const cutsPerMinute = totalSeconds > 0 ? (shots.length / totalSeconds) * 60 : 12;
  const speechRatio = totalSeconds > 0 ? speechSeconds / totalSeconds : 0.5;
  const mergeGapSeconds = Number(clamp(medianShotSec * 0.45, 1.2, 5).toFixed(2));
  const minSilenceSeconds = Number(clamp(medianShotSec * 0.4, 0.8, 2.5).toFixed(2));
  const padSeconds = Number(clamp(p10ShotSec * 0.2, 0.15, 0.5).toFixed(2));
  const minKeepSeconds = Number(clamp(p10ShotSec * 0.5, 0.4, 1.2).toFixed(2));
  const trailerShotSeconds = Number(clamp(medianShotSec, 1.4, 3.2).toFixed(2));
  const canvas = width && height ? `${width}x${height}` : 'unknown canvas';
  const talk =
    speechRatio > 0.55 ? 'speech-led (keep talking, cut dead air)'
    : speechRatio > 0.25 ? 'mixed speech and picture'
    : 'picture-led (keep visual activity even when quiet)';
  const summary =
    `${shots.length} shots across ${totalSeconds.toFixed(0)}s. Median shot ${medianShotSec.toFixed(1)}s, ` +
    `${cutsPerMinute.toFixed(1)} cuts/min, ${(speechRatio * 100).toFixed(0)}% talking, ${talk}, ${canvas}.`;

  return {
    id,
    name,
    created,
    updated: Date.now(),
    sources,
    medianShotSec: Number(medianShotSec.toFixed(2)),
    p10ShotSec: Number(p10ShotSec.toFixed(2)),
    p90ShotSec: Number(p90ShotSec.toFixed(2)),
    cutsPerMinute: Number(cutsPerMinute.toFixed(2)),
    speechRatio: Number(speechRatio.toFixed(3)),
    width,
    height,
    mergeGapSeconds,
    minSilenceSeconds,
    padSeconds,
    minKeepSeconds,
    trailerShotSeconds,
    summary,
  };
}

export function listStyleVideos(): StyleVideo[] {
  try {
    const raw = localStorage.getItem(STYLE_VIDEOS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as StyleVideo[];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function persistVideos(videos: StyleVideo[]): void {
  localStorage.setItem(STYLE_VIDEOS_KEY, JSON.stringify(videos));
  window.dispatchEvent(new CustomEvent(STYLE_VIDEOS_CHANGED));
}

export function addStyleVideos(incoming: Array<{ name: string; path: string }>): StyleVideo[] {
  const videos = listStyleVideos();
  for (const file of incoming) {
    if (!file.path) continue;
    if (videos.some((v) => v.path.toLowerCase() === file.path.toLowerCase())) continue;
    videos.push({
      id: `sv-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      name: file.name || file.path.split(/[\\/]/).pop() || 'video',
      path: file.path,
      added: Date.now(),
    });
  }
  persistVideos(videos);
  return videos;
}

export function removeStyleVideo(id: string): void {
  persistVideos(listStyleVideos().filter((v) => v.id !== id));
}

export async function trainStyleFromVideos(
  name: string,
  videos: Array<{ id: string; name: string; path: string }>,
  onProgress: (message: string) => void,
): Promise<EditStyle> {
  const trimmed = name.trim();
  if (!trimmed) throw new Error('Give the style a name.');
  const usable = videos.filter((a) => a.path && /[\\/]/.test(a.path));
  if (!usable.length) {
    throw new Error('Upload finished videos in Style Studio first - click to upload, or drop a folder.');
  }

  const bridge = window.cuetwin;
  if (!bridge?.analyzeMotion || !bridge?.analyzeSilence) {
    throw new Error('Style training needs the desktop app (ffmpeg is not in this window).');
  }

  const sources: EditStyleSource[] = [];
  const allShots: number[] = [];
  let speechSeconds = 0;
  let totalSeconds = 0;
  let width: number | undefined;
  let height: number | undefined;

  for (let i = 0; i < usable.length; i++) {
    const asset = usable[i];
    onProgress(`Training "${trimmed}" - ${i + 1}/${usable.length}: ${asset.name}`);

    const probe = await bridge.probeMedia(asset.path);
    const duration = (probe.ok && probe.durationSeconds) || 0;
    if (probe.ok && probe.width && !width) {
      width = probe.width;
      height = probe.height;
    }

    let motion: MotionAnalysis = { ok: false };
    try {
      motion = await bridge.analyzeMotion(asset.path, {
        jobId: `style-motion-${asset.id}`,
        sceneThreshold: 0.03,
      });
    } catch (err) {
      onProgress(`Skipped motion scan on ${asset.name}: ${err instanceof Error ? err.message : 'error'}`);
    }

    let silence: SilenceAnalysis = { ok: false };
    try {
      silence = await bridge.analyzeSilence(asset.path, {
        jobId: `style-sil-${asset.id}`,
        thresholdDb: -32,
        minSilenceSeconds: 0.6,
        padSeconds: 0.15,
      });
    } catch {
      // Speech ratio stays at 0 for this file; shot stats still count.
    }

    const shots = motion.ok && motion.changes?.length && duration
      ? shotLengths(motion.changes, duration)
      : duration > 0
        ? [duration]
        : [];
    const spoken = (silence.ok && silence.keptSeconds) || 0;
    const dur = (silence.ok && silence.durationSeconds) || duration;
    speechSeconds += spoken;
    totalSeconds += dur;
    allShots.push(...shots);

    const localSorted = [...shots].sort((a, b) => a - b);
    sources.push({
      assetId: asset.id,
      name: asset.name,
      durationSeconds: Number(dur.toFixed(1)),
      shotCount: shots.length,
      medianShotSec: Number((pct(localSorted, 0.5) || 0).toFixed(2)),
    });
  }

  if (!allShots.length) {
    throw new Error('Could not read cuts from those videos. Try different files, or re-import them.');
  }

  const existing = listStyles().find((s) => s.name.toLowerCase() === trimmed.toLowerCase());
  const id = existing?.id || uniqueId(slugify(trimmed));
  const style = buildStyle(
    id,
    trimmed,
    existing?.created || Date.now(),
    sources,
    allShots,
    speechSeconds,
    totalSeconds,
    width,
    height,
  );
  saveStyle(style);
  return style;
}

function uniqueId(base: string): string {
  const used = new Set(listStyles().map((s) => s.id));
  if (!used.has(base)) return base;
  let n = 2;
  while (used.has(`${base}-${n}`)) n += 1;
  return `${base}-${n}`;
}
