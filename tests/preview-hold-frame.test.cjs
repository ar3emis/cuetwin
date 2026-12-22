const test = require('node:test');
const assert = require('node:assert/strict');
const { buildSync } = require('esbuild');
const path = require('node:path');
const Module = require('node:module');
const bundled = buildSync({
  entryPoints: [path.join(__dirname, '../src/media/previewPresenting.ts')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  write: false,
});
const compiled = new Module(path.join(__dirname, 'preview-hold-frame.cjs'), module);
compiled.filename = path.join(__dirname, 'preview-hold-frame.cjs');
compiled._compile(bundled.outputFiles[0].text, compiled.filename);
const { shouldClearHoldFrame } = compiled.exports;

test('empty playhead clears the leftover picture', () => {
  assert.equal(
    shouldClearHoldFrame({
      prevClipIds: ['clip-a'],
      nextClipIds: [],
    }),
    true,
  );
});

test('switching to a different section clears the leftover picture', () => {
  assert.equal(
    shouldClearHoldFrame({
      prevClipIds: ['clip-a'],
      nextClipIds: ['clip-b'],
    }),
    true,
  );
});

test('a cut on the same sequence keeps the hold frame', () => {
  assert.equal(
    shouldClearHoldFrame({
      prevClipIds: ['clip-a', 'clip-b'],
      nextClipIds: ['clip-a', 'clip-b'],
    }),
    false,
  );
});

test('first picture on an empty canvas does not need a clear', () => {
  assert.equal(
    shouldClearHoldFrame({
      prevClipIds: [],
      nextClipIds: ['clip-a'],
    }),
    false,
  );
});

test('a gap on the same sequence keeps the hold frame', () => {
  assert.equal(
    shouldClearHoldFrame({
      prevClipIds: ['clip-a', 'clip-b'],
      nextClipIds: ['clip-a', 'clip-b'],
    }),
    false,
  );
});
