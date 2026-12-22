import type { MediaAsset, TimelineClip, VoiceGenerationMeta, VoiceScriptSource } from '../types';
import type { VoiceParams } from './voiceClone';

export const OPEN_AI_TAB_EVENT = 'cuetwin-open-ai-tab';

/** PCM WAV duration from a base64 payload - used so streamed sentences cannot overlap. */
export function wavSecondsFromBase64(dataBase64: string): number | null {
  const raw = String(dataBase64 || '').replace(/\s+/g, '');
  if (raw.length < 64) return null;
  let pad = 0;
  if (raw.endsWith('==')) pad = 2;
  else if (raw.endsWith('=')) pad = 1;
  const size = Math.floor((raw.length * 3) / 4) - pad;
  const headChars = raw.slice(0, 88);
  let bytes: Uint8Array;
  try {
    if (typeof atob === 'function') {
      const bin = atob(headChars);
      bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
    } else {
      bytes = Uint8Array.from(Buffer.from(headChars, 'base64'));
    }
  } catch {
    return null;
  }
  if (bytes.length < 44) return null;
  if (String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]) !== 'RIFF') return null;
  const byteRate = bytes[28] | (bytes[29] << 8) | (bytes[30] << 16) | (bytes[31] << 24);
  if (!byteRate) return null;
  const seconds = (size - 44) / byteRate;
  return Number.isFinite(seconds) && seconds > 0.05 ? seconds : null;
}

export function openAudioTab() {
  window.dispatchEvent(new CustomEvent(OPEN_AI_TAB_EVENT, { detail: 'voice' }));
}

/** Bring the Properties tab forward - what a selection on the timeline wants. */
export function openPropertiesTab() {
  window.dispatchEvent(new CustomEvent(OPEN_AI_TAB_EVENT, { detail: 'properties' }));
}

/** Use the backend's actual split; missing multipart metadata needs detection. */
export function chunkScriptsForTake(
  fullText: string,
  chunkCount: number,
  fromEngine?: string[] | null,
): string[] {
  const n = Math.max(1, Math.round(Number(chunkCount)) || 1);
  if (Array.isArray(fromEngine) && fromEngine.length === n
      && fromEngine.every(part => typeof part === 'string' && part.trim())) return fromEngine;
  return n === 1 ? [String(fullText || '').trim()] : [];
}

/** Legacy whole-script copies on multipart takes cannot be repaired by guessing. */
export function scriptForVoiceRegenerate(meta: VoiceGenerationMeta | undefined): string {
  const script = String(meta?.script || '').trim();
  if (!meta || !script) return script;
  if (meta.scriptScope === 'clip' || meta.scriptWindow) return script;
  const count = Math.max(1, Math.round(Number(meta.chunkCount)) || 1);
  const full = String(meta.fullScript || '').trim();
  return count > 1 && (!full || full === script) ? '' : script;
}

export function voiceGenerationOf(
  clip: TimelineClip | null | undefined,
  assets: MediaAsset[] = [],
): VoiceGenerationMeta | undefined {
  if (!clip) return undefined;
  if (clip.voiceGeneration?.script) return clip.voiceGeneration;
  if (!clip.assetId) return undefined;
  return assets.find((asset) => asset.id === clip.assetId)?.voiceGeneration;
}

function sourceDurationFrames(clip: TimelineClip, assets: MediaAsset[]): number {
  const asset = clip.assetId ? assets.find((a) => a.id === clip.assetId) : undefined;
  if (asset?.durationFrames && asset.durationFrames > 0) return asset.durationFrames;
  const rate = clip.playbackRate && clip.playbackRate > 0 ? clip.playbackRate : 1;
  return Math.max(1, Math.round(clip.trimBefore + clip.durationFrames * rate));
}

/** Only expose words mapped to the source region the clip currently plays. */
export function visibleVoiceScript(
  clip: TimelineClip | null | undefined,
  assets: MediaAsset[] = [],
  fps = 30,
): string | undefined {
  return scriptForClipEditor(clip, assets, fps) || undefined;
}

export function hasSavedVoiceScript(clip: TimelineClip | null | undefined, assets: MediaAsset[] = []): boolean {
  return Boolean(voiceGenerationOf(clip, assets)?.script?.trim());
}

/** Region of the source file a clip actually plays, in seconds. */
export type VoiceSourceWindow = { startSeconds: number; durationSeconds: number };

/**
 * True when the clip plays its whole source file - i.e. nothing was cut off
 * either end. Whole-file takes stay on the shared asset; a cut does not.
 */
export function clipCoversWholeSource(
  clip: TimelineClip | null | undefined,
  assets: MediaAsset[] = [],
): boolean {
  if (!clip) return true;
  const sourceFrames = sourceDurationFrames(clip, assets);
  if (!(sourceFrames > 1)) return true;
  const rate = clip.playbackRate && clip.playbackRate > 0 ? clip.playbackRate : 1;
  const from = Math.max(0, clip.trimBefore || 0);
  const to = from + clip.durationFrames * rate;
  return from <= 0.5 && to >= sourceFrames - 0.5;
}

/**
 * Source window to read for a clip, or null when it plays the whole file (the
 * transcriber then reads it as before, with no ffmpeg seek at all).
 */
export function clipSourceWindow(
  clip: TimelineClip | null | undefined,
  assets: MediaAsset[] = [],
  fps = 30,
): VoiceSourceWindow | null {
  if (!clip) return null;
  const rate = clip.playbackRate && clip.playbackRate > 0 ? clip.playbackRate : 1;
  const perFrame = 1 / Math.max(1, fps);
  if (clipCoversWholeSource(clip, assets)) return null;
  const startSeconds = Math.max(0, (clip.trimBefore || 0) * perFrame);
  const durationSeconds = Math.max(perFrame, clip.durationFrames * rate * perFrame);
  return { startSeconds, durationSeconds };
}

/** Compare source seconds, so speed changes preserving the same audio stay valid. */
export function scriptWindowMatchesClip(
  clip: TimelineClip,
  assets: MediaAsset[],
  window_: VoiceSourceWindow,
  fps = 30,
): boolean {
  const current = clipSourceWindow(clip, assets, fps)
    || { startSeconds: 0, durationSeconds: sourceDurationFrames(clip, assets) / Math.max(1, fps) };
  const tolerance = 0.5 / Math.max(1, fps);
  return Number.isFinite(window_.startSeconds) && Number.isFinite(window_.durationSeconds)
    && window_.startSeconds >= 0 && window_.durationSeconds > 0
    && Math.abs(window_.startSeconds - current.startSeconds) <= tolerance
    && Math.abs(window_.durationSeconds - current.durationSeconds) <= tolerance;
}

/** A trim/split invalidates a previous transcript until this exact region is read. */
export function clipScriptNeedsDetect(
  clip: TimelineClip | null | undefined,
  assets: MediaAsset[] = [],
  fps = 30,
): boolean {
  if (!clip) return false;
  const meta = voiceGenerationOf(clip, assets);
  if (!scriptForVoiceRegenerate(meta)) return true;
  if (meta?.scriptWindow) return !scriptWindowMatchesClip(clip, assets, meta.scriptWindow, fps);
  return !clipCoversWholeSource(clip, assets);
}

/** No proportional word slices: they are not timed speech alignment. */
export function scriptForClipEditor(
  clip: TimelineClip | null | undefined,
  assets: MediaAsset[] = [],
  fps = 30,
): string {
  if (!clip || clipScriptNeedsDetect(clip, assets, fps)) return '';
  return scriptForVoiceRegenerate(voiceGenerationOf(clip, assets));
}

export function buildVoiceGeneration(input: {
  script: string;
  fullScript?: string;
  voiceId: string;
  provider?: 'local' | 'elevenlabs';
  modelId?: string;
  requestId?: string;
  creditCost?: number;
  voiceName?: string;
  scriptSource: VoiceScriptSource;
  chunkIndex?: number;
  chunkCount?: number;
  generationGroupId?: string;
  scriptWindow?: VoiceSourceWindow | null;
  params?: Partial<Pick<VoiceParams, 'temperature' | 'speed' | 'pauseMs' | 'candidates' | 'chunkRetries' | 'cfgStrength' | 'nfeStep' | 'seed' | 'topK' | 'topP' | 'repetitionPenalty'>>;
}): VoiceGenerationMeta {
  return {
    kind: 'voice',
    scriptScope: 'clip',
    script: String(input.script || '').trim(),
    fullScript: (input.fullScript || input.script || '').trim() || undefined,
    scriptWindow: input.scriptWindow || undefined,
    chunkIndex: input.chunkIndex,
    chunkCount: input.chunkCount,
    generationGroupId: input.generationGroupId,
    voiceId: input.voiceId,
    provider: input.provider,
    modelId: input.modelId,
    requestId: input.requestId,
    creditCost: input.creditCost,
    voiceName: input.voiceName,
    scriptSource: input.scriptSource,
    temperature: input.params?.temperature,
    speed: input.params?.speed,
    pauseMs: input.params?.pauseMs,
    candidates: input.params?.candidates,
    chunkRetries: input.params?.chunkRetries,
    cfgStrength: input.params?.cfgStrength,
    nfeStep: input.params?.nfeStep,
    topK: input.params?.topK,
    topP: input.params?.topP,
    repetitionPenalty: input.params?.repetitionPenalty,
    seed: input.params?.seed ?? null,
    createdAt: Date.now(),
  };
}

/** Save and read back the recovery mapping before placing a renderer-created take. */
export async function saveVoiceScriptManifest(asset: MediaAsset, clip?: TimelineClip): Promise<void> {
  const generation = asset.voiceGeneration;
  if (!asset.path || !generation?.script?.trim()
      || (clip && clip.voiceGeneration?.script !== generation.script)) {
    throw new Error('The take is missing its Audio Script mapping.');
  }
  const manifest = { version: 1, audioPath: asset.path, assetId: asset.id,
    clipId: clip?.id ?? null, script: generation.script, scriptSource: generation.scriptSource,
    scriptScope: generation.scriptScope, scriptWindow: generation.scriptWindow,
    voiceId: generation.voiceId, generationGroupId: generation.generationGroupId,
    provider: generation.provider, modelId: generation.modelId,
    requestId: generation.requestId, creditCost: generation.creditCost,
    chunkIndex: generation.chunkIndex ?? 0, chunkCount: generation.chunkCount ?? 1 };
  const bytes = new TextEncoder().encode(JSON.stringify(manifest, null, 2) + '\n');
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  const result = await window.cuetwin?.writeFile(`${asset.path}.script.json`, btoa(binary));
  if (!result?.ok) throw new Error(result?.error || 'Could not save the Audio Script recovery copy.');
  const url = new URL(asset.url);
  url.pathname += '.script.json';
  const response = await fetch(url.href);
  if (!response.ok) throw new Error('Could not read the Audio Script recovery copy.');
  const saved = await response.json();
  if (saved.script !== manifest.script || saved.assetId !== manifest.assetId || saved.clipId !== manifest.clipId
      || saved.scriptSource !== manifest.scriptSource || saved.scriptScope !== manifest.scriptScope
      || JSON.stringify(saved.scriptWindow) !== JSON.stringify(manifest.scriptWindow)) {
    throw new Error('Could not verify the Audio Script recovery copy.');
  }
}

export async function detectVoiceScript(
  filePath: string,
  window_?: VoiceSourceWindow | null,
  jobId?: string,
): Promise<{ ok: true; text: string } | { ok: false; error: string }> {
  const path = String(filePath || '').trim();
  if (!path) return { ok: false, error: 'This take has no file to read.' };
  const bridge = window.cuetwin;
  if (!bridge?.transcribeMedia) {
    return { ok: false, error: 'Detecting a script needs the CueTwin desktop app.' };
  }
  // A cut take must be read as what it plays, not as the whole file it came
  // from. The window goes in the job id too, so two cuts of one recording do
  // not collide in the caller's progress map.
  const start = Math.max(0, Number(window_?.startSeconds) || 0);
  const duration = Number(window_?.durationSeconds) > 0 ? Number(window_?.durationSeconds) : 0;
  const ranged = start > 0 || duration > 0;
  const result = await bridge.transcribeMedia(path, {
    jobId: jobId || (ranged ? `${path}#${start.toFixed(3)},${duration.toFixed(3)}` : path),
    ...(start > 0 ? { startSeconds: start } : {}),
    ...(duration > 0 ? { durationSeconds: duration } : {}),
  });
  if (!result?.ok) return { ok: false, error: result?.error || 'Could not read this take.' };
  const text = String(result.text || '').replace(/\s+/g, ' ').trim();
  if (!text) {
    return {
      ok: false,
      error: ranged
        ? 'No speech was detected in this cut.'
        : 'No speech was detected in this take.',
    };
  }
  return { ok: true, text };
}
