/**
 * Export dialog choices: container + video codec, rate control, audio, fps.
 * Pure (localStorage aside) so the rules can be unit-tested.
 */
import type { ExportAudioCodec, ExportCapabilities, ExportVideoCodec } from '../types';

export type ExportContainer = 'mp4' | 'mov' | 'webm';

export interface ExportFormatOption {
  id: string;
  container: ExportContainer;
  codec: ExportVideoCodec;
  label: string;
}

export const EXPORT_FORMATS: ExportFormatOption[] = [
  { id: 'mp4-h264', container: 'mp4', codec: 'h264', label: 'MP4 - H.264' },
  { id: 'mp4-hevc', container: 'mp4', codec: 'hevc', label: 'MP4 - H.265 / HEVC' },
  { id: 'mov-h264', container: 'mov', codec: 'h264', label: 'MOV - H.264' },
  { id: 'mov-hevc', container: 'mov', codec: 'hevc', label: 'MOV - H.265 / HEVC' },
  { id: 'mov-prores', container: 'mov', codec: 'prores', label: 'MOV - Apple ProRes 422 HQ' },
  { id: 'webm-vp9', container: 'webm', codec: 'vp9', label: 'WebM - VP9' },
];

export const BITRATE_PRESETS_MBPS = [8, 16, 35, 50, 80] as const;
export const EXPORT_FPS_CHOICES = [24, 25, 30, 50, 60] as const;

export interface AudioOption {
  id: ExportAudioCodec;
  label: string;
  bitrates: number[];
  defaultBitrate?: number;
}

const AAC: AudioOption = { id: 'aac', label: 'AAC', bitrates: [128, 192, 256, 320], defaultBitrate: 192 };
const OPUS: AudioOption = { id: 'opus', label: 'Opus', bitrates: [96, 128, 160, 192, 256], defaultBitrate: 160 };
const PCM16: AudioOption = { id: 'pcm16', label: 'WAV / PCM 16-bit (uncompressed)', bitrates: [] };
const PCM24: AudioOption = { id: 'pcm24', label: 'WAV / PCM 24-bit (uncompressed)', bitrates: [] };

/** Audio codecs the container can carry (and this ffmpeg can encode, once known). */
export function audioOptionsFor(container: ExportContainer, caps?: ExportCapabilities | null): AudioOption[] {
  const a = caps?.ok ? caps.audio : undefined;
  if (container === 'webm') return a && !a.opus ? [] : [OPUS];
  if (container === 'mov') return [AAC, ...(a && !a.pcm ? [] : [PCM16, PCM24])];
  return [AAC];
}

/** Formats offered: H.264 always; others only once ffmpeg proved it can encode them. */
export function availableFormats(caps?: ExportCapabilities | null): { option: ExportFormatOption; available: boolean | null }[] {
  return EXPORT_FORMATS.map((option) => {
    if (option.codec === 'h264') return { option, available: true };
    if (!caps) return { option, available: null }; // still checking
    return { option, available: Boolean(caps.ok && caps.video?.[option.codec]?.available) };
  });
}

/**
 * Recommended average bitrate (Mbps) for H.264 by size and rate, from the
 * common upload guidance (YouTube SDR): 1080p 8 / 12 (high fps), 1440p 16 /
 * 24, 4K 35-45 / 53-68. HEVC and VP9 reach the same quality with less.
 */
export function recommendedBitrateMbps(width: number, height: number, fps: number, codec: ExportVideoCodec): number {
  const short = Math.min(width, height);
  const high = fps > 31;
  let base: number;
  if (short >= 2160) base = high ? 60 : 40;
  else if (short >= 1440) base = high ? 24 : 16;
  else if (short >= 1080) base = high ? 12 : 8;
  else if (short >= 720) base = high ? 7.5 : 5;
  else base = high ? 4 : 2.5;
  if (codec === 'hevc') base *= 0.6;
  else if (codec === 'vp9') base *= 0.7;
  return Math.round(base * 10) / 10;
}

/** ProRes 422 HQ target rates (Apple white paper), for the dialog's note. */
export function proresApproxMbps(width: number, height: number, fps: number): number {
  // ~220 Mbps at 1920x1080 29.97; scales with pixels and rate.
  return Math.round((220 * (width * height) / (1920 * 1080) * fps) / 29.97);
}

export type ExportFpsChoice = 'same' | (typeof EXPORT_FPS_CHOICES)[number];
export type RateMode = 'quality' | 'auto' | 'preset' | 'custom';

export interface ExportPrefs {
  formatId: string;
  rateMode: RateMode;
  presetMbps: number;
  customMbps: number;
  quality: number;
  audioCodec: ExportAudioCodec;
  audioBitrateK: number;
  sampleRate: 44100 | 48000;
  fps: ExportFpsChoice;
}

export const DEFAULT_EXPORT_PREFS: ExportPrefs = {
  formatId: 'mp4-h264',
  rateMode: 'auto',
  presetMbps: 16,
  customMbps: 20,
  quality: 70,
  audioCodec: 'aac',
  audioBitrateK: 192,
  sampleRate: 48000,
  fps: 'same',
};

export const EXPORT_PREFS_KEY = 'cuetwin_export_settings_v1';

export function loadExportPrefs(): ExportPrefs {
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(EXPORT_PREFS_KEY) : null;
    if (!raw) return { ...DEFAULT_EXPORT_PREFS };
    const p = JSON.parse(raw) as Partial<ExportPrefs>;
    const out: ExportPrefs = { ...DEFAULT_EXPORT_PREFS, ...p };
    if (!EXPORT_FORMATS.some((f) => f.id === out.formatId)) out.formatId = DEFAULT_EXPORT_PREFS.formatId;
    if (!['quality', 'auto', 'preset', 'custom'].includes(out.rateMode)) out.rateMode = 'auto';
    if (out.fps !== 'same' && !(EXPORT_FPS_CHOICES as readonly number[]).includes(Number(out.fps))) out.fps = 'same';
    if (out.sampleRate !== 44100) out.sampleRate = 48000;
    return out;
  } catch {
    return { ...DEFAULT_EXPORT_PREFS };
  }
}

export function saveExportPrefs(prefs: ExportPrefs) {
  try {
    localStorage.setItem(EXPORT_PREFS_KEY, JSON.stringify(prefs));
  } catch {
    /* best-effort */
  }
}

/**
 * "Same as video": each clip keeps its own frames.
 *  - one source rate  -> export at exactly that rate (no resampling at all);
 *  - several rates    -> export at the highest, so the fastest footage keeps
 *    every frame and slower clips hold each frame a little longer (repeats,
 *    never drops) at their native speed;
 *  - no known rate    -> the timeline rate.
 */
export function resolveExportFps(choice: ExportFpsChoice, sourceRates: number[], timelineFps: number) {
  if (choice !== 'same') return { fps: choice, mixed: false, fromSource: false };
  if (!sourceRates.length) return { fps: timelineFps, mixed: false, fromSource: false };
  const fps = Math.max(...sourceRates);
  return { fps, mixed: sourceRates.length > 1, fromSource: true };
}
