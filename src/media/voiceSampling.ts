/**
 * Take-level sampling, shown as read style rather than Top K / Top P.
 * The engine still receives those two numbers.
 */

export type VoiceReadStyle = 'lively' | 'natural' | 'steady';

export const VOICE_READ_STYLES: Record<
  VoiceReadStyle,
  {
    id: VoiceReadStyle;
    label: string;
    hint: string;
    /** 0 = lively, 50 = natural, 100 = steady. */
    steadiness: number;
    topK: number;
    topP: number;
  }
> = {
  lively: {
    id: 'lively',
    label: 'Lively',
    hint: 'More colour in the read. Can wander on names and tricky words.',
    steadiness: 0,
    topK: 80,
    topP: 1,
  },
  natural: {
    id: 'natural',
    label: 'Natural',
    hint: 'Everyday narration. The usual setting for a clean take.',
    steadiness: 50,
    topK: 40,
    topP: 0.9,
  },
  steady: {
    id: 'steady',
    label: 'Steady',
    hint: 'Same read every time. Best when a line must stay exact.',
    steadiness: 100,
    topK: 12,
    topP: 0.7,
  },
};

const READ_ORDER: VoiceReadStyle[] = ['lively', 'natural', 'steady'];

function clamp(n: number, min: number, max: number): number {
  if (!Number.isFinite(n)) return min;
  return Math.min(max, Math.max(min, n));
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function roundP(n: number): number {
  return Math.round(n * 100) / 100;
}

export function clampSteadiness(n: number): number {
  return Math.round(clamp(n, 0, 100));
}

/** Map the 0-100 steadiness slider onto engine top-k / top-p. */
export function samplingFromSteadiness(steadiness: number): { topK: number; topP: number } {
  const s = clampSteadiness(steadiness);
  if (s <= 50) {
    const t = s / 50;
    return {
      topK: Math.round(lerp(VOICE_READ_STYLES.lively.topK, VOICE_READ_STYLES.natural.topK, t)),
      topP: roundP(lerp(VOICE_READ_STYLES.lively.topP, VOICE_READ_STYLES.natural.topP, t)),
    };
  }
  const t = (s - 50) / 50;
  return {
    topK: Math.round(lerp(VOICE_READ_STYLES.natural.topK, VOICE_READ_STYLES.steady.topK, t)),
    topP: roundP(lerp(VOICE_READ_STYLES.natural.topP, VOICE_READ_STYLES.steady.topP, t)),
  };
}

/** Recover a slider position from stored engine values. */
export function steadinessFromSampling(topK: number, topP: number): number {
  const k = Number.isFinite(topK) ? topK : VOICE_READ_STYLES.natural.topK;
  const p = Number.isFinite(topP) ? topP : VOICE_READ_STYLES.natural.topP;
  let best = 50;
  let bestD = Infinity;
  for (let s = 0; s <= 100; s++) {
    const sample = samplingFromSteadiness(s);
    const dk = (sample.topK - k) / 100;
    const dp = sample.topP - p;
    const d = dk * dk + dp * dp;
    if (d < bestD) {
      bestD = d;
      best = s;
    }
  }
  return best;
}

export function matchingReadStyle(steadiness: number): VoiceReadStyle | null {
  const s = clampSteadiness(steadiness);
  for (const id of READ_ORDER) {
    if (Math.abs(VOICE_READ_STYLES[id].steadiness - s) <= 8) return id;
  }
  return null;
}

export function readStyleFromSteadiness(steadiness: number): VoiceReadStyle {
  return matchingReadStyle(steadiness) ?? (clampSteadiness(steadiness) < 50 ? 'lively' : 'steady');
}

export function labelForSteadiness(steadiness: number): string {
  const s = clampSteadiness(steadiness);
  if (s <= 15) return 'Lively';
  if (s < 40) return 'Mostly lively';
  if (s <= 60) return 'Natural';
  if (s < 85) return 'Mostly steady';
  return 'Steady';
}

export function hintForSteadiness(steadiness: number): string {
  const match = matchingReadStyle(steadiness);
  if (match) return VOICE_READ_STYLES[match].hint;
  return clampSteadiness(steadiness) < 50
    ? 'A bit of colour, still grounded.'
    : 'Tighter than usual, without locking the line.';
}

export const VOICE_READ_STYLE_IDS = READ_ORDER;

/** 0 = allow repeats, 25 = default light nudge, 100 = strong anti-loop. */
const LOOP_MIN = 1;
const LOOP_MID = 1.05;
const LOOP_MAX = 1.5;

export function clampAvoidLooping(n: number): number {
  return Math.round(clamp(n, 0, 100));
}

export function penaltyFromAvoidLooping(avoidLooping: number): number {
  const s = clampAvoidLooping(avoidLooping);
  if (s <= 25) return roundP(lerp(LOOP_MIN, LOOP_MID, s / 25));
  return roundP(lerp(LOOP_MID, LOOP_MAX, (s - 25) / 75));
}

export function avoidLoopingFromPenalty(penalty: number): number {
  const p = Number.isFinite(penalty) ? clamp(penalty, LOOP_MIN, LOOP_MAX) : LOOP_MID;
  if (p <= LOOP_MID) {
    return clampAvoidLooping(((p - LOOP_MIN) / (LOOP_MID - LOOP_MIN)) * 25);
  }
  return clampAvoidLooping(25 + ((p - LOOP_MID) / (LOOP_MAX - LOOP_MID)) * 75);
}

export function labelForAvoidLooping(avoidLooping: number): string {
  const s = clampAvoidLooping(avoidLooping);
  if (s <= 12) return 'Allow repeats';
  if (s <= 40) return 'Light';
  if (s <= 70) return 'Medium';
  return 'Strong';
}
