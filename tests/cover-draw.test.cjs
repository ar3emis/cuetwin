const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { transformSync } = require('esbuild');
const m = { exports: {} };
new Function(
  'module',
  'exports',
  transformSync(fs.readFileSync('src/media/coverDraw.ts', 'utf8'), { loader: 'ts', format: 'cjs' }).code,
)(m, m.exports);
const { coverDrawRect } = m.exports;

test('matching 16:9 fills the 16:9 frame with no bars', () => {
  assert.deepEqual(coverDrawRect(1920, 1080, 1920, 1080), { x: 0, y: 0, w: 1920, h: 1080 });
});

test('a slightly taller capture crops top and bottom instead of pillarboxing', () => {
  const r = coverDrawRect(1920, 1200, 1920, 1080);
  assert.equal(r.x, 0);
  assert.equal(r.w, 1920);
  assert.ok(r.y < 0);
  assert.ok(r.h > 1080);
});

test('a too-wide destination does not leave side bars', () => {
  const r = coverDrawRect(1920, 1080, 2400, 1080);
  assert.equal(r.x, 0);
  assert.equal(r.w, 2400);
  assert.ok(r.y < 0);
});
