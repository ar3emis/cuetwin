import { useProjectStore } from '../store/projectStore';
import { setPreviewAudioMuted } from './playbackHold';

/** Timeline toolbar, Alt+V, and File  ->  Record Voiceover all open the same recorder. */
export const RECORD_VOICE_EVENT = 'cuetwin:record-voice';

let recorderOpen = false;
let captureToggle: (() => void) | null = null;
const listeners = new Set<() => void>();

function emit() {
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch {
      /* a dead subscriber must not break the others */
    }
  }
}

export function openVoiceRecorder() {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent(RECORD_VOICE_EVENT));
}

export function isVoiceRecorderOpen() {
  return recorderOpen;
}

export function subscribeVoiceRecorder(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function setVoiceRecorderOpen(next: boolean) {
  if (recorderOpen === next) return;
  recorderOpen = next;
  // A static import: the renderer bundle has no `require`, so the old lazy
  // require threw, the catch hid it, and project audio played into the mic.
  setPreviewAudioMuted(next);
  if (next) stopTimelineForRecording();
  emit();
}

/** Stop the timeline clock so a take never records over running playback. */
export function stopTimelineForRecording() {
  const state = useProjectStore.getState();
  if (state.isPlaying) state.setPlaying(false);
}

/** Space starts/stops the take while the recorder is open. */
export function registerVoiceRecorderCapture(toggle: () => void): () => void {
  captureToggle = toggle;
  return () => {
    if (captureToggle === toggle) captureToggle = null;
  };
}

export function toggleVoiceRecorderCapture() {
  captureToggle?.();
}
