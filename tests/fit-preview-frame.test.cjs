const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { transformSync } = require('esbuild');
const m = { exports: {} };
new Function(
  'module',
  'exports',
  transformSync(fs.readFileSync('src/media/fitPreviewFrame.ts', 'utf8'), { loader: 'ts', format: 'cjs' }).code,
)(m, m.exports);
const { fitPreviewFrame, previewCompositionSize } = m.exports;

test('16:9 fills a wide stage using the full height', () => {
  const r = fitPreviewFrame(1600, 500, 16 / 9);
  assert.equal(r.height, 500);
  assert.equal(r.width, Math.round(500 * (16 / 9)));
});

test('16:9 fills a tall stage using the full width', () => {
  const r = fitPreviewFrame(800, 900, 16 / 9);
  assert.equal(r.width, 800);
  assert.equal(r.height, Math.round(800 / (16 / 9)));
});

test('does not cap a large pane at 1400px', () => {
  const r = fitPreviewFrame(1800, 1012, 16 / 9);
  assert.ok(r.width > 1400);
  assert.equal(r.height, 1012);
});

test('4K composition is previewed at 1080p-long-edge', () => {
  assert.deepEqual(previewCompositionSize(3840, 2160), { width: 1920, height: 1080 });
});
