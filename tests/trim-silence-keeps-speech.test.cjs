/**
 * Trim silence must never cut speech (2026-09-28). On Sameek's own takes the
 * old envelope pass removed 17 s of full-level speech across 145 takes: his
 * mic is gated (digital silence between words), so "room tone" was measured
 * on his soft syllables and the gate rose to -30 dB, and any burst under
 * 60-120 ms with 80 ms of quiet around it was dropped as a "click" - the
 * second syllable of "sys-tem", short words, word-final releases. The
 * envelopes below are copied from those takes (10 ms frames, dBFS).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const speechTrim = require('../electron/speechTrim.cjs');

const OPTS = { frameSeconds: 0.01, thresholdDb: -40, minSilenceSeconds: 0.35, padSeconds: 0.28, endPadSeconds: 0.32, internalPadSeconds: 0.12 };

function frames(parts) {
  const out = [];
  for (const p of parts) {
    if (Array.isArray(p)) out.push(...p);
    else for (let i = 0; i < Math.round(p.seconds / 0.01); i++) out.push(p.db);
  }
  return out;
}

/** Every frame at or above `levelDb` inside [from, to) seconds is kept. */
function assertKept(keep, f, from, to, levelDb, label) {
  for (let i = Math.round(from / 0.01); i < Math.round(to / 0.01); i++) {
    if (f[i] < levelDb) continue;
    const t = i * 0.01 + 0.005;
    assert.ok(keep.some((k) => k.start <= t && k.end >= t), `${label}: ${f[i].toFixed(0)} dB at ${t.toFixed(3)} s was cut; keep ${JSON.stringify(keep.map((k) => [+k.start.toFixed(2), +k.end.toFixed(2)]))}`);
  }
}

// "...landscape system from..." (voice-2026-09-26t04-06-13-enhanced, 7.20-8.10 s):
// the "t" closure dips to -46 dB for 40 ms and "tem" is a 50 ms burst.
const SYSTEM = [-21, -24, -26, -30, -33, -37, -40, -39, -40, -42, -40, -42, -29, -26, -23, -22, -19, -20, -15, -17, -16, -18, -19, -17, -20, -21, -23, -26, -27, -28, -30, -36, -38, -38, -42, -43, -46, -45, -35, -33, -19, -17, -18, -20, -23, -33, -32, -31, -36, -40, -41, -41, -41, -41, -31, -21, -20, -22, -22, -28, -30, -33, -37, -41, -41, -46, -54, -61, -65, -66, -45, -43, -24, -19, -20, -20, -21, -23, -22, -24, -24, -27, -26, -27, -28, -27, -28, -30, -29, -31];

test('gated mic: digital silence between words keeps the gate at the user threshold', () => {
  const f = frames([{ seconds: 0.8, db: -100 }, SYSTEM, { seconds: 0.6, db: -100 }, { seconds: 1.2, db: -16 }, { seconds: 0.8, db: -100 }]);
  const stats = speechTrim.levelStats(f);
  assert.ok(stats.floorDb <= -90, `room tone is the digital silence, got ${stats.floorDb}`);
  const gate = speechTrim.adaptiveGateDb(f, -40);
  assert.equal(gate, -40, 'the gate must not climb onto soft syllables (it was -30)');
});

test('the second syllable of "sys-tem" and the word after it stay in the take', () => {
  const f = frames([{ seconds: 0.8, db: -100 }, SYSTEM, { seconds: 0.6, db: -100 }, { seconds: 1.2, db: -16 }, { seconds: 0.8, db: -100 }]);
  const plan = speechTrim.planEnergyTrim(f, { ...OPTS, windowStart: 0, windowEnd: f.length * 0.01 });
  assertKept(plan.keep, f, 0.8, 0.8 + SYSTEM.length * 0.01, -60, '"system from"');
  assert.equal(plan.keep.length, 2, 'the 0.6 s pause is still cut');
});

test('a short word alone between pauses is a word, not a click', () => {
  // "...so. [0.25 s] I [0.3 s] think" - the "I" is 80 ms above the gate.
  const f = frames([{ seconds: 0.5, db: -100 }, { seconds: 0.6, db: -17 }, { seconds: 0.25, db: -95 }, [-45, -30, -22, -19, -18, -19, -21, -24, -30, -38], { seconds: 0.3, db: -95 }, { seconds: 0.8, db: -16 }, { seconds: 0.5, db: -100 }]);
  const plan = speechTrim.planEnergyTrim(f, { ...OPTS, windowStart: 0, windowEnd: f.length * 0.01 });
  assertKept(plan.keep, f, 0, f.length * 0.01, -45, 'lone "I"');
});

test('a word-final release after a long closure ("whi-ch") is kept', () => {
  // voice-2026-09-23t12-45-15-enhanced 4.20-4.92 s: vowel, 150 ms closure, soft "ch", pause, next word.
  const WHICH = [-26, -26, -27, -27, -26, -28, -30, -33, -33, -31, -32, -37, -44, -52, -56, -64, -74, -77, -83, -86, -88, -93, -93, -93, -93, -95, -95, -93, -94, -81, -62, -71, -64, -59, -60, -68, -73, -58, -49, -58, -60, -67, -72, -80, -82, -74, -72, -79, -83, -86, -91, -94, -93, -93, -93, -93, -92, -93, -93, -92, -93, -93, -92, -95, -91, -94, -95, -95, -100, -100, -95, -80, -68];
  const f = frames([{ seconds: 1.0, db: -16 }, WHICH, { seconds: 1.0, db: -15 }]);
  const plan = speechTrim.planEnergyTrim(f, { ...OPTS, windowStart: 0, windowEnd: f.length * 0.01 });
  assertKept(plan.keep, f, 1.0, 1.0 + 0.62, -60, '"ch" release');
});

test('a lone click in the middle of a long pause is still removed', () => {
  const f = frames([{ seconds: 1.0, db: -18 }, { seconds: 0.6, db: -95 }, { seconds: 0.02, db: -20 }, { seconds: 0.6, db: -95 }, { seconds: 1.0, db: -18 }]);
  const plan = speechTrim.planEnergyTrim(f, { ...OPTS, windowStart: 0, windowEnd: f.length * 0.01 });
  assert.equal(plan.keep.length, 2, JSON.stringify(plan.keep));
  const click = 1.61;
  assert.ok(!plan.keep.some((k) => k.start <= click && k.end >= click), 'the click sits inside the cut');
  assertKept(plan.keep, f, 0, 1.0, -30, 'speech before');
  assertKept(plan.keep, f, 2.22, 3.22, -30, 'speech after');
});

test('a soft murmur between words is not dead air', () => {
  // voice-2026-09-28t14-32-51-enhanced 26.44-26.95 s: a half-spoken "from" at -36..-49 dB.
  const MURMUR = [-41, -44, -44, -43, -43, -44, -43, -41, -47, -40, -36, -44, -49, -58, -62, -67, -70, -65, -44, -37, -40, -42, -47, -47, -49, -49, -52, -51, -51, -47, -46, -42, -40, -42, -41, -40];
  const f = frames([{ seconds: 1.0, db: -18 }, MURMUR, { seconds: 1.0, db: -17 }]);
  const plan = speechTrim.planEnergyTrim(f, { ...OPTS, windowStart: 0, windowEnd: f.length * 0.01 });
  assertKept(plan.keep, f, 1.0, 1.0 + MURMUR.length * 0.01, -50, 'murmur');
});

test('pads never reach back over a bridged click, but a pause still leaves room tone past the soft edge', () => {
  const f = frames([{ seconds: 1.0, db: -18 }, [-30, -40, -52, -58, -70], { seconds: 0.8, db: -95 }, [-70, -55, -40, -25], { seconds: 1.0, db: -18 }]);
  const plan = speechTrim.planEnergyTrim(f, { ...OPTS, windowStart: 0, windowEnd: f.length * 0.01 });
  assert.equal(plan.cuts.length, 1);
  const [cut] = plan.cuts;
  assert.ok(cut.start >= 1.04 + 0.05 - 1e-9, `decay keeps room tone after it: ${cut.start}`);
  assert.ok(cut.end <= 1.85 + 0.01 - 0.05 + 1e-9, `onset keeps room tone before it: ${cut.end}`);
});

test('breath cuts: only between words and never over anything as loud as speech', () => {
  const f = frames([{ seconds: 1.0, db: -16 }, { seconds: 0.5, db: -45 }, { seconds: 1.0, db: -16 }, { seconds: 0.5, db: -22 }, { seconds: 1.0, db: -16 }]);
  const words = [
    { start: 0.0, end: 1.0, text: 'first' },
    { start: 1.5, end: 2.5, text: 'second' },
    // Whisper missed a word in the 2.5-3.0 gap: it is as loud as speech, so it stays.
    { start: 3.0, end: 4.0, text: 'third' },
  ];
  const cuts = speechTrim.breathCuts(f, words, { frameSeconds: 0.01, windowStart: 0, windowEnd: 4, minNonSpeechSeconds: 0.28 });
  assert.equal(cuts.length, 1, JSON.stringify(cuts));
  assert.ok(cuts[0].start >= 1.15 - 1e-9 && cuts[0].end <= 1.4 + 1e-9, JSON.stringify(cuts));
});
