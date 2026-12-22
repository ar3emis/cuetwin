/** Global loudness / enhance prefs for the Audio tab, recordings, and generates. */

export type AudioMixSettings = {
  /** Integrated target, LUFS. Conversation sits around -20, not streaming-loud -16. */
  targetLufs: number;
  /** True-peak ceiling in dBTP. */
  truePeakDb: number;
  /** Pull a hot opening clause toward the rest of the take. */
  evenDynamics: boolean;
  /** Run the local voice model's cleanup (denoise + even delivery) after generate. */
  enhanceWithAi: boolean;
  /** Apply loudness + even-dynamics when a take is generated. */
  applyOnGenerate: boolean;
  /** Apply the same pass when a microphone recording is saved. */
  applyOnRecord: boolean;
  /**
   * Level new takes to the voice already in the project instead of
   * targetLufs, which then only applies to a project with no voice yet.
   */
  matchProject: boolean;
};

export const AUDIO_MIX_DEFAULTS: AudioMixSettings = {
  targetLufs: -20,
  truePeakDb: -3,
  evenDynamics: true,
  enhanceWithAi: true,
  applyOnGenerate: true,
  applyOnRecord: true,
  matchProject: true,
};

export const AUDIO_MIX_CHANGED = 'cuetwin:audio-mix-settings';

const KEY = 'cuetwin_audio_mix';
/** Bump when factory loudness changes so old -16 / -1.5 prefs become conversation level. */
const LOUDNESS_PRESET = 3;

type StoredAudioMix = Partial<AudioMixSettings> & { loudnessPreset?: number };

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

function num(value: unknown, fallback: number, min: number, max: number) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return clamp(n, min, max);
}

/**
 * Prefs written before preset 3 can hold a level this tab cannot set. A write
 * from outside the app left targetLufs at -11.5 and truePeakDb at -1.2, which
 * levelled takes about 6 dB hot; the peak ceiling has no control at all, so a
 * stale value there is unfixable by hand. Take both back to the factory pair
 * once, then leave the slider alone.
 */
function needsLoudnessRepair(src: StoredAudioMix) {
  if (Number(src.loudnessPreset) === LOUDNESS_PRESET) return false;
  const lufs = Number(src.targetLufs);
  const tp = src.truePeakDb == null ? -1.5 : Number(src.truePeakDb);
  if (lufs === -16 && tp === -1.5) return true;
  return (
    !Number.isFinite(lufs)
    || lufs > -18
    || tp !== AUDIO_MIX_DEFAULTS.truePeakDb
  );
}

export function normalizeAudioMixSettings(
  raw: Partial<AudioMixSettings> | StoredAudioMix | null | undefined,
): AudioMixSettings {
  const src: StoredAudioMix = raw && typeof raw === 'object' ? raw : {};
  const migrate = needsLoudnessRepair(src);
  return {
    targetLufs: migrate
      ? AUDIO_MIX_DEFAULTS.targetLufs
      : num(src.targetLufs, AUDIO_MIX_DEFAULTS.targetLufs, -24, -14),
    truePeakDb: migrate
      ? AUDIO_MIX_DEFAULTS.truePeakDb
      : num(src.truePeakDb, AUDIO_MIX_DEFAULTS.truePeakDb, -6, -0.1),
    evenDynamics: src.evenDynamics !== false,
    enhanceWithAi: src.enhanceWithAi !== false,
    applyOnGenerate: src.applyOnGenerate !== false,
    applyOnRecord: src.applyOnRecord !== false,
    matchProject: src.matchProject !== false,
  };
}

function readStorage(): AudioMixSettings {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return { ...AUDIO_MIX_DEFAULTS };
    const parsed = JSON.parse(raw) as StoredAudioMix;
    const next = normalizeAudioMixSettings(parsed);
    if (Number(parsed.loudnessPreset) !== LOUDNESS_PRESET) {
      try {
        localStorage.setItem(KEY, JSON.stringify({ ...next, loudnessPreset: LOUDNESS_PRESET }));
      } catch {
        /* private mode */
      }
    }
    return next;
  } catch {
    return { ...AUDIO_MIX_DEFAULTS };
  }
}

let cached: AudioMixSettings | null = null;

export function getAudioMixSettings(): AudioMixSettings {
  if (!cached) cached = readStorage();
  // Same reference until setAudioMixSettings - useSyncExternalStore blanks
  // the whole app (React #185) if getSnapshot returns a new object each time.
  return cached;
}

export function setAudioMixSettings(next: Partial<AudioMixSettings>): AudioMixSettings {
  cached = normalizeAudioMixSettings({ ...getAudioMixSettings(), ...next, loudnessPreset: LOUDNESS_PRESET });
  try {
    localStorage.setItem(KEY, JSON.stringify({ ...cached, loudnessPreset: LOUDNESS_PRESET }));
  } catch {
    /* private mode */
  }
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(AUDIO_MIX_CHANGED));
  }
  return cached;
}

export function subscribeAudioMixSettings(listener: () => void): () => void {
  if (typeof window === 'undefined') return () => undefined;
  window.addEventListener(AUDIO_MIX_CHANGED, listener);
  window.addEventListener('storage', listener);
  return () => {
    window.removeEventListener(AUDIO_MIX_CHANGED, listener);
    window.removeEventListener('storage', listener);
  };
}

export function formatLufs(value: number): string {
  const n = Number(value);
  if (!Number.isFinite(n)) return ' - LUFS';
  return `${n.toFixed(1)} LUFS`;
}
