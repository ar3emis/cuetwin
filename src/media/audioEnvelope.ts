const EDGE_SEC = 0.008;
const STOP_SEC = 0.006;

/** Seconds on the AudioContext clock, after the source playback rate. */
export function scheduleAudioEnvelope(
  gain: AudioParam,
  when: number,
  duration: number,
  levelAt?: (seconds: number) => number,
  /** Extra sample times (seconds from `when`) where the curve bends - fades, volume keys. */
  breakpoints?: number[],
) {
  const edge = Math.min(EDGE_SEC, duration / 4);
  const times = new Set([0, edge, duration - edge, duration]);
  if (levelAt) {
    const steps = Math.max(8, Math.min(600, Math.ceil(duration * 25)));
    for (let i = 1; i < steps; i++) times.add(duration * i / steps);
    for (const t of (breakpoints || []).slice(0, 4000)) if (t > 0 && t < duration) times.add(t);
  }
  for (const t of [...times].sort((a, b) => a - b)) {
    const fade = Math.max(0, Math.min(1, t / edge, (duration - t) / edge));
    const value = fade * (levelAt ? levelAt(t) : 1);
    if (t === 0) gain.setValueAtTime(0, when);
    else gain.linearRampToValueAtTime(value, when + t);
  }
}

/** A stop fade must finish before the source's scheduled end, including EOF. */
export function fadeOutAudioSource(
  source: AudioBufferSourceNode,
  gain: AudioParam,
  now: number,
  endTime: number,
  startTime = 0,
) {
  // Cancelling its future fade-in must not let a queued clip start during release.
  if (now <= startTime) {
    gain.cancelScheduledValues(now);
    gain.setValueAtTime(0, now);
    source.stop(now);
    return now;
  }
  const stopAt = Math.max(now, Math.min(endTime, now + STOP_SEC));
  if (typeof gain.cancelAndHoldAtTime === 'function') {
    gain.cancelAndHoldAtTime(now);
  } else {
    const value = gain.value;
    gain.cancelScheduledValues(now);
    gain.setValueAtTime(value, now);
  }
  gain.linearRampToValueAtTime(0, stopAt);
  source.stop(stopAt);
  return stopAt;
}
