/**
 * Client for the local voice-clone engine (F5-TTS, formerly the standalone
 * VoiceStudio app - its trained voice and inference server now run from
 * D:\Applications\VoiceStudio, managed by electron/voiceClone.cjs).
 *
 * Generation is job-based on the server side, so this is a plain HTTP client
 * that starts a job and polls it - no WebSocket, no IPC round-trip for the
 * actual synthesis, same as every other localhost model call in this app.
 */

import { voiceFetch } from './voiceFetch';
const BASE = 'http://127.0.0.1:7717';

export interface VoiceParams {
  text: string;
  /** Saved voice preset id from the local voice library. */
  voice: string;
  /** "Take variety" - sampling temperature. Lower = more repeatable takes. */
  temperature: number;
  /** Playback pace of the generated speech. */
  speed: number;
  /** Silence inserted between stitched sentence chunks, in ms. */
  pauseMs: number;
  /** Set a number to reproduce the exact same take; leave unset to vary. */
  seed: number | null;
  /**
   * Takes to synthesize before keeping the best. The engine transcribes each
   * finished take and keeps the one whose read-back diverges least from the
   * script - the same take-and-retake a narrator does by hand. 1 = fastest,
   * 3 = good balance, 5 = most thorough.
   */
  candidates: number;
  /**
   * Per-sentence re-rolls when a chunk's read-back diverges from its text.
   * This multiplies with `candidates` rather than adding to it: one take is
   * chunks x (1 + up to this many) render+transcribe passes, and a take is
   * run per candidate. Leaving it unsent used to mean the server default (3,
   * escalating to 6 on rare-word chunks) always applied with no way to lower
   * it from here - the main reason a three-sentence script could take
   * minutes. 0 turns read-back verification off entirely.
   */
  chunkRetries: number;
  language?: string;
  /** "Expressiveness" - how tightly delivery follows the reference clip. */
  cfgStrength: number;
  /** "Pace / fidelity" - lower = quicker, higher = closer to the reference. */
  nfeStep: number;
  /** Engine sampling. The Audio tab shows this as Read style, not Top K / Top P. */
  topK: number;
  /** Nucleus sampling - trims the unlikely tail. Lower is steadier. */
  topP: number;
  /** Pushes off repeating itself. Too high eats deliberate repeats. */
  repetitionPenalty: number;
  /** Keep the trained speaker identity while following an expressive mic reference. */
  expressive?: boolean;
}

export type VoiceQuality = 'fast' | 'balanced' | 'accurate';

/**
 * The two cost knobs only mean something together: `candidates` multiplies
 * whole takes and `chunkRetries` multiplies renders *inside* each take, so a
 * setting that names one and hides the other misreports the wait by the
 * factor of the other. Worst case is candidates x chunks x (1 + retries)
 * synthesis passes, each followed by a transcription and a scoring pass.
 *
 * The server clamps both down to its GPU profile (server.py `gpu_profile`),
 * which is 3/3 on an 8GB+ card. The old "5 - most accurate" choice was
 * therefore never real: it asked for five takes and silently got three.
 */
export const VOICE_QUALITY: Record<
  VoiceQuality,
  { candidates: number; chunkRetries: number; label: string }
> = {
  fast: { candidates: 1, chunkRetries: 1, label: 'Fast - one take' },
  balanced: { candidates: 2, chunkRetries: 2, label: 'Balanced' },
  accurate: { candidates: 3, chunkRetries: 3, label: 'Accurate - most re-rolls' },
};

/**
 * The same tiers for the Qwen3 clone, where a render costs ~25 s instead of
 * ~5 s. Whole-take candidates multiply that by the number of takes while the
 * per-chunk re-roll already keeps the best version of each sentence, so here
 * the budget goes into re-rolls only and the take count stays at one.
 */
export const VOICE_QUALITY_QWEN: Record<
  VoiceQuality,
  { candidates: number; chunkRetries: number; label: string }
> = {
  fast: { candidates: 1, chunkRetries: 0, label: 'Fast - one take' },
  balanced: { candidates: 1, chunkRetries: 1, label: 'Balanced - one re-roll' },
  accurate: { candidates: 1, chunkRetries: 3, label: 'Accurate - most re-rolls' },
};

/** Tier table for a voice, by engine. */
export function qualityTable(engine?: string) {
  return engine === 'qwen3' ? VOICE_QUALITY_QWEN : VOICE_QUALITY;
}

/** The mode whose knobs these params match, for driving the picker. */
export function voiceQualityOf(
  p: Pick<VoiceParams, 'candidates' | 'chunkRetries'>,
  engine?: string,
): VoiceQuality {
  const table = qualityTable(engine);
  const hit = (Object.keys(table) as VoiceQuality[]).find(
    (k) => table[k].candidates === p.candidates && table[k].chunkRetries === p.chunkRetries,
  );
  const other = qualityTable(engine === 'qwen3' ? undefined : 'qwen3');
  const fromOther = (Object.keys(other) as VoiceQuality[]).find(
    (k) => other[k].candidates === p.candidates && other[k].chunkRetries === p.chunkRetries,
  );
  return hit ?? fromOther ?? 'accurate';
}

export const VOICE_DEFAULTS: Omit<VoiceParams, 'text'> = {
  voice: 'sameek',
 // 0.78 wandered on brand names (Gaussian ' Gaussan) and pulled product
  // phrases into a different accent. 0.55 is the legacy pass-through so the
  // voice profile's own sampling is used. Pace still comes from the reference.
  temperature: 0.68,
  // Keep 1.0 - under 1.0 the engine stretches tokens and consonants smear
  // audibly (see server.py GenerateRequest.speed). Pace is set by the
  // reference clip instead.
  speed: 1.0,
  pauseMs: 420,
  seed: null,
  // Default speech is Accurate: most per-sentence re-rolls. Fast/Balanced stay
  // available on the Voice tab. Qwen keeps one whole take and spends the
  // budget on chunk retries (see VOICE_QUALITY_QWEN.accurate).
  candidates: VOICE_QUALITY_QWEN.accurate.candidates,
  chunkRetries: VOICE_QUALITY_QWEN.accurate.chunkRetries,
  language: 'English',
  cfgStrength: 2.0,
  nfeStep: 32,
  topK: 40,
  topP: 0.9,
  repetitionPenalty: 1.05,
  expressive: false,
};

export interface VoiceJobStatus {
  status: 'queued' | 'running' | 'done' | 'error' | 'cancelled';
  chunks_done: number;
  chunks_total: number;
  /** synthesizing | verifying - first GPU pass vs read-back checks. */
  phase?: string;
  chunks_rendered?: number;
  active_chunk?: number;
  /** Which take is being synthesized, when generating several. */
  candidate?: number;
  candidates_total?: number;
  /** Only the finished, checked WAV may be added to the timeline. */
  require_final_verification?: boolean;
  /** Read-back divergence of the winning take, when several were scored. */
  word_errors?: number | null;
  eta: number | null;
  file: string | null;
  /** Absolute path when require_match flagged the take but audio was still written. */
  review_file?: string | null;
  error: string | null;
  seconds?: number;
  gen_time?: number;
  /** True when waitForJob accepted a needs-review candidate instead of failing. */
  acceptedWithReview?: boolean;
  /** Requested silence between stitched sentences (ms). */
  pause_ms?: number;
  /** Per-seam pause targets used when joining the take (ms). */
  gaps_ms?: number[];
  /** Exact words for each sentence WAV, when the engine reports its split. */
  chunk_scripts?: string[];
}

/** Generating covers synthesis and read-back; only verified segments are ready. */
export function displayedVoiceProgress(s: {
  status?: string;
  phase?: string;
  chunks_done?: number;
  chunks_total?: number;
  chunks_rendered?: number;
  active_chunk?: number;
}): { done: number; total: number; label: string } {
  const total = Math.max(0, Number(s.chunks_total) || 0);
  const verified = Math.max(0, Number(s.chunks_done) || 0);
  if (s.status === 'done') return { done: total, total, label: 'Speech ready.' };
  if (s.status === 'queued' || !total) {
    return {
      done: verified,
      total,
      label: s.status === 'queued' ? 'Waiting for the voice engine...' : 'Generating...',
    };
  }
  const active = Number.isFinite(s.active_chunk) ? Number(s.active_chunk) : verified;
  const segment = Math.min(total, Math.max(1, active + 1));
  return { done: Math.min(total, verified), total, label: `Generating segment ${segment}/${total}...` };
}

/** Stream only when the engine says its chunk files are the deliverable take. */
export function shouldStreamVoiceChunks(
  status: Pick<VoiceJobStatus, 'candidates_total' | 'require_final_verification' | 'status'>,
): boolean {
  return !status.require_final_verification && status.status !== 'error'
    && status.status !== 'cancelled' && (status.candidates_total ?? 1) <= 1;
}

/** Timeline start of the next sentence after the previous clip-s end. */
export function nextVoiceChunkStartFrame(
  prevEndFrame: number,
  pauseMs: number,
  fps: number,
  gapMs?: number,
): number {
  const ms = Number.isFinite(gapMs) ? Number(gapMs) : pauseMs;
  const gapFrames = Math.max(0, Math.round((Math.max(0, ms) / 1000) * fps));
  return prevEndFrame + gapFrames;
}

async function asJson<T>(res: Response, what: string): Promise<T> {
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    let message = body.slice(0, 300) || res.statusText || what;
    try {
      message = JSON.parse(body).detail || message;
    } catch {
      // Plain-text backend errors are already user-facing.
    }
    throw new Error(message);
  }
  return res.json() as Promise<T>;
}

export async function startGeneration(params: VoiceParams): Promise<{
  job: string; chunks: number; chunk_scripts?: string[]; require_final_verification?: boolean;
}> {
  const res = await voiceFetch('/generate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      text: params.text,
      engine: 'pro',
      voice: params.voice,
      temperature: params.temperature,
      speed: params.speed,
      seed: params.seed,
      pause_ms: params.pauseMs,
      candidates: params.candidates,
      chunk_retries: params.chunkRetries,
      language: params.language || 'English',
      cfg_strength: params.cfgStrength,
      nfe_step: params.nfeStep,
      top_k: params.topK,
      top_p: params.topP,
      repetition_penalty: params.repetitionPenalty,
      expressive: params.expressive === true,
      // Fast quality (chunkRetries 0) skips ASR re-rolls. Accurate keeps them.
      fast: params.chunkRetries <= 0,
    }),
  });
  return asJson(res, 'Starting generation');
}

export async function getJob(jobId: string): Promise<VoiceJobStatus> {
  const res = await voiceFetch(`/job/${encodeURIComponent(jobId)}`);
  return asJson(res, 'Checking job status');
}

/** In-flight VoiceStudio jobs - each chat task cancels only its own. */
const activeJobIds = new Set<string>();

export function getActiveVoiceJobId(): string | null {
  return activeJobIds.values().next().value ?? null;
}

/** Cancel every in-flight VoiceStudio job. Used by Stop all. */
export function cancelActiveGeneration(): string | null {
  const ids = [...activeJobIds];
  activeJobIds.clear();
  for (const id of ids) void cancelJob(id);
  return ids[0] || null;
}

export function cancelVoiceJob(jobId: string) {
  activeJobIds.delete(jobId);
  void cancelJob(jobId);
}

/**
 * Polls until the job finishes, reporting each status update. Rejects on a
 * server-reported error or a cancelled job so callers can branch with a
 * single try/catch instead of checking `status` at every call site.
 */
export async function waitForJob(
  jobId: string,
  onUpdate?: (status: VoiceJobStatus) => void | Promise<void>,
  signal?: AbortSignal,
): Promise<VoiceJobStatus> {
  activeJobIds.add(jobId);

  const aborted = () => Boolean(signal?.aborted);

  if (aborted()) {
    activeJobIds.delete(jobId);
    await cancelJob(jobId);
    throw new DOMException('Generation was cancelled.', 'AbortError');
  }

  const onAbort = () => {
    void cancelJob(jobId);
  };
  signal?.addEventListener('abort', onAbort, { once: true });

  try {
    for (;;) {
      if (aborted()) {
        await cancelJob(jobId);
        throw new DOMException('Generation was cancelled.', 'AbortError');
      }
      const status = await getJob(jobId);
      if (aborted()) {
        await cancelJob(jobId);
        throw new DOMException('Generation was cancelled.', 'AbortError');
      }
      await onUpdate?.(status);
      if (status.status === 'done') return status;
      if (status.status === 'error') {
        throw new Error(status.error || 'Generation failed.');
      }
      if (status.status === 'cancelled') {
        throw new DOMException('Generation was cancelled.', 'AbortError');
      }
      await new Promise<void>((resolve, reject) => {
        const timer = window.setTimeout(() => { signal?.removeEventListener('abort', onSig); resolve(); }, 400);
        if (!signal) return;
        const onSig = () => {
          window.clearTimeout(timer);
          reject(new DOMException('Generation was cancelled.', 'AbortError'));
        };
        signal.addEventListener('abort', onSig, { once: true });
      });
    }
  } finally {
    signal?.removeEventListener('abort', onAbort);
    activeJobIds.delete(jobId);
  }
}

export async function cancelJob(jobId: string): Promise<void> {
  await voiceFetch(`/job/${encodeURIComponent(jobId)}/cancel`, { method: 'POST' }).catch(() => undefined);
}

export function audioUrl(file: string): string {
  return `${BASE}/audio/${encodeURIComponent(file)}`;
}

export function chunkAudioUrl(jobId: string, idx: number): string {
  return `${BASE}/job/${encodeURIComponent(jobId)}/chunk/${idx}`;
}

function arrayBufferToBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  const CHUNK = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

export async function fetchAudioAsBase64(file: string): Promise<string> {
  const res = await voiceFetch(`/audio/${encodeURIComponent(file)}`);
  if (!res.ok) throw new Error(`Could not fetch generated audio (${res.status}).`);
  return arrayBufferToBase64(await res.arrayBuffer());
}

/** WAV for one finished sentence. The engine writes the file before bumping chunks_done. */
export async function fetchChunkAsBase64(jobId: string, idx: number): Promise<string> {
  const url = `/job/${encodeURIComponent(jobId)}/chunk/${idx}`;
  let lastStatus = 0;
  for (let attempt = 0; attempt < 8; attempt++) {
    const res = await voiceFetch(url);
    lastStatus = res.status;
    if (res.ok) return arrayBufferToBase64(await res.arrayBuffer());
    await new Promise((resolve) => setTimeout(resolve, 180));
  }
  throw new Error(`Could not fetch generated voice chunk ${idx + 1} (${lastStatus}).`);
}
