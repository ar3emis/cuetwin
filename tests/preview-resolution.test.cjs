const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { transformSync } = require('esbuild');
const m = { exports: {} };
new Function('module', 'exports', transformSync(fs.readFileSync('src/media/previewResolution.ts', 'utf8'), { loader: 'ts', format: 'cjs' }).code)(m, m.exports);
const { previewResolutionSize: size, previewResolutionLabel: label } = m.exports;
const wh = (r) => `${r.width}x${r.height}`;

test('Auto renders a 4K project at 720p', () => {
  assert.equal(wh(size(3840, 2160, 'auto')), '1280x720');
});
test('Auto keeps aspect for portrait / square / 21:9 (720 short edge)', () => {
  assert.equal(wh(size(2160, 3840, 'auto')), '720x1280');
  assert.equal(wh(size(2160, 2160, 'auto')), '720x720');
  assert.equal(wh(size(1920, 1080, 'auto')), '1280x720');
});
test('Auto never upscales past the project', () => {
  assert.equal(wh(size(1280, 720, 'auto')), '1280x720');
  assert.equal(wh(size(640, 360, 'auto')), '640x360');
});
test('manual modes keep working: Full is the old 1920 cap, Half / Quarter scale it', () => {
  assert.equal(wh(size(3840, 2160, 'full')), '1920x1080');
  assert.equal(wh(size(3840, 2160, 'half')), '960x540');
  assert.equal(wh(size(3840, 2160, 'quarter')), '480x270');
  assert.equal(wh(size(1280, 720, 'full')), '1280x720');
});
test('badge text names the project size only when it differs', () => {
  assert.equal(label({ width: 1280, height: 720 }, { width: 3840, height: 2160 }, 'auto'), '1280x720 Auto (4K project)');
  assert.equal(label({ width: 1280, height: 720 }, { width: 1280, height: 720 }, 'auto'), '1280x720 Auto');
});
