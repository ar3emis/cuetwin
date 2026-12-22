const test = require('node:test');
const assert = require('node:assert/strict');
const {
  isNonSpeechToken,
  extractWordsFromTranscript,
  keepSegmentsFromWords,
  keepFromCuts,
  silencesFromKeep,
  shouldTrustSpeechKeep,
  keptSeconds,
  adaptiveGateDb,
  keepFromEnergyFrames,
  snapKeepToEnergy,
} = require('../electron/speechTrim.cjs');

test('marks breaths, gulps, fillers, and blank-audio as non-speech', () => {
  assert.equal(isNonSpeechToken('hello'), false);
  assert.equal(isNonSpeechToken('timeline'), false);
  assert.equal(isNonSpeechToken('um'), true);
  assert.equal(isNonSpeechToken('UH'), true);
  assert.equal(isNonSpeechToken('(breath)'), true);
  assert.equal(isNonSpeechToken('[BLANK_AUDIO]'), true);
  assert.equal(isNonSpeechToken('gulp'), true);
  assert.equal(isNonSpeechToken('inhale'), true);
  assert.equal(isNonSpeechToken(''), true);
});

test('reads openai-whisper word timestamps and whisper.cpp offsets', () => {
  const openai = extractWordsFromTranscript({
    segments: [
      {
        start: 1,
        end: 3,
        text: 'Hello there',
        words: [
          { word: ' Hello', start: 1.0, end: 1.4 },
          { word: ' there', start: 1.5, end: 2.1 },
        ],
      },
    ],
  });
  assert.equal(openai.length, 2);
  assert.equal(openai[0].start, 1);
  assert.equal(openai[1].text, 'there');

  const cpp = extractWordsFromTranscript({
    transcription: [
      { text: ' Hello', offsets: { from: 1000, to: 1400 } },
      { text: ' there', offsets: { from: 1500, to: 2100 } },
    ],
  });
  assert.equal(cpp.length, 2);
  assert.equal(cpp[0].end, 1.4);
});

test('cuts a breath or gulp between two phrases and does not pad it back in', () => {
  const words = [
    { start: 1.0, end: 2.0, text: 'Hello' },
    { start: 2.55, end: 3.4, text: 'there' },
  ];
  const keep = keepSegmentsFromWords(words, {
    windowStart: 0,
    windowEnd: 5,
    minNonSpeechSeconds: 0.28,
    padSeconds: 0.08,
  });
  assert.equal(keep.length, 2);
  assert.ok(keep[0].end < 2.55);
  assert.ok(keep[1].start > 2.0);
  const hole = keep[1].start - keep[0].end;
  assert.ok(hole > 0.2, `expected the breath to stay cut, hole was ${hole}`);
});

test('drops a gulp-sized um between words so the filler is not a keep island', () => {
  const words = [
    { start: 0.0, end: 0.4, text: 'Ready' },
    { start: 0.7, end: 1.0, text: 'um' },
    { start: 1.5, end: 2.0, text: 'Auto' },
  ];
  const keep = keepSegmentsFromWords(words, {
    windowStart: 0,
    windowEnd: 2.5,
    minNonSpeechSeconds: 0.28,
    padSeconds: 0.08,
  });
  assert.equal(keep.length, 2);
  assert.ok(keep.every((k) => k.end < 0.7 || k.start > 1.0));
});

test('energy cuts still become keep islands with padding', () => {
  const keep = keepFromCuts([{ start: 2, end: 3.2 }], {
    windowStart: 0,
    windowEnd: 5,
    padSeconds: 0.15,
    minKeepSeconds: 0.15,
  });
  assert.equal(keep.length, 2);
  assert.ok(keep[0].end > 2);
  assert.ok(keep[1].start < 3.2);
});

test('silencesFromKeep is the complement of the speech islands', () => {
  const cuts = silencesFromKeep(
    [
      { start: 1, end: 2 },
      { start: 3, end: 4 },
    ],
    0,
    5,
  );
  assert.deepEqual(
    cuts.map((c) => [c.start, c.end]),
    [
      [0, 1],
      [2, 3],
      [4, 5],
    ],
  );
});

test('does not trust a near-empty Whisper pass over a full energy take', () => {
  const speech = [{ start: 0.2, end: 0.5 }];
  const energy = [{ start: 0, end: 20 }];
  assert.equal(shouldTrustSpeechKeep(speech, energy, [{ text: 'hi' }]), false);
  assert.equal(keptSeconds(energy) > 10, true);
  const real = keepSegmentsFromWords(
    Array.from({ length: 12 }, (_, i) => ({
      start: i,
      end: i + 0.4,
      text: 'word',
    })),
    { windowStart: 0, windowEnd: 20, minNonSpeechSeconds: 0.28, padSeconds: 0.08 },
  );
  assert.equal(shouldTrustSpeechKeep(real, energy, real), true);
});

function dbFrames(parts, frameSeconds = 0.01) {
  const frames = [];
  for (const part of parts) {
    const n = Math.round(part.seconds / frameSeconds);
    for (let i = 0; i < n; i++) frames.push(part.db);
  }
  return frames;
}

test('adaptive gate sits between leftover hush and speech', () => {
  const frames = dbFrames([
    { seconds: 0.8, db: -34 },
    { seconds: 1.6, db: -16 },
    { seconds: 0.3, db: -40 },
  ]);
  const gate = adaptiveGateDb(frames, -32);
  assert.ok(gate > -34, `gate ${gate} should be above the hush`);
  assert.ok(gate < -20, `gate ${gate} should stay below speech`);
});

test('drops a leading pop and hush instead of treating them as the take', () => {
  const frameSeconds = 0.01;
  const frames = dbFrames(
    [
      { seconds: 0.03, db: -8 },
      { seconds: 0.85, db: -34 },
      { seconds: 1.4, db: -16 },
      { seconds: 0.4, db: -42 },
    ],
    frameSeconds,
  );
  const keep = keepFromEnergyFrames(frames, {
    frameSeconds,
    windowStart: 0,
    windowEnd: frames.length * frameSeconds,
    thresholdDb: -32,
    minSilenceSeconds: 0.6,
    padSeconds: 0.08,
  });
  assert.equal(keep.length, 1);
  // Hush 18 dB under speech could be a soft onset, so up to 0.3 s of it stays
  // in front of the word (plus the pad); the pop and the rest of it go.
  assert.ok(keep[0].start > 0.45, `expected the pop/hush to be cut, start was ${keep[0].start}`);
  assert.ok(keep[0].start < 1.05, `pad should not eat the first syllable, start was ${keep[0].start}`);
  assert.ok(keep[0].end > 2.2);
});

test('keeps a short pause between words but still cuts a long gap', () => {
  const frameSeconds = 0.01;
  const shortGap = dbFrames(
    [
      { seconds: 0.6, db: -16 },
      { seconds: 0.25, db: -40 },
      { seconds: 0.6, db: -16 },
    ],
    frameSeconds,
  );
  const shortKeep = keepFromEnergyFrames(shortGap, {
    frameSeconds,
    windowStart: 0,
    windowEnd: shortGap.length * frameSeconds,
    thresholdDb: -32,
    minSilenceSeconds: 0.6,
    padSeconds: 0.05,
  });
  assert.equal(shortKeep.length, 1);

  const longGap = dbFrames(
    [
      { seconds: 0.6, db: -16 },
      { seconds: 0.8, db: -40 },
      { seconds: 0.6, db: -16 },
    ],
    frameSeconds,
  );
  const longKeep = keepFromEnergyFrames(longGap, {
    frameSeconds,
    windowStart: 0,
    windowEnd: longGap.length * frameSeconds,
    thresholdDb: -32,
    minSilenceSeconds: 0.6,
    padSeconds: 0.05,
  });
  assert.equal(longKeep.length, 2);
});

test('pad does not pull a pre-speech click back into the take', () => {
  const frameSeconds = 0.01;
  const frames = dbFrames(
    [
      { seconds: 0.04, db: -6 },
      { seconds: 0.12, db: -36 },
      { seconds: 1.0, db: -15 },
    ],
    frameSeconds,
  );
  const keep = keepFromEnergyFrames(frames, {
    frameSeconds,
    windowStart: 0,
    windowEnd: frames.length * frameSeconds,
    thresholdDb: -32,
    minSilenceSeconds: 0.45,
    padSeconds: 0.2,
  });
  assert.equal(keep.length, 1);
  assert.ok(keep[0].start >= 0.04, `click at 0-40ms must stay out, start was ${keep[0].start}`);
  assert.ok(keep[0].start < 0.2);
});

test('snapKeepToEnergy peels a click off the front of a word island', () => {
  const snapped = snapKeepToEnergy(
    [{ start: 0.02, end: 2 }],
    [{ start: 0.9, end: 1.9 }],
    { windowStart: 0, windowEnd: 2.2 },
  );
  assert.equal(snapped.length, 1);
  assert.ok(snapped[0].start >= 0.89);
  assert.ok(snapped[0].end <= 1.91);
});

test('keeps a short lone word instead of treating it as a click', () => {
  const frameSeconds = 0.01;
  const frames = dbFrames(
    [
      { seconds: 0.16, db: -16 },
      { seconds: 0.4, db: -42 },
    ],
    frameSeconds,
  );
  const keep = keepFromEnergyFrames(frames, {
    frameSeconds,
    windowStart: 0,
    windowEnd: frames.length * frameSeconds,
    thresholdDb: -32,
    minSilenceSeconds: 0.6,
    padSeconds: 0.05,
  });
  assert.equal(keep.length, 1);
  assert.ok(keep[0].end - keep[0].start >= 0.14);
});
test('internal silence at or above minSilence still cuts even when edge pad is large', () => {
  // Reproduces the Timeline Trim failure mode: UI pad 0.28 + endPad 0.32 used to
  // swallow a ~0.4s mid-clip flat so keepFromCuts merged back to one segment.
  const silence = { start: 2.0, end: 2.4 }; // 0.4s hush
  const glued = keepFromCuts([silence], {
    windowStart: 0,
    windowEnd: 5,
    padSeconds: 0.28,
    endPadSeconds: 0.32,
    minKeepSeconds: 0.15,
  });
  assert.equal(glued.length, 2, `expected a cut through the 0.4s gap, got ${glued.length} keep(s)`);
  const hole = glued[1].start - glued[0].end;
  assert.ok(hole > 0.05, `internal hush should remain after tight mid pads, hole=${hole}`);
  assert.ok(glued[1].end >= 5 - 1e-9);
  assert.equal(glued[0].start, 0);
});

test('edge pads stay generous on a single keep while internal pads do not erase a mid gap', () => {
  const single = keepFromCuts([], {
    windowStart: 0,
    windowEnd: 3,
    padSeconds: 0.28,
    endPadSeconds: 0.32,
    minKeepSeconds: 0.15,
  });
  assert.equal(single.length, 1);
  assert.equal(single[0].start, 0);
  assert.equal(single[0].end, 3);

  const tight = keepFromCuts([{ start: 1.0, end: 1.35 }], {
    windowStart: 0,
    windowEnd: 3,
    padSeconds: 0.28,
    endPadSeconds: 0.32,
    internalPadSeconds: 0.12,
    minKeepSeconds: 0.15,
  });
  assert.equal(tight.length, 2);
  assert.ok(tight[0].end <= 1.0 + 0.12 + 1e-9, `first trail pad too large: ${tight[0].end}`);
  assert.ok(tight[1].start >= 1.35 - 0.12 - 1e-9, `second lead pad too large: ${tight[1].start}`);
});
