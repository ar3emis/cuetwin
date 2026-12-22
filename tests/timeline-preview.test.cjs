const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');
const { buildSync } = require('esbuild');

const bundled = buildSync({
  entryPoints: [path.join(__dirname, '../src/media/timelinePreview.ts')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  write: false,
});
const compiled = new Module(path.join(__dirname, 'timeline-preview.cjs'), module);
compiled.filename = path.join(__dirname, 'timeline-preview.cjs');
compiled.paths = module.paths;
compiled._compile(bundled.outputFiles[0].text, compiled.filename);
const { primeFilmstrip, nearestFilmstripUrl, invalidatePreview, requestWaveform } = compiled.exports;

test('filmstrip lookup picks the closest tile inside the clip trim', async () => {
  global.window = {
    cuetwin: {
      thumbnailStrip: async () => ({
        ok: true,
        aspect: 16 / 9,
        thumbs: [
          { seconds: 0, url: 'zero' },
          { seconds: 10, url: 'ten' },
          { seconds: 20, url: 'twenty' },
        ],
      }),
    },
  };
  const path = 'fixture.mp4';
  primeFilmstrip({ id: 'fixture', path, kind: 'video' }, { startSeconds: 0, endSeconds: 30 });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(nearestFilmstripUrl(path, 5, { minSeconds: 12, maxSeconds: 25, maxDriftSeconds: 30 }), 'twenty');
  assert.equal(nearestFilmstripUrl(path, 18, { minSeconds: 0, maxSeconds: 10, maxDriftSeconds: 30 }), 'ten');
  assert.equal(nearestFilmstripUrl(path, 5, { minSeconds: 0, maxSeconds: 25 }), null);
  invalidatePreview();
});

test('waveforms start even while both video thumbnail slots are occupied', async () => {
  invalidatePreview();
  const finishThumbnails = [];
  let audioCalls = 0;
  global.window = { cuetwin: {
    thumbnailStrip: () => new Promise((resolve) => finishThumbnails.push(resolve)),
    waveform: async () => { audioCalls++; return { ok: true, durationSeconds: 1, peaks: [0.2, 1] }; },
  } };
  for (const id of ['one', 'two']) primeFilmstrip({ id, path: id, kind: 'video' }, { startSeconds: 0, endSeconds: 1 });
  assert.equal(finishThumbnails.length, 2);
  requestWaveform({ id: 'voice', path: 'voice.wav', kind: 'audio' }, true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(audioCalls, 1);
  finishThumbnails.forEach((resolve) => resolve({ ok: true, thumbs: [{ seconds: 0, url: 'frame' }] }));
  await new Promise((resolve) => setImmediate(resolve));
  invalidatePreview();
});

test('a transient waveform failure retries and caches the recovered result', async (t) => {
  invalidatePreview();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let calls = 0;
  global.window = { cuetwin: { waveform: async () => ++calls === 1
    ? { ok: false, error: 'temporary decode failure' }
    : { ok: true, durationSeconds: 1, peaks: [0.5, 1] } } };
  const asset = { id: 'retry', path: 'retry.wav', kind: 'audio' };
  requestWaveform(asset, true);
  await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(1500);
  await new Promise((resolve) => setImmediate(resolve));
  requestWaveform(asset, true);
  t.mock.timers.tick(10000);
  assert.equal(calls, 2);
  invalidatePreview();
});
