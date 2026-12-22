/**
 * Trim silence on short pauses (2026-09-25). Sameek's take had a 1.1 s pause
 * and Trim silence said there was no dead air: Whisper stretched the word
 * "in" from 18.02 to 19.26 s across the pause, the speech pass trusted it,
 * and snapping to energy glued both sides back into one piece. These tests
 * use synthetic speech-like bursts with 0.3 / 0.5 / 1.0 s gaps over a room
 * tone, and mocked word timestamps for the speech-aware path.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const speechTrim = require('../electron/speechTrim.cjs');

const SR = 16000;
/** Deterministic noise so the tests never flake. */
function rng(seed) { let s = seed >>> 0; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296) * 2 - 1; }

/**
 * Speech-like bursts: a 140 Hz voice with harmonics under a syllable-rate
 * envelope, soft 60 ms onsets/decays, separated by the given gaps, over room
 * tone at `floorDb` RMS.
 */
function synth({ bursts, gaps, floorDb = -60, lead = 0.6, tail = 0.6, seed = 7 }) {
  const rand = rng(seed);
  const total = lead + bursts.reduce((a, b) => a + b, 0) + gaps.reduce((a, b) => a + b, 0) + tail;
  const n = Math.round(total * SR);
  const x = new Float32Array(n);
  const floorAmp = Math.pow(10, floorDb / 20) * Math.sqrt(3);
  for (let i = 0; i < n; i++) x[i] = rand() * floorAmp;
  let t = lead;
  const speech = [];
  bursts.forEach((len, k) => {
    const a = Math.round(t * SR), b = Math.round((t + len) * SR);
    for (let i = a; i < b; i++) {
      const u = (i - a) / SR;
      const edge = Math.min(1, u / 0.06, (len - u) / 0.06);
      const syll = 0.55 + 0.45 * Math.abs(Math.sin(Math.PI * 4 * u));
      let v = 0;
      for (let h = 1; h <= 6; h++) v += Math.sin(2 * Math.PI * 140 * h * u) / h;
      x[i] += 0.18 * edge * syll * v;
    }
    speech.push({ start: t, end: t + len });
    t += len + (gaps[k] || 0);
  });
  return { x, speech, total };
}

function framesDb(x, frameSeconds = 0.01) {
  const size = Math.round(SR * frameSeconds);
  const out = [];
  for (let i = 0; i + size <= x.length; i += size) {
    let sum = 0;
    for (let s = i; s < i + size; s++) sum += x[s] * x[s];
    const rms = Math.sqrt(sum / size);
    out.push(rms > 1e-8 ? 20 * Math.log10(rms) : -100);
  }
  return out;
}

function writeWav(file, x) {
  const buf = Buffer.alloc(44 + x.length * 2);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + x.length * 2, 4); buf.write('WAVE', 8);
  buf.write('fmt ', 12); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(SR, 24); buf.writeUInt32LE(SR * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34);
  buf.write('data', 36); buf.writeUInt32LE(x.length * 2, 40);
  for (let i = 0; i < x.length; i++) buf.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(x[i] * 32767))), 44 + i * 2);
  fs.writeFileSync(file, buf);
}

const internalGaps = (keep, windowStart, windowEnd) =>
  speechTrim.silencesFromKeep(keep, windowStart, windowEnd).filter((g) => g.start > windowStart + 0.01 && g.end < windowEnd - 0.01);

test('quietRuns hears 0.3 / 0.5 / 1.0 s pauses over quiet room tone', () => {
  const { x } = synth({ bursts: [1.2, 1.0, 1.4, 0.9], gaps: [0.3, 0.5, 1.0] });
  const f = framesDb(x);
  const gate = speechTrim.adaptiveGateDb(f, -40);
  const runs = speechTrim.quietRuns(f, { gateDb: gate, minSeconds: 0.28 });
  const inside = runs.filter((r) => r.start > 0.1 && r.end < x.length / SR - 0.1).map((r) => +(r.end - r.start).toFixed(2));
  assert.equal(inside.length, 3, `pauses ${JSON.stringify(inside)}`);
  assert.ok(Math.abs(inside[0] - 0.3) < 0.08 && Math.abs(inside[1] - 0.5) < 0.08 && Math.abs(inside[2] - 1.0) < 0.08, JSON.stringify(inside));
});

test('adaptive floor: room tone above the -40 dB threshold still counts as silence', () => {
  const { x } = synth({ bursts: [1.2, 1.0, 1.4], gaps: [0.5, 1.0], floorDb: -35 });
  const f = framesDb(x);
  const floor = speechTrim.noiseFloorDb(f);
  assert.ok(floor > -40, `room tone ${floor} dB is above the user threshold`);
  const gate = speechTrim.adaptiveGateDb(f, -40);
  assert.ok(gate > floor + 2, `gate ${gate} sits above room tone ${floor}`);
  const runs = speechTrim.quietRuns(f, { gateDb: gate, minSeconds: 0.35 }).filter((r) => r.start > 0.1 && r.end < x.length / SR - 0.1);
  assert.equal(runs.length, 2, 'both pauses found in a noisy room');
  const keep = speechTrim.keepFromEnergyFrames(f, { thresholdDb: -40, minSilenceSeconds: 0.35, padSeconds: 0.28, internalPadSeconds: 0.12 });
  assert.equal(keep.length, 3, `envelope keeps three takes, got ${JSON.stringify(keep)}`);
});

test('soft word edges are not pauses: a decaying tail above room tone stays out of quietRuns', () => {
  const f = [];
  const push = (sec, db) => { for (let i = 0; i < Math.round(sec / 0.01); i++) f.push(db); };
  push(0.5, -70); push(1.0, -18); push(0.25, -44); push(0.45, -70); push(1.0, -18); push(0.5, -70);
  const gate = speechTrim.adaptiveGateDb(f, -40);
  const runs = speechTrim.quietRuns(f, { gateDb: gate, minSeconds: 0.35 });
  const mid = runs.find((r) => r.start > 1 && r.end < 3);
  assert.ok(mid, 'the pause after the tail is found');
  assert.ok(mid.start >= 1.75 - 0.02, `tail (-44 dB) kept out of the pause: pause starts ${mid.start}`);
});

test('enforceCuts: a word stretched across a pause cannot glue the two takes back together', () => {
  // The reported shape: one speech island over the whole window, pause 2.9-4.0.
  const keep = [{ start: 0, end: 5.5 }];
  const out = speechTrim.enforceCuts(keep, [{ start: 2.9, end: 4.0 }], { windowStart: 0, windowEnd: 5.5, padSeconds: 0.12 });
  assert.deepEqual(out.map((k) => [+k.start.toFixed(2), +k.end.toFixed(2)]), [[0, 3.02], [3.88, 5.5]]);
  // Edge pauses keep the generous edge pads.
  const edge = speechTrim.enforceCuts([{ start: 0, end: 5 }], [{ start: 0, end: 1 }, { start: 4.5, end: 5 }], { windowStart: 0, windowEnd: 5, padSeconds: 0.12, startPadSeconds: 0.28, endPadSeconds: 0.32 });
  assert.deepEqual(edge.map((k) => [+k.start.toFixed(2), +k.end.toFixed(2)]), [[0.72, 4.82]]);
  // A pause followed only by a dropped click is still the end: it keeps the end pad.
  const tail = speechTrim.enforceCuts([{ start: 0, end: 3.5 }], [{ start: 3, end: 4.9 }], { windowStart: 0, windowEnd: 5, padSeconds: 0.12, endPadSeconds: 0.32 });
  assert.deepEqual(tail.map((k) => [+k.start.toFixed(2), +k.end.toFixed(2)]), [[0, 3.32]]);
  // A pause shorter than its two pads leaves the take whole.
  assert.deepEqual(speechTrim.enforceCuts(keep, [{ start: 2, end: 2.2 }], { windowStart: 0, windowEnd: 5.5, padSeconds: 0.12 }), keep);
});

test('word gaps longer than the minimum are removable in the speech pass', () => {
  const words = [
    { start: 0.6, end: 0.9, text: 'okay' }, { start: 0.92, end: 1.3, text: 'so' },
    { start: 1.8, end: 2.1, text: 'now' }, { start: 2.12, end: 2.5, text: 'we' },
  ];
  const keep = speechTrim.keepSegmentsFromWords(words, { windowStart: 0, windowEnd: 3, minNonSpeechSeconds: 0.28, padSeconds: 0.2, internalPadSeconds: 0.1 });
  assert.equal(keep.length, 2, 'the 0.5 s gap between "so" and "now" is a cut');
});

const ffmpegOk = (() => { try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); return true; } catch { return false; } })();

test('normal trim cuts short gaps and keeps speech without entering the transcription queue', { skip: !ffmpegOk && 'ffmpeg not on PATH' }, async () => {
  const media = require('../electron/media.cjs');
  const { x, speech } = synth({ bursts: [1.2, 1.0, 1.4, 0.9], gaps: [0.3, 0.5, 1.0] });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ct-trim-fast-'));
  const file = path.join(dir, 'take.wav');
  writeWav(file, x);
  let calls = 0;
  media.setAsrWorkerForTest({ transcribe: async () => { calls++; throw new Error('ASR busy'); } });
  try {
    const r = await media.analyzeSilence(file, { thresholdDb: -40, minSilenceSeconds: 0.35, padSeconds: 0.28 });
    assert.equal(r.ok, true, r.error);
    assert.equal(calls, 0, 'voice/transcription work cannot block a normal silence trim');
    assert.equal(r.segments.length, 3, 'cuts 0.5s and 1.0s gaps; leaves the shorter 0.3s pause');
    for (const s of speech) {
      assert.ok(r.segments.some((k) => k.start <= s.start && k.end >= s.end), `speech ${s.start}-${s.end} preserved`);
    }
    assert.ok(r.segments[0].start <= speech[0].start - 0.24, 'leading speech pad preserved');
    assert.ok(r.segments.at(-1).end >= speech.at(-1).end + 0.28, 'soft ending pad preserved');
  } finally {
    media.setAsrWorkerForTest(undefined);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('analyzeSilence end to end: speech-aware with a stretched word still cuts 0.5 s and 1.0 s pauses', { skip: !ffmpegOk && 'ffmpeg not on PATH' }, async () => {
  const media = require('../electron/media.cjs');
  const { x, speech } = synth({ bursts: [1.2, 1.0, 1.4, 0.9], gaps: [0.3, 0.5, 1.0], floorDb: -58 });
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ct-trim-')), 'take.wav');
  writeWav(file, x);
  // Whisper-style words: each burst is two words and the last word of every
  // burst runs on to the next word's start (DTW alignment across the pause).
  const words = [];
  speech.forEach((s, i) => {
    const mid = (s.start + s.end) / 2;
    const next = speech[i + 1];
    words.push({ start: s.start, end: mid, text: `w${i}a` });
    words.push({ start: mid, end: next ? next.start : s.end, text: `w${i}b` });
  });
  media.setAsrWorkerForTest({ transcribe: async () => ({ ok: true, segments: [], words, engine: { model: 'mock' } }) });
  try {
    const r = await media.analyzeSilence(file, { thresholdDb: -40, minSilenceSeconds: 0.35, padSeconds: 0.28, speechAware: true });
    assert.equal(r.ok, true, r.error);
    assert.equal(r.method, 'speech');
    const gaps = r.segments.slice(1).map((seg, i) => +(seg.start - r.segments[i].end).toFixed(2));
    assert.equal(r.segments.length, 3, `0.5 s and 1.0 s pauses cut, 0.3 s kept (below 0.35): ${JSON.stringify(r.segments)}`);
    assert.ok(gaps[0] > 0.15 && gaps[1] > 0.6, `removed spans ${JSON.stringify(gaps)}`);
    assert.equal(r.internalPausesFound, 2);
    // Shorter minimum: the 0.3 s pause goes too.
    const r2 = await media.analyzeSilence(file, { thresholdDb: -40, minSilenceSeconds: 0.25, padSeconds: 0.28, speechAware: true });
    assert.equal(r2.segments.length, 4, JSON.stringify(r2.segments));
    // Speech is never clipped: every burst lies inside a kept segment.
    for (const s of speech) assert.ok(r2.segments.some((k) => k.start <= s.start + 0.02 && k.end >= s.end - 0.02), `burst ${s.start}-${s.end} kept`);
  } finally {
    media.setAsrWorkerForTest(undefined);
  }
});

test('analyzeSilence end to end: noisy room above the threshold still finds the pauses', { skip: !ffmpegOk && 'ffmpeg not on PATH' }, async () => {
  const media = require('../electron/media.cjs');
  const { x } = synth({ bursts: [1.2, 1.0, 1.4], gaps: [0.5, 1.0], floorDb: -33, seed: 11 });
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ct-trim-')), 'noisy.wav');
  writeWav(file, x);
  media.setAsrWorkerForTest(null);
  try {
    const r = await media.analyzeSilence(file, { thresholdDb: -40, minSilenceSeconds: 0.35, padSeconds: 0.28, speechAware: false });
    assert.equal(r.ok, true, r.error);
    assert.equal(r.segments.length, 3, JSON.stringify(r));
    assert.ok(r.noiseFloorDb > -40 && r.gateDb > r.noiseFloorDb, `floor ${r.noiseFloorDb} gate ${r.gateDb}`);
  } finally {
    media.setAsrWorkerForTest(undefined);
  }
});

test('"nothing to cut" message says what was heard and what to change', () => {
  const { buildSync } = require('esbuild');
  const Module = require('node:module');
  const out = buildSync({ entryPoints: [path.join(__dirname, '../src/edit/trimSilenceMessage.ts')], bundle: true, platform: 'node', format: 'cjs', write: false, logLevel: 'silent' });
  const m = new Module(path.join(__dirname, 'trim-msg.cjs'), module);
  m._compile(out.outputFiles[0].text, path.join(__dirname, 'trim-msg.cjs'));
  const msg = m.exports.noDeadAirMessage('Take 3', { gateDb: -40, noiseFloorDb: -62, longestPauseSeconds: 0.22 }, 0.35);
  assert.match(msg, /No pauses of 0\.35 s or longer below -40 dB in "Take 3"/);
  assert.match(msg, /longest pause is 0\.22 s/);
  assert.match(msg, /Room tone is about -62 dB/);
  assert.match(msg, /Lower "Min silence" to 0\.2 s/);
  assert.doesNotMatch(msg, /^No dead air/);
});
