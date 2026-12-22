/**
 * Auto-run Detect script whenever speech audio is created, modified, or
 * regenerated - so the Audio tab does not require a manual Detect click.
 *
 * Reuses detectVoiceScript / buildVoiceGeneration. Skips takes that already
 * have a matching saved script (TTS generate/regenerate). Forces a fresh
 * read when the caller says the audio bytes changed (loudness rewrite,
 * regenerate with no usable script, trim/split that invalidates the window).
 */
import { useProjectStore } from '../store/projectStore';
import {
  buildVoiceGeneration,
  clipScriptNeedsDetect,
  clipSourceWindow,
  detectVoiceScript,
  voiceGenerationOf,
} from './voiceGeneration';
import { SELECTED_VOICE_KEY } from './voiceLibrary';

export const AUTO_DETECT_SCRIPT_EVENT = 'cuetwin-auto-detect-script';

export type AutoDetectScriptDetail = {
  clipId: string;
  phase: 'start' | 'done' | 'error' | 'skipped';
  status?: string;
  error?: string;
  text?: string;
};

export type AutoDetectScriptOptions = {
  /** Re-read even when a script is already saved for this region. */
  force?: boolean;
  /** Debounce delay before the Whisper call (trim gestures). */
  delayMs?: number;
  /** Prefer this voice id when attaching the detected script. */
  voiceId?: string;
};

const inflight = new Map<string, Promise<'skipped' | 'ok' | 'error'>>();
const debounceTimers = new Map<string, number>();
const recentDone = new Map<string, { key: string; at: number }>();

function emit(detail: AutoDetectScriptDetail) {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent(AUTO_DETECT_SCRIPT_EVENT, { detail }));
}

function fingerprint(
  clip: {
    assetId?: string;
    src?: string;
    trimBefore?: number;
    durationFrames: number;
    playbackRate?: number;
  },
  fps: number,
  assetPath: string,
) {
  return [
    clip.assetId || '',
    clip.src || '',
    assetPath,
    clip.trimBefore || 0,
    clip.durationFrames,
    clip.playbackRate || 1,
    fps,
  ].join('|');
}

function preferredVoiceId(explicit?: string) {
  if (explicit && explicit.trim()) return explicit.trim();
  try {
    return String(localStorage.getItem(SELECTED_VOICE_KEY) || '').trim();
  } catch {
    return '';
  }
}

/**
 * Run Detect script for one audio clip. Safe to call from record/generate/
 * trim/split paths - concurrent calls for the same clip collapse, and takes
 * that already have a matching script are skipped unless `force` is set.
 */
export async function runAutoDetectScript(
  clipId: string,
  opts: AutoDetectScriptOptions = {},
): Promise<'skipped' | 'ok' | 'error'> {
  const id = String(clipId || '').trim();
  if (!id) return 'skipped';

  const existing = inflight.get(id);
  if (existing) return existing;

  const work = (async (): Promise<'skipped' | 'ok' | 'error'> => {
    const live0 = useProjectStore.getState();
    const clip0 = live0.clips.find((item) => item.id === id && item.kind === 'audio');
    if (!clip0) {
      emit({ clipId: id, phase: 'skipped' });
      return 'skipped';
    }
    const fps = live0.settings?.fps || 30;
    if (!opts.force && !clipScriptNeedsDetect(clip0, live0.assets, fps)) {
      emit({ clipId: id, phase: 'skipped' });
      return 'skipped';
    }
    const asset = live0.assets.find((item) => item.id === clip0.assetId);
    const filePath = asset?.path || clip0.src || '';
    if (!filePath) {
      emit({ clipId: id, phase: 'error', error: 'No audio file on this take.' });
      return 'error';
    }
    const key = fingerprint(clip0, fps, filePath);
    const recent = recentDone.get(id);
    if (recent && recent.key === key && Date.now() - recent.at < 2500 && !opts.force) {
      emit({ clipId: id, phase: 'skipped' });
      return 'skipped';
    }

    const sourceWindow = clipSourceWindow(clip0, live0.assets, fps);
    const meta = voiceGenerationOf(clip0, live0.assets);
    const status = sourceWindow ? 'Reading this cut...' : 'Reading this take...';
    emit({ clipId: id, phase: 'start', status });

    try {
      const result = await detectVoiceScript(filePath, sourceWindow, `audio-script:${id}`);
      if (!result.ok) {
        emit({ clipId: id, phase: 'error', error: result.error });
        return 'error';
      }
      const voiceId = preferredVoiceId(opts.voiceId || meta?.voiceId);
      const generation = buildVoiceGeneration({
        script: result.text,
        fullScript: result.text,
        voiceId,
        voiceName: meta?.voiceName,
        scriptSource: 'transcribed',
        scriptWindow: sourceWindow,
      });
      const live = useProjectStore.getState();
      const clip = live.clips.find((item) => item.id === id);
      if (
        !clip ||
        clip.assetId !== clip0.assetId ||
        clip.src !== clip0.src ||
        clip.trimBefore !== clip0.trimBefore ||
        clip.durationFrames !== clip0.durationFrames ||
        clip.playbackRate !== clip0.playbackRate ||
        live.settings.fps !== live0.settings.fps
      ) {
        emit({
          clipId: id,
          phase: 'error',
          error: 'The clip changed while reading. Detect its script again.',
        });
        return 'error';
      }
      // A typed correction wins over a transcript that started before it.
      if (voiceGenerationOf(clip, live.assets) !== meta
          && !clipScriptNeedsDetect(clip, live.assets, fps)) {
        emit({ clipId: id, phase: 'skipped' });
        return 'skipped';
      }
      // Whole-take reads describe the file; cut words stay on this clip only.
      if (clip.assetId && !sourceWindow) {
        live.updateAsset(clip.assetId, { voiceGeneration: generation });
      }
      live.updateClip(id, { voiceGeneration: generation });
      recentDone.set(id, {
        key: fingerprint(clip, live.settings.fps || 30, filePath),
        at: Date.now(),
      });
      emit({
        clipId: id,
        phase: 'done',
        status: sourceWindow
          ? 'Saved the detected script for this cut.'
          : 'Saved the detected script on this take.',
        text: result.text,
      });
      return 'ok';
    } catch (err) {
      const error = err instanceof Error ? err.message : 'Could not read this take.';
      emit({ clipId: id, phase: 'error', error });
      return 'error';
    }
  })();

  inflight.set(id, work);
  try {
    return await work;
  } finally {
    inflight.delete(id);
  }
}

/** Debounced entry point for trim/split and post-process swaps. */
export function scheduleAutoDetectScript(clipId: string, opts: AutoDetectScriptOptions = {}) {
  const id = String(clipId || '').trim();
  if (!id) return;
  const delay = Math.max(0, opts.delayMs ?? 350);
  // No renderer window (node tests / headless store use): nothing to detect.
  if (typeof window === 'undefined') return;
  const prev = debounceTimers.get(id);
  if (prev !== undefined) window.clearTimeout(prev);
  const timer = window.setTimeout(() => {
    debounceTimers.delete(id);
    void runAutoDetectScript(id, opts);
  }, delay);
  debounceTimers.set(id, timer);
}

/** Schedule detect for every audio clip id that still needs a script. */
export function scheduleAutoDetectScripts(clipIds: string[], opts: AutoDetectScriptOptions = {}) {
  for (const id of clipIds) scheduleAutoDetectScript(id, opts);
}
