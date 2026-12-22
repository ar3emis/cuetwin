/**
 * Viewport (preview canvas) resolution. Preview-only: the project/export size
 * in settings.width/height never changes here.
 *
 * The Remotion Player lays the composition out at `compositionWidth x
 * compositionHeight` CSS pixels and then CSS-scales that box to fit the pane,
 * so this number is what every in-composition layer is sized, filtered,
 * masked and (for the hold-canvas) redrawn at. Auto targets ~720p on the
 * short edge so a 4K timeline plays back like a 720p one.
 */
export type PreviewResolutionMode = 'auto' | 'full' | 'half' | 'quarter';

export const PREVIEW_RESOLUTION_MODES: { id: PreviewResolutionMode; label: string; title: string }[] = [
  { id: 'auto', label: 'Auto', title: 'About 720p (short edge), never above the project size - fastest smooth playback' },
  { id: 'full', label: 'Full', title: 'Project size, capped at a 1920px long edge (the 4K React tree is too heavy to play)' },
  { id: 'half', label: 'Half', title: 'Half of Full' },
  { id: 'quarter', label: 'Quarter', title: 'A quarter of Full' },
];

export const PREVIEW_RESOLUTION_KEY = 'cuetwin_preview_resolution';
/** Short-edge target for Auto: 720 = "720p" for landscape, portrait and square alike. */
export const AUTO_SHORT_EDGE = 720;
/** Long-edge cap for Full - the pre-existing preview limit. */
export const FULL_LONG_EDGE_CAP = 1920;

const even = (n: number) => Math.max(2, Math.round(n / 2) * 2);

function isMode(v: unknown): v is PreviewResolutionMode {
  return v === 'auto' || v === 'full' || v === 'half' || v === 'quarter';
}

/** Composition pixels for the preview in `mode`. Never larger than the project. */
export function previewResolutionSize(width: number, height: number, mode: PreviewResolutionMode = 'auto') {
  const w = Math.max(2, Math.round(width) || 2);
  const h = Math.max(2, Math.round(height) || 2);
  const long = Math.max(w, h);
  const short = Math.min(w, h);
  const fullScale = Math.min(1, FULL_LONG_EDGE_CAP / long);
  let scale: number;
  switch (mode) {
    case 'full': scale = fullScale; break;
    case 'half': scale = fullScale / 2; break;
    case 'quarter': scale = fullScale / 4; break;
    default: scale = Math.min(1, AUTO_SHORT_EDGE / short); break;
  }
  if (scale >= 1) return { width: w, height: h, scale: 1 };
  return { width: even(w * scale), height: even(h * scale), scale };
}

/** Short label for a project size: 4K / 1440p / 1080p / 720p, else WxH. */
export function projectSizeLabel(width: number, height: number): string {
  const short = Math.min(width, height);
  if (short >= 2160) return '4K';
  if (short >= 1440) return '1440p';
  if (short >= 1080) return '1080p';
  if (short >= 720) return '720p';
  return `${width}x${height}`;
}

/** Text for the viewport's top-right badge. */
export function previewResolutionLabel(
  preview: { width: number; height: number },
  project: { width: number; height: number },
  mode: PreviewResolutionMode,
): string {
  const res = `${preview.width}x${preview.height}`;
  const modeLabel = PREVIEW_RESOLUTION_MODES.find((m) => m.id === mode)?.label || 'Auto';
  const same = preview.width === project.width && preview.height === project.height;
  return same ? `${res} ${modeLabel}` : `${res} ${modeLabel} (${projectSizeLabel(project.width, project.height)} project)`;
}

let current: PreviewResolutionMode | null = null;
const listeners = new Set<() => void>();

export function getPreviewResolutionMode(): PreviewResolutionMode {
  if (current) return current;
  let stored: unknown = null;
  try {
    stored = typeof localStorage !== 'undefined' ? localStorage.getItem(PREVIEW_RESOLUTION_KEY) : null;
  } catch {
    stored = null;
  }
  current = isMode(stored) ? stored : 'auto';
  return current;
}

export function setPreviewResolutionMode(mode: PreviewResolutionMode) {
  if (!isMode(mode)) return;
  current = mode;
  try {
    localStorage.setItem(PREVIEW_RESOLUTION_KEY, mode);
  } catch {
    /* a lost pref must never break the preview */
  }
  listeners.forEach((fn) => fn());
}

export function subscribePreviewResolution(fn: () => void) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
