import { useProjectStore } from '../store/projectStore';

/**
 * Pause Remotion's shared WebAudio path for a short window.
 *
 * Use this for layout remounts (panel resize) and real playhead seeks - not
 * for timeline zoom. Zoom must not pause/seek; that starts a second VO buffer
 * while the first is still live (echo / pop).
 */
let holdTimer: number | null = null;
let holdDepth = 0;

/** True while PreviewPanel owns pause -> seek -> resume; play() must not race it. */
let seekGate = false;

let previewAudioMuted = false;
const previewMuteListeners = new Set<() => void>();
const htmlMuteRestore = new WeakMap<HTMLMediaElement, boolean>();

export function isPreviewAudioMuted() {
  return previewAudioMuted;
}

export function subscribePreviewAudioMute(listener: () => void): () => void {
  previewMuteListeners.add(listener);
  return () => {
    previewMuteListeners.delete(listener);
  };
}

function forEachProjectMedia(fn: (el: HTMLMediaElement) => void) {
  if (typeof document === 'undefined') return;
  document.querySelectorAll<HTMLMediaElement>('audio, video').forEach((el) => {
    if (el.srcObject) return;
    fn(el);
  });
}

function muteProjectHtml() {
  forEachProjectMedia((el) => {
    if (!htmlMuteRestore.has(el)) htmlMuteRestore.set(el, el.muted);
    el.muted = true;
  });
}

function restoreProjectHtml() {
  forEachProjectMedia((el) => {
    if (!htmlMuteRestore.has(el)) return;
    el.muted = htmlMuteRestore.get(el)!;
    htmlMuteRestore.delete(el);
  });
}

function emitPreviewMute() {
  for (const listener of [...previewMuteListeners]) {
    try {
      listener();
    } catch {
      /* ignore */
    }
  }
}

/**
 * Keep timeline, preview, and take players silent. Used while the voice
 * recorder is open so a stray Play never leaks into the mic.
 */
export function setPreviewAudioMuted(muted: boolean) {
  if (previewAudioMuted === muted) return;
  previewAudioMuted = muted;
  emitPreviewMute();
  if (muted) {
    haltPlaybackAudio();
    duckMasterGain();
    muteProjectHtml();
    return;
  }
  restoreProjectHtml();
  restorePlaybackGain();
}

let masterGain: GainNode | null = null;
let masterContext: AudioContext | null = null;
const liveBufferSources = new Set<AudioBufferSourceNode>();
const patchedContexts = new WeakSet<AudioContext>();

export function isSeekGateOpen() {
  return seekGate;
}

export function setSeekGateOpen(open: boolean) {
  seekGate = open;
}

export function beginPlaybackHold() {
  holdDepth += 1;
  if (holdTimer !== null) {
    window.clearTimeout(holdTimer);
    holdTimer = null;
  }
  useProjectStore.getState().setScrubbing(true);
}

export function endPlaybackHold(settleMs = 80) {
  holdDepth = Math.max(0, holdDepth - 1);
  if (holdDepth > 0) return;
  if (holdTimer !== null) window.clearTimeout(holdTimer);
  holdTimer = window.setTimeout(() => {
    holdTimer = null;
    if (holdDepth === 0) useProjectStore.getState().setScrubbing(false);
  }, settleMs);
}

/** One-shot UI hold (layout remounts), then auto-release after idle. Not for zoom. */
export function pulsePlaybackHold(idleMs = 140) {
  beginPlaybackHold();
  holdDepth = Math.max(1, holdDepth);
  if (holdTimer !== null) window.clearTimeout(holdTimer);
  holdTimer = window.setTimeout(() => {
    holdTimer = null;
    holdDepth = 0;
    useProjectStore.getState().setScrubbing(false);
  }, idleMs);
}

/**
 * Remotion's @remotion/media player schedules AudioBufferSourceNodes on this
 * context. Pause/seek must stop them - HTMLMediaElement.pause() does not.
 */
export function registerPlaybackAudioGraph(context: AudioContext, gain: GainNode | null) {
  masterContext = context;
  masterGain = gain;
  if (previewAudioMuted) duckMasterGain();
  if (!patchedContexts.has(context)) {
    patchedContexts.add(context);
    const original = context.createBufferSource.bind(context);
    context.createBufferSource = () => {
      const node = original();
      liveBufferSources.add(node);
      node.addEventListener('ended', () => liveBufferSources.delete(node));
      return node;
    };
  }
  return () => {
    if (masterContext === context) {
      masterContext = null;
      masterGain = null;
    }
  };
}

function duckMasterGain() {
  if (!masterGain || !masterContext) return;
  const t = masterContext.currentTime;
  try {
    masterGain.gain.cancelScheduledValues(t);
    masterGain.gain.setValueAtTime(Math.max(0, masterGain.gain.value), t);
    masterGain.gain.linearRampToValueAtTime(0, t + 0.01);
  } catch {
    /* closed context */
  }
}

export function restorePlaybackGain() {
  if (previewAudioMuted) {
    duckMasterGain();
    muteProjectHtml();
    return;
  }
  if (!masterGain || !masterContext) return;
  const t = masterContext.currentTime;
  try {
    masterGain.gain.cancelScheduledValues(t);
    masterGain.gain.setValueAtTime(Math.max(0, masterGain.gain.value), t);
    masterGain.gain.linearRampToValueAtTime(1, t + 0.02);
  } catch {
    /* closed context */
  }
}

/**
 * While playing, the master must sit at full level. A buffering hold suspends
 * and resumes the context within a few ms; Remotion's 0->1 resume ramp,
 * scheduled during that race, can freeze after one render quantum and leave
 * every take at 9-27% until the next stop. Re-ramp from a running context.
 */
export function keepPlaybackGain() {
  if (previewAudioMuted || !masterGain || !masterContext || masterContext.state !== 'running') return;
  if (masterGain.gain.value >= 0.999) return;
  restorePlaybackGain();
}

export function stopScheduledPlaybackBuffers() {
  duckMasterGain();
  for (const node of [...liveBufferSources]) {
    try {
      node.stop(masterContext ? masterContext.currentTime + 0.012 : undefined);
    } catch {
      /* already stopped */
    }
    node.addEventListener('ended', () => { try { node.disconnect(); } catch { /* stopped */ } }, { once: true });
    liveBufferSources.delete(node);
  }
}

/**
 * Stop Remotion's shared audio tags, scheduled WebAudio buffers, and any
 * composition media still emitting. Player.resume() fades the master gain back.
 */
export function silenceContextMedia(opts?: { stopBuffers?: boolean }) {
  duckMasterGain();
  if (opts?.stopBuffers !== false) stopScheduledPlaybackBuffers();
  document.querySelectorAll<HTMLMediaElement>('audio, video').forEach((el) => {
    // Live capture preview is muted and must keep its srcObject.
    if (el.srcObject) return;
    try {
      el.pause();
    } catch {
      /* ignore */
    }
  });
}

const haltListeners = new Set<() => void>();

export function subscribePlaybackHalt(listener: () => void) {
  haltListeners.add(listener);
  return () => {
    haltListeners.delete(listener);
  };
}

function emitPlaybackHalt() {
  haltListeners.forEach((fn) => {
    try {
      fn();
    } catch {
      /* listener failed */
    }
  });
}

/** Pause leftover takes so the next play() cannot start a second copy (echo). */
export function haltPlaybackAudio() {
  silenceContextMedia({ stopBuffers: true });
  emitPlaybackHalt();
  document.querySelectorAll<HTMLMediaElement>('.voice-preview audio').forEach((el) => {
    try { el.pause(); } catch { /* ignore */ }
  });
}
