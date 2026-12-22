const test = require('node:test');
const assert = require('node:assert/strict');
const { buildSync } = require('esbuild');
const path = require('node:path');
const Module = require('node:module');
const bundled = buildSync({
  entryPoints: [path.join(__dirname, '../src/media/timelineAudioClock.ts')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  write: false,
});
const compiled = new Module(path.join(__dirname, 'timeline-audio-clock.cjs'), module);
compiled.filename = path.join(__dirname, 'timeline-audio-clock.cjs');
compiled._compile(bundled.outputFiles[0].text, compiled.filename);
const { planClipAudioStart, TIMELINE_AUDIO_CLOCK_MARKER, audioSrcCandidates, fileUrlFromPath } = compiled.exports;

test('clock marker is present', () => {
  assert.equal(TIMELINE_AUDIO_CLOCK_MARKER, '__timeline_audio_clock_from_start__');
});

test('playhead at clip start keeps the first sample', () => {
  const plan = planClipAudioStart({
    clipStartSec: 10,
    clipDurationSec: 4,
    trimSec: 0.2,
    compositionTimeSec: 10,
    contextTimeSec: 50,
    audioAnchorSec: 40,
    lookaheadSec: 0.008,
  });
  assert.ok(plan);
  assert.equal(plan.offset, 0.2);
  assert.ok(plan.when >= 50);
  assert.ok(Math.abs(plan.duration - 4) < 1e-9);
});

test('playhead before a clip starts it from the first sample in the future', () => {
  const plan = planClipAudioStart({
    clipStartSec: 25,
    clipDurationSec: 3,
    trimSec: 0,
    compositionTimeSec: 24,
    contextTimeSec: 5,
    audioAnchorSec: 5 - 24,
    lookaheadSec: 0.008,
  });
  assert.ok(plan);
  assert.equal(plan.offset, 0);
  assert.ok(plan.when > 5.5);
  assert.equal(plan.duration, 3);
});

test('playhead inside a clip skips only elapsed timeline time', () => {
  const plan = planClipAudioStart({
    clipStartSec: 10,
    clipDurationSec: 8,
    trimSec: 1,
    compositionTimeSec: 12,
    contextTimeSec: 3,
    lookaheadSec: 0.008,
  });
  assert.ok(plan);
  assert.equal(plan.offset, 3);
  assert.ok(Math.abs(plan.duration - 6) < 1e-9);
});

test('stale zero anchor does not start a future clip immediately', () => {
  const plan = planClipAudioStart({
    clipStartSec: 10,
    clipDurationSec: 4,
    trimSec: 0,
    compositionTimeSec: 0,
    contextTimeSec: 80,
    audioAnchorSec: 0,
    lookaheadSec: 0.008,
  });
  assert.ok(plan);
  assert.equal(plan.offset, 0);
  assert.ok(plan.when > 89.9);
  assert.ok(plan.when < 90.1);
});

test('finished clip is not scheduled', () => {
  assert.equal(
    planClipAudioStart({
      clipStartSec: 0,
      clipDurationSec: 2,
      trimSec: 0,
      compositionTimeSec: 2,
      contextTimeSec: 9,
    }),
    null,
  );
});

test('file url encodes path segments after the drive', () => {
  assert.equal(
    fileUrlFromPath('G:\\Video Files\\CueTwin\\voice.wav'),
    'file:///G:/Video%20Files/CueTwin/voice.wav',
  );
});

test('audio src candidates fall back to the original file', () => {
  assert.deepEqual(
    audioSrcCandidates(
      'file:///C:/Users/me/AppData/Roaming/CueTwin/cuetwin-cache/voice-ar48000.wav',
      'file:///G:/Video%20Files/project/voice.wav',
    ),
    [
      'file:///C:/Users/me/AppData/Roaming/CueTwin/cuetwin-cache/voice-ar48000.wav',
      'file:///G:/Video%20Files/project/voice.wav',
    ],
  );
});

test('audio src candidates skip duplicates and blanks', () => {
  assert.deepEqual(audioSrcCandidates('file:///a.wav', 'file:///a.wav'), ['file:///a.wav']);
  assert.deepEqual(audioSrcCandidates('', 'file:///b.wav'), ['file:///b.wav']);
  assert.deepEqual(audioSrcCandidates(undefined, undefined), []);
});

for (const rate of [0.5, 2]) {
  test(`a ${rate}x take starts on the timeline clock and consumes source seconds`, () => {
    const plan = planClipAudioStart({ clipStartSec: 10, clipDurationSec: 4, trimSec: 1,
      compositionTimeSec: 9, contextTimeSec: 50, playbackRate: rate });
    assert.equal(plan.when, 51);
    assert.equal(plan.offset, 1);
    assert.equal(plan.duration, 4 * rate);
  });

  test(`seeking into a ${rate}x take preserves its ending`, () => {
    const plan = planClipAudioStart({ clipStartSec: 10, clipDurationSec: 4, trimSec: 1,
      compositionTimeSec: 12, contextTimeSec: 50, playbackRate: rate });
    assert.equal(plan.offset, 1 + 2 * rate);
    assert.equal(plan.duration / rate, 2);
  });
}

test('a fast take ending at EOF cannot outlast its available samples', () => {
  const plan = planClipAudioStart({ clipStartSec: 0, clipDurationSec: 4, trimSec: 1,
    sourceDurationSec: 3, compositionTimeSec: 0, contextTimeSec: 10, playbackRate: 2 });
  assert.equal(plan.duration, 2);
  assert.equal(plan.duration / 2, 1);
});
