/**
 * Progress for a voice take that reports almost nothing while it renders: a
 * one-sentence take is a single chunk, so "rendered 0/1" is all there is until
 * it is done. The bar is time-based instead, against how long takes really
 * take on THIS machine - learned from the ones that finished, because the same
 * sentence renders in 15 s on a free GPU and several minutes next to a busy
 * Unreal viewport.
 */

const KEY = 'cuetwin_voice_sec_per_word_v1';
/** First guess before anything has finished here: ~2.5 min for a 25-word take. */
const DEFAULT_SEC_PER_WORD = 6;
const FIXED_OVERHEAD_SEC = 6;

export function spokenWordCount(text: string): number {
  return String(text || '')
    .replace(/\[\s*[Pp]\s+\d+(?:\.\d+)?\s*\]/g, ' ')
    .split(/\s+/)
    .filter(Boolean).length;
}

function secondsPerWord(): number {
  try {
    const v = Number(localStorage.getItem(KEY));
    if (Number.isFinite(v) && v > 0) return v;
  } catch {
    /* no storage */
  }
  return DEFAULT_SEC_PER_WORD;
}

/** Expected wall-clock seconds for a take of this many words, from this machine's history. */
export function expectedVoiceSeconds(words: number): number {
  return FIXED_OVERHEAD_SEC + Math.max(1, words) * secondsPerWord();
}

/** Learn from a take that finished: a moving average, so one odd take cannot swing it. */
export function learnVoiceSpeed(words: number, seconds: number): void {
  if (!(words >= 2) || !(seconds >= 3) || !Number.isFinite(seconds)) return;
  const sample = Math.min(60, Math.max(0.3, (seconds - FIXED_OVERHEAD_SEC) / words));
  let prev = 0;
  try {
    prev = Number(localStorage.getItem(KEY)) || 0;
  } catch {
    /* no storage */
  }
  const next = prev > 0 ? prev * 0.7 + sample * 0.3 : sample;
  try {
    localStorage.setItem(KEY, String(Math.round(next * 100) / 100));
  } catch {
    /* no storage */
  }
}

/**
 * 0..1 for the bar. Eases toward 95% so a slow take keeps creeping instead of
 * parking at 99%; real progress (chunks done) is the floor.
 */
export function voiceFraction(elapsedSec: number, expectedSec: number, floor = 0): number {
  const timed = 0.95 * (1 - Math.exp((-1.4 * Math.max(0, elapsedSec)) / Math.max(1, expectedSec)));
  return Math.min(0.97, Math.max(floor, timed));
}

export function remainingLabel(elapsedSec: number, expectedSec: number): string {
  const left = Math.round(expectedSec - elapsedSec);
  if (left > 90) return `~${Math.round(left / 60)} min left`;
  if (left > 8) return `~${left}s left`;
  if (left > -20) return 'almost done';
  return 'taking longer than usual';
}
