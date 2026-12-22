import { voiceFetch } from './voiceFetch';
const BASE = 'http://127.0.0.1:7717';

export const SELECTED_VOICE_KEY = 'cuetwin_selected_voice';
export const OPENED_PROJECT_KEY = 'cuetwin_opened_path';

/** Path of the open project file, so generated audio lands in its folder. */
export function openProjectPath(): string {
  try {
    return localStorage.getItem(OPENED_PROJECT_KEY) || '';
  } catch {
    return '';
  }
}
export const VOICE_LIBRARY_CHANGED = 'cuetwin:voice-library-changed';

export interface VoiceTrainingState {
  status: 'queued' | 'running' | 'paused' | 'done' | 'error' | 'cancelled';
  stage: string;
  stages: string[];
  detail?: string;
  pct?: number;
  error?: string | null;
}

export interface VoicePreset {
  id: string;
  name: string;
  engine: 'gptsovits' | 'f5' | 'qwen3' | 'chatterbox';
  mode?: 'professional' | 'trained' | 'instant' | 'designed';
  status?: string;
  ready: boolean;
  protected?: boolean;
  preset?: boolean;
  owner?: string | null;
  gender?: string;
  origin?: string;
  accent?: string;
  description?: string;
  design_prompt?: string;
  created?: number;
  updated?: number;
  updates?: number;
  pending_recordings?: number;
  qwen_training?: { clips?: number; minutes?: number; rank?: number };
  error?: string;
  reference_language?: string;
  training?: VoiceTrainingState;
  quality?: { status: 'pending' | 'passed' | 'not_passed'; candidate?: string; summary?: string; report?: string };
}

export interface VoiceLibrary {
  voices: VoicePreset[];
  default: string;
}

export interface DesignRuntimeState {
  status: 'missing' | 'installing' | 'warming' | 'ready' | 'error';
  installed: boolean;
  model_ready: boolean;
  model_gb: number;
  stage?: string;
  detail?: string;
  pct?: number;
  error?: string | null;
  worker_status?: 'cold' | 'warming' | 'ready' | 'paused' | 'error';
}

async function json<T>(res: Response): Promise<T> {
  const body = await res.text();
  if (!res.ok) {
    let message = body || res.statusText;
    try {
      message = JSON.parse(body).detail || message;
    } catch {
      // Keep the backend's plain message.
    }
    throw new Error(message);
  }
  return (body ? JSON.parse(body) : {}) as T;
}

export async function getVoiceLibrary(): Promise<VoiceLibrary> {
  return json(await voiceFetch('/voices'));
}

/**
 * Start the local voice stack if needed, then wait until /voices answers.
 * Callers should show `onProgress` instead of failing on a cold engine.
 */
export async function waitForVoiceReady(
  preferredVoiceId = '',
  onProgress?: (message: string) => void,
  timeoutMs = 240_000,
): Promise<{ ok: true; library: VoiceLibrary; voiceId: string } | { ok: false; error: string }> {
  const preferred = (preferredVoiceId || getSelectedVoiceId() || '').trim();
  onProgress?.('Starting voice engine...');

  const off = window.cuetwin?.onVoiceEngineState?.((s) => {
    if (s?.message) onProgress?.(s.message);
    else if (s?.status === 'starting') onProgress?.('Loading voice model...');
  });

  try {
    const started = await window.cuetwin?.ensureVoiceEngine(preferred || undefined);
    if (started && !started.ok) {
      return { ok: false, error: started.error || 'Could not start the voice engine.' };
    }

    const deadline = Date.now() + timeoutMs;
    let attempt = 0;
    let emptyLibraryTries = 0;
    while (Date.now() < deadline) {
      try {
        const library = await getVoiceLibrary();
        const voiceId = chooseVoice(library, preferred || library.default || '');
        const preset = library.voices.find((v) => v.id === voiceId);
        if (preset?.ready) {
          onProgress?.(`${preset.name} is ready.`);
          return { ok: true, library, voiceId };
        }
        if (!(library.voices || []).some((v) => v.ready)) {
          emptyLibraryTries += 1;
          onProgress?.('Waiting for a ready voice...');
          if (emptyLibraryTries >= 4) {
            return {
              ok: false,
              error:
                'No cloned voice is installed in the current voice runtime. Open Voice Studio and pick the folder that contains your voices, or copy them into the CueTwin voice runtime.',
            };
          }
        } else {
          onProgress?.(
            preset
              ? `Waiting for ${preset.name} to finish loading...`
              : 'Waiting for a ready voice...',
          );
        }
      } catch {
        attempt += 1;
        onProgress?.(
          attempt <= 2
            ? 'Voice engine warming up...'
            : 'Still loading the voice model...',
        );
      }
      await new Promise((r) => setTimeout(r, 1500));
    }
    return {
      ok: false,
      error: 'Voice model did not finish loading in time. Check that the voice engine can start.',
    };
  } finally {
    off?.();
  }
}

export async function createInstantVoice(name: string, files: string[]) {
  return json<{ id: string; name: string }>(await voiceFetch('/clone', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, files }),
  }));
}

export async function trainVoice(name: string, files: string[]) {
  return json<{ id: string; name: string }>(await voiceFetch('/train', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, files }),
  }));
}

export async function improveVoice(id: string, files: string[]) {
  return json<{ id: string; name: string }>(await voiceFetch(`/voices/${encodeURIComponent(id)}/improve`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ files }),
  }));
}

export async function designVoice(name: string, description: string, sampleText: string) {
  return json<{ id: string; name: string }>(await voiceFetch('/design', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, description, sample_text: sampleText }),
  }));
}

export async function cancelDesignVoice(id: string): Promise<void> {
  await json(await voiceFetch(`/design/${encodeURIComponent(id)}/cancel`, { method: 'POST' }));
}

export async function cancelTrainingVoice(id: string): Promise<void> {
  await json(await voiceFetch(`/train/${encodeURIComponent(id)}/cancel`, { method: 'POST' }));
}

export async function getDesignRuntime(): Promise<DesignRuntimeState> {
  return json(await voiceFetch('/design/runtime'));
}

export async function warmDesignRuntime(): Promise<DesignRuntimeState> {
  return json(await voiceFetch('/design/warm', { method: 'POST' }));
}

export async function installDesignRuntime(): Promise<DesignRuntimeState> {
  return json(await voiceFetch('/design/install', { method: 'POST' }));
}

export async function deleteVoice(id: string): Promise<void> {
  await json(await voiceFetch(`/voices/${encodeURIComponent(id)}`, { method: 'DELETE' }));
}

export function voiceReferenceUrl(id: string, generated = false): string {
  return `${BASE}/voices/${encodeURIComponent(id)}/reference${generated ? '?generated=true' : ''}`;
}

export function chooseVoice(library: VoiceLibrary, preferred = ''): string {
  const ready = library.voices.filter((voice) => voice.ready);
  const preferredHit = preferred ? ready.find((voice) => voice.id === preferred) : undefined;
  // Honor an explicit pick when it is ready - even legacy - so an old selection
  // does not silently jump; the chat UI itself no longer offers legacy rows.
  if (preferredHit) return preferredHit.id;

  const best = listChatVoices(library.voices);
  return (
    best.find((voice) => voice.id === library.default)?.id ||
    best.find((voice) => voice.id === 'sameek')?.id ||
    best[0]?.id ||
    ready.find((voice) => voice.id === library.default)?.id ||
    ready[0]?.id ||
    ''
  );
}

/**
 * Voices offered in the chat Voice dropdown: ready only, current engines only.
 * Hides not-ready rows, GPT-SoVITS legacy clones, and F5 instant/designed demos.
 */
export function isChatVoiceOption(voice: VoicePreset): boolean {
  if (!voice.ready) return false;
  if (voice.engine === 'gptsovits') return false;
  if (voice.engine === 'qwen3' || voice.engine === 'chatterbox') return true;
  if (voice.mode === 'instant' || voice.mode === 'designed') return false;
  // The user's trained profiles.
  if (voice.mode === 'professional' || voice.mode === 'trained') return true;
  if (voice.id === 'sameek') return true;
  // Skip the large F5 preset catalog - not for chat VO.
  if (voice.preset) return false;
  return false;
}

export async function cloneSavedSamples(id: string): Promise<{ id: string; name: string }> {
  return json(await voiceFetch(`/voices/${encodeURIComponent(id)}/clone-saved`, { method: 'POST' }));
}

export function listChatVoices(voices: VoicePreset[]): VoicePreset[] {
  return voices.filter(isChatVoiceOption);
}

/** Voice id currently pinned in the chat / Audio pickers. */
export function getSelectedVoiceId(): string {
  try {
    return localStorage.getItem(SELECTED_VOICE_KEY) || '';
  } catch {
    return '';
  }
}

export function setSelectedVoiceId(id: string): void {
  try {
    if (id) localStorage.setItem(SELECTED_VOICE_KEY, id);
    else localStorage.removeItem(SELECTED_VOICE_KEY);
  } catch {
    /* ignore quota / private mode */
  }
  announceVoiceLibraryChanged();
}

/** One-line block for the agent so it prefers the chat Voice dropdown. */
export function voicePromptBlock(): string {
  const id = getSelectedVoiceId();
  if (!id) {
    return 'Chat voice: none selected yet - call list_voices and pick a ready voice, or ask the user to choose one in the chat Voice dropdown.';
  }
  return `Chat voice (preferred for propose_script / generate_voice): id="${id}". Pass voice:"${id}" unless the user names a different voice in this turn.`;
}

export function announceVoiceLibraryChanged(): void {
  window.dispatchEvent(new CustomEvent(VOICE_LIBRARY_CHANGED));
}
