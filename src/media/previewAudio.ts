/** Generated takes and the transport must never speak together. */

export type AuditionLane = 'timeline' | 'queue' | 'media' | 'voice';

/** Detached `new Audio()` queue previews are not in the document — track them here. */
let activeQueuePreview: HTMLMediaElement | null = null;

const queueStopListeners = new Set<() => void>();

export function setActiveQueuePreview(el: HTMLMediaElement | null) {
  activeQueuePreview = el;
}

export function getActiveQueuePreview(): HTMLMediaElement | null {
  return activeQueuePreview;
}

/** AIAssistant registers so Play flips back to Stop when another lane steals audio. */
export function subscribeQueuePreviewStop(listener: () => void): () => void {
  queueStopListeners.add(listener);
  return () => {
    queueStopListeners.delete(listener);
  };
}

function emitQueuePreviewStop() {
  for (const listener of [...queueStopListeners]) listener();
}

export function stopVoicePreviews(except?: HTMLMediaElement) {
  const queue = activeQueuePreview;
  if (queue && queue !== except) {
    try {
      queue.pause();
    } catch {
      /* ignore */
    }
    emitQueuePreviewStop();
    // Owner (AIAssistant) clears via subscribe; if nothing is mounted, drop the ref.
    if (activeQueuePreview === queue) activeQueuePreview = null;
  }
  document
    .querySelectorAll<HTMLMediaElement>('.voice-preview audio, audio.ai-queue-preview')
    .forEach((element) => {
      if (element !== except) element.pause();
    });
}

/**
 * Only one audition lane may produce sound.
 * Callers that start queue/voice must also `setPlaying(false)` so Remotion/media stop.
 * timeline/media callers use this (or `stopVoicePreviews`) before play.
 */
export function stopAllAuditionExcept(keep: AuditionLane, except?: HTMLMediaElement) {
  if (keep === 'voice') {
    stopVoicePreviews(except);
    return;
  }
  if (keep === 'queue') {
    document.querySelectorAll<HTMLMediaElement>('.voice-preview audio').forEach((el) => {
      el.pause();
    });
    return;
  }
  // timeline | media — stop every voice/queue audition
  stopVoicePreviews();
}