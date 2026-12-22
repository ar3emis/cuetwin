/** Global trim-silence prefs - not per clip. Right-click Trim silence reads these. */

export type TrimSilenceSettings = {
  thresholdDb: number;
  minSilenceSeconds: number;
  padSeconds: number;
  breatherSeconds: number;
  speechAware: boolean;
};

export const TRIM_SILENCE_DEFAULTS: TrimSilenceSettings = {
  // Softer gate + longer edge pad so quiet sentence endings (s/t/f, decaying vowels)
  // are not clipped when Trim silence runs. Min silence is short enough that
  // mid-clip flat gaps (~0.35s+) still become cuts; internal pads stay tighter
  // than edge pads so those cuts are not glued back together.
  thresholdDb: -40,
  minSilenceSeconds: 0.35,
  padSeconds: 0.28,
  breatherSeconds: 0,
  // Ordinary silence cuts do not need to queue for Whisper word recognition.
  speechAware: false,
};

export const TRIM_SILENCE_CHANGED = 'cuetwin:trim-silence-settings';

const KEY = 'cuetwin_trim_silence';

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

function num(value: unknown, fallback: number, min: number, max: number) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return clamp(n, min, max);
}

export function normalizeTrimSilenceSettings(
  raw: Partial<TrimSilenceSettings> | null | undefined,
): TrimSilenceSettings {
  const src = raw && typeof raw === 'object' ? raw : {};
  let pad = num(src.padSeconds, TRIM_SILENCE_DEFAULTS.padSeconds, 0, 1);
  // Older default (0.08s) clipped soft tails; bump only that legacy value.
  if (src.padSeconds != null && Number(src.padSeconds) > 0 && Number(src.padSeconds) <= 0.2) {
    pad = TRIM_SILENCE_DEFAULTS.padSeconds;
  }
  let thr = num(src.thresholdDb, TRIM_SILENCE_DEFAULTS.thresholdDb, -60, -8);
  if (src.thresholdDb != null && Number(src.thresholdDb) === -32 || Number(src.thresholdDb) === -35) {
    thr = TRIM_SILENCE_DEFAULTS.thresholdDb;
  }
  let minSilence = num(src.minSilenceSeconds, TRIM_SILENCE_DEFAULTS.minSilenceSeconds, 0.1, 4);
  // Older default (0.7s) skipped visible mid-clip flats; migrate only that value.
  if (src.minSilenceSeconds != null && Number(src.minSilenceSeconds) === 0.7) {
    minSilence = TRIM_SILENCE_DEFAULTS.minSilenceSeconds;
  }
  return {
    thresholdDb: thr,
    minSilenceSeconds: minSilence,
    padSeconds: pad,
    breatherSeconds: num(src.breatherSeconds, TRIM_SILENCE_DEFAULTS.breatherSeconds, 0, 2),
    speechAware: src.speechAware === true,
  };
}

function readStorage(): TrimSilenceSettings {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return { ...TRIM_SILENCE_DEFAULTS };
    return normalizeTrimSilenceSettings(JSON.parse(raw) as Partial<TrimSilenceSettings>);
  } catch {
    return { ...TRIM_SILENCE_DEFAULTS };
  }
}

let cached: TrimSilenceSettings | null = null;

export function getTrimSilenceSettings(): TrimSilenceSettings {
  if (!cached) cached = readStorage();
  // Same reference until setTrimSilenceSettings - a fresh object each read
  // infinite-loops useSyncExternalStore and blanks the editor.
  return cached;
}

export function setTrimSilenceSettings(next: Partial<TrimSilenceSettings>): TrimSilenceSettings {
  cached = normalizeTrimSilenceSettings({ ...getTrimSilenceSettings(), ...next });
  try {
    localStorage.setItem(KEY, JSON.stringify(cached));
  } catch {
    /* private mode */
  }
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(TRIM_SILENCE_CHANGED));
  }
  return cached;
}

export function subscribeTrimSilenceSettings(listener: () => void): () => void {
  if (typeof window === 'undefined') return () => undefined;
  window.addEventListener(TRIM_SILENCE_CHANGED, listener);
  window.addEventListener('storage', listener);
  return () => {
    window.removeEventListener(TRIM_SILENCE_CHANGED, listener);
    window.removeEventListener('storage', listener);
  };
}
