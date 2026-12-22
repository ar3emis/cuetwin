const { test } = require('node:test');
const assert = require('node:assert/strict');
const { overlayRanges, overlayCaptureRanges, staticOverlayRange, framePattern, frameFile } = require('../electron/overlayRender.cjs');

test('overlapping and touching title clips merge into one run', () => {
  const ranges = overlayRanges([
    { startFrame: 100, durationFrames: 50 },
    { startFrame: 140, durationFrames: 30 },
    { startFrame: 170, durationFrames: 10 },
    { startFrame: 400, durationFrames: 5 },
  ], 10000);
  assert.deepEqual(ranges, [{ start: 100, end: 180 }, { start: 400, end: 405 }]);
});

test('runs are clamped to the timeline and empty clips dropped', () => {
  const ranges = overlayRanges([
    { startFrame: 990, durationFrames: 50 },
    { startFrame: 20, durationFrames: 0 },
    { startFrame: -5, durationFrames: 3 },
  ], 1000);
  // A clip that ends before frame 0 never shows; the last one is cut at the timeline end.
  assert.deepEqual(ranges, [{ start: 990, end: 1000 }]);
});

test('no overlays means no runs', () => {
  assert.deepEqual(overlayRanges([], 100), []);
  assert.deepEqual(overlayRanges(undefined, 100), []);
});

test('frame files follow the ffmpeg image2 pattern', () => {
  assert.ok(framePattern('C:\\work').endsWith('ov-%06d.png'));
  assert.ok(frameFile('C:\\work', 42).endsWith('ov-000042.png'));
});

test('only unchanged text throughout a run can reuse one captured frame', () => {
  const range = { start: 30, end: 180 };
  const still = { kind: 'text', startFrame: 30, durationFrames: 150, textMotion: 'none' };
  assert.equal(staticOverlayRange(range, [still]), true);
  assert.equal(staticOverlayRange(range, [{ ...still, textMotion: 'rise' }]), false);
  assert.equal(staticOverlayRange(range, [{ ...still, preset: 'end-card' }]), false);
  assert.equal(staticOverlayRange(range, [{ ...still, keyframes: [{ at: 90, scale: 2 }] }]), false);
  assert.equal(staticOverlayRange(range, [still, { ...still, startFrame: 90, durationFrames: 90 }]), false);
});

test('long animated title captures its moving edges and holds its still middle', () => {
  const clip = { kind: 'text', startFrame: 30, durationFrames: 300, textMotion: 'rise', animationFrames: 18 };
  const ranges = overlayCaptureRanges([clip], 400);
  assert.deepEqual(ranges, [
    { start: 30, end: 50, static: false },
    { start: 50, end: 310, static: true },
    { start: 310, end: 330, static: false },
  ]);
  assert.deepEqual(overlayCaptureRanges([{ ...clip, textMotion: 'typewriter' }], 400),
    [{ start: 30, end: 330, static: false }]);
  const short = overlayCaptureRanges([{ ...clip, durationFrames: 90 }], 400);
  assert.deepEqual(short, [
    { start: 30, end: 50, static: false },
    { start: 50, end: 100, static: true },
    { start: 100, end: 120, static: false },
  ]);
});
