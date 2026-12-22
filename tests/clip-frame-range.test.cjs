const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { transformSync } = require('esbuild');
const m = { exports: {} };
new Function(
  'module',
  'exports',
  transformSync(fs.readFileSync('src/media/clipFrameRange.ts', 'utf8'), { loader: 'ts', format: 'cjs' }).code,
)(m, m.exports);
const { clipPreviewFrameForTrim, clipSourceSecondsAt, lastPictureSeconds, lastContentFrame, playheadPaintFrame } = m.exports;
const { thumbnailTimestamps, lastPictureTime } = require('../electron/media.cjs');

test('end-handle preview parks on the inclusive last frame', () => {
  assert.equal(clipPreviewFrameForTrim(100, 40, 'start'), 100);
  assert.equal(clipPreviewFrameForTrim(100, 40, 'end'), 139);
  assert.equal(clipPreviewFrameForTrim(0, 1, 'end'), 0);
});

test('last filmstrip column samples the last painted frame, not past the out-point', () => {
  const clip = { trimBefore: 0, durationFrames: 30, playbackRate: 1 };
  const fps = 30;
  const px = 4;
  const width = 30 * px;
  assert.equal(clipSourceSecondsAt(clip, width + 50, px, fps, width), 29 / fps);
  assert.equal(clipSourceSecondsAt(clip, 0, px, fps, width), 0);
});

test('ffmpeg last thumbnail stays before EOF so the last tile is not a black buffer', () => {
  assert.equal(lastPictureTime(10), 10 - 1 / 60);
  assert.equal(lastPictureSeconds(10, 30), 10 - 1 / 30);
  const times = thumbnailTimestamps(0, 10, 10, 1, 48);
  assert.ok(times.length > 0);
  assert.ok(times[times.length - 1] < 10);
  assert.ok(times[times.length - 1] >= 10 - 1 / 60 - 1e-9);
});

test('End / exclusive out-point parks on the last painted picture', () => {
  const clip = { startFrame: 100, durationFrames: 40, kind: 'video' };
  assert.equal(lastContentFrame([clip]), 139);
  assert.equal(playheadPaintFrame(140, [clip]), 139);
  assert.equal(playheadPaintFrame(139, [clip]), 139);
  assert.equal(playheadPaintFrame(100, [clip]), 100);
  assert.equal(playheadPaintFrame(200, [clip]), 200);
});

test('a cut keeps the incoming first frame, not the outgoing last', () => {
  const a = { startFrame: 0, durationFrames: 100, kind: 'video' };
  const b = { startFrame: 100, durationFrames: 50, kind: 'video' };
  assert.equal(playheadPaintFrame(100, [a, b]), 100);
  assert.equal(playheadPaintFrame(99, [a, b]), 99);
  assert.equal(lastContentFrame([a, b]), 149);
});
