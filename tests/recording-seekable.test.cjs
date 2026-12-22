/**
 * A recording must be seekable in the viewport as soon as it lands.
 *
 * Both halves of this were a real defect: a 44-minute 4K screen take showed
 * blocky colour smear instead of a picture when scrubbed. The take itself was
 * intact - the exact frame under the playhead decoded clean with ffmpeg. Two
 * things put the garbage on screen:
 *   1. Chromium spaced the take's keyframes 20-23s apart, so showing any frame
 *      meant rebuilding it from the keyframe before, ~600 frames of 4K.
 *   2. Unlike imported media, a finished take was never proxied, so the
 *      viewport was decoding that raw file.
 *
 * Run: node tests/recording-seekable.test.cjs
 */
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { test } = require('node:test');

const root = path.join(__dirname, '..');
const recorder = fs.readFileSync(path.join(root, 'src/media/recorderController.ts'), 'utf8');
const app = fs.readFileSync(path.join(root, 'src/App.tsx'), 'utf8');

test('the recorder forces keyframes at least every 2 seconds', () => {
  const opts = recorder.slice(recorder.indexOf('new MediaRecorder('));
  const block = opts.slice(0, opts.indexOf('});') + 3);
  assert.ok(
    /videoKeyFrameIntervalDuration:/.test(block),
    'MediaRecorder must ask for a keyframe interval; without it Chromium spaces keyframes by scene change, which on screen content is tens of seconds',
  );
  const ms = /const RECORD_KEYFRAME_MS = (\d+);/.exec(recorder);
  assert.ok(ms, 'the interval must be a named constant, not a literal in the options');
  assert.ok(
    Number(ms[1]) > 0 && Number(ms[1]) <= 2000,
    `keyframe interval must be 2000ms or tighter, got ${ms && ms[1]}`,
  );
});

test('a finished take is proxied straight away, like imported media', () => {
  assert.ok(
    /const proxyRecordedTake = useCallback\(/.test(app),
    'there must be a dedicated path that proxies a saved take',
  );
  assert.ok(
    /void proxyRecordedTake\(assetId, res\.path, res\.name\)/.test(app),
    'adoptRecording must kick off the proxy for the take it just placed',
  );
  // It must proxy the real capture on disk, not the asset's display url.
  const body = app.slice(app.indexOf('const proxyRecordedTake'));
  const fn = body.slice(0, body.indexOf('}, [updateAsset]);'));
  assert.ok(/makeProxy\(filePath,/.test(fn), 'proxy must be built from the capture file path');
  assert.ok(/height: previewHeightRef\.current/.test(fn), 'proxy height must follow the chosen preview height');
  assert.ok(/updateAsset\(assetId, \{ url: proxy\.proxyUrl \}\)/.test(fn), 'a built proxy must be adopted as the asset url');
  assert.ok(/skipped/.test(fn), 'a source the builder declines must not overwrite the url');
});

test('a take that cannot be proxied still lands, and says so once', () => {
  const body = app.slice(app.indexOf('const proxyRecordedTake'));
  const fn = body.slice(0, body.indexOf('}, [updateAsset]);'));
  assert.ok(/catch \{/.test(fn), 'a failed proxy must not reject into the recording path');
  assert.ok(
    /ffmpeg not found/i.test(fn),
    'a missing ffmpeg is reported by the import path already - do not toast it again per take',
  );
});
