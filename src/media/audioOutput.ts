import { useSyncExternalStore } from 'react';
import { toast } from '../ui/toast';

const KEY = 'cuetwin_audio_output';
let output = localStorage.getItem(KEY) || 'default';
const listeners = new Set<() => void>();
const contexts = new Set<AudioContext>();
type RoutedContext = AudioContext & { setSinkId(id: string): Promise<void> };

export function useAudioOutput() {
  return useSyncExternalStore((listener) => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  }, () => output);
}

async function routeContext(context: AudioContext) {
  if (context.state === 'closed') return;
  await (context as RoutedContext).setSinkId(output === 'default' ? '' : output);
}

let lastOutputErrorAt = 0;
function reportOutputError() {
  // Stale Bluetooth / removed device ids trip setSinkId while Default still works.
  // Fall back quietly; do not pause the editor or spam toasts.
  if (output !== 'default') {
    output = 'default';
    try { localStorage.setItem(KEY, output); } catch { /* */ }
    listeners.forEach((listener) => listener());
    contexts.forEach((context) => { void routeContext(context).catch(() => undefined); });
  }
  const now = Date.now();
  if (now - lastOutputErrorAt < 8000) return;
  lastOutputErrorAt = now;
  toast('That speaker was unavailable - switched back to the system default.', 'info');
}

export function registerAudioContext(context: AudioContext) {
  contexts.add(context);
  void routeContext(context).catch(reportOutputError);
  return () => { contexts.delete(context); };
}

function routeMedia(element: HTMLMediaElement) {
  // Web Audio owns these elements' output; routing the element itself is rejected.
  if (element.dataset.audioOutput === 'context') return;
  void element.setSinkId(output === 'default' ? '' : output).catch(() => {
    // A pooled player can acquire its Web Audio ref while routing is pending.
    if (element.isConnected && element.dataset.audioOutput !== 'context') reportOutputError();
  });
}

export function applyAudioOutput(element: HTMLMediaElement) {
  routeMedia(element);
}

export function setAudioOutput(id: string) {
  output = id || 'default';
  localStorage.setItem(KEY, output);
  contexts.forEach((context) => { void routeContext(context).catch(reportOutputError); });
  document.querySelectorAll<HTMLMediaElement>('audio, video').forEach(routeMedia);
  listeners.forEach((listener) => listener());
}

/** Includes timeline, media-bin, generated-take and saved-reference players. */
export function installAudioOutputRouting() {
  document.querySelectorAll<HTMLMediaElement>('audio, video').forEach(routeMedia);
  const observer = new MutationObserver((records) => {
    for (const record of records) for (const node of record.addedNodes) {
      if (!(node instanceof Element)) continue;
      if (node instanceof HTMLMediaElement) routeMedia(node);
      node.querySelectorAll<HTMLMediaElement>('audio, video').forEach(routeMedia);
    }
  });
  observer.observe(document.body, { childList: true, subtree: true });
  return () => observer.disconnect();
}

/**
 * Is this context's device actually playing out?
 *
 * `state === 'running'` is not enough: a sleeping headset or a virtual
 * speaker nobody is draining reports running while its output clock stands
 * still - and Remotion's player waits for that clock before it will advance
 * a single frame.
 *
 * Moving at all is not enough either. A stalled USB mixer (the fifine SC3,
 * 2026-10-03) crawled at under 1% of real time: 0.01 s of audio clock per
 * 1.5 s. Counting that as alive unmuted the rescued preview straight back
 * into a frozen playhead, so the clock must keep up with the wall clock.
 */
export const MIN_ALIVE_CLOCK_RATE = 0.5;

export function audioOutputAdvancing(context: AudioContext, sampleMs = 300): Promise<boolean> {
  return new Promise((resolve) => {
    if (context.state === 'closed') return resolve(false);
    const first = context.getOutputTimestamp?.();
    const firstTime = context.currentTime;
    const firstWall = performance.now();
    window.setTimeout(() => {
      const next = context.getOutputTimestamp?.();
      const wallSec = (performance.now() - firstWall) / 1000;
      const clockMoved = wallSec > 0 && context.currentTime - firstTime >= wallSec * MIN_ALIVE_CLOCK_RATE;
      const outputMoved = first?.performanceTime != null && next?.performanceTime != null
        ? next.performanceTime > first.performanceTime
        : clockMoved;
      resolve(clockMoved && outputMoved);
    }, sampleMs);
  });
}

/** Every context this app routes, so a rescue can reach the preview's. */
export function routedAudioContexts(includeClosed = false): AudioContext[] {
  return [...contexts].filter((context) => includeClosed || context.state !== 'closed');
}

/**
 * Put every context back on the system default and wake it. A device that
 * went to sleep or vanished leaves the stream parked; reopening it on the
 * default is often all it takes to get the clock moving again.
 */
export async function rescueAudioOutput() {
  if (output !== 'default') {
    output = 'default';
    try { localStorage.setItem(KEY, output); } catch { /* storage unavailable */ }
    listeners.forEach((listener) => listener());
  }
  await Promise.all([...contexts].map(async (context) => {
    try { await routeContext(context); } catch { /* keep going */ }
    try { if (context.state !== 'closed') await context.resume(); } catch { /* keep going */ }
  }));
}

export async function testAudioOutput() {
  const context = new AudioContext();
  try {
    await routeContext(context);
    await context.resume();
    const start = context.currentTime;
    const tone = context.createOscillator();
    const gain = context.createGain();
    tone.frequency.value = 440;
    gain.gain.setValueAtTime(0, start);
    gain.gain.linearRampToValueAtTime(0.035, start + 0.02);
    gain.gain.linearRampToValueAtTime(0, start + 0.25);
    tone.connect(gain).connect(context.destination);
    tone.start();
    tone.stop(start + 0.3);
    await new Promise((resolve) => window.setTimeout(resolve, 700));
    if (context.currentTime - start < 0.15) throw new Error('This speaker is not advancing audio. Reconnect it or choose another output.');
  } finally {
    await context.close();
  }
}
