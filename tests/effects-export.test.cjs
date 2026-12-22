/**
 * Every filter, video effect and mask shape must survive a real ffmpeg run -
 * a filter string ffmpeg rejects only shows up as a failed export, long after
 * the preview looked fine. Each case renders a few frames of a test pattern
 * through the same buildFrameFilters() the exporter uses.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { buildSync } = require('esbuild');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { buildFrameFilters, effectFilters, maskGraph } = require('../electron/render.cjs');

const out = buildSync({ entryPoints: ['src/effects/catalog.ts'], bundle: true, write: false, platform: 'node', format: 'cjs' });
const m = { exports: {} };
new Function('module', 'exports', 'require', out.outputFiles[0].text)(m, m.exports, require);
const { FILTERS, VFX, exportEffectFilters } = m.exports;

function ffmpegBin() {
  try { execFileSync('ffmpeg', ['-hide_banner', '-version'], { stdio: 'ignore' }); return 'ffmpeg'; } catch { return null; }
}
const ffmpeg = ffmpegBin();

function render(clip, { width = 640, height = 360 } = {}) {
  const chain = buildFrameFilters(clip, width, height, 30).join(',');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cuetwin-fx-'));
  const target = path.join(dir, 'out.png');
  try {
    execFileSync(ffmpeg, ['-hide_banner', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30',
      '-frames:v', '3', '-vf', chain, '-update', '1', '-pix_fmt', 'rgb24', target], { stdio: 'pipe' });
    return fs.statSync(target).size;
  } catch (error) {
    throw new Error(`${String(error.stderr || error.message).trim().split('\n').slice(-3).join(' | ')}\nchain: ${chain}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('every filter and video effect runs through the export chain', { skip: !ffmpeg }, () => {
  for (const spec of [...FILTERS, ...VFX]) {
    const clip = { effects: [{ id: spec.id, amount: spec.defaultAmount }] };
    const filters = exportEffectFilters(clip);
    assert.ok(filters.length > 0, `${spec.id} produced no ffmpeg filters`);
    assert.ok(render({ effectFilters: filters }) > 0, spec.id);
    // The transformed branch places effects differently; it must work too.
    assert.ok(render({ effectFilters: filters, scale: 0.6, posX: 0.1, posY: -0.05 }) > 0, `${spec.id} scaled`);
  }
});

test('a stack of every effect at once still renders', { skip: !ffmpeg }, () => {
  const clip = { effects: [{ id: 'cinematic', amount: 1 }, ...VFX.map((v) => ({ id: v.id, amount: 1 }))] };
  assert.ok(render({ effectFilters: exportEffectFilters(clip) }) > 0);
});

test('masks: both shapes, inverted, feathered, hidden or blurred outside', { skip: !ffmpeg }, () => {
  const base = { x: 0.1, y: -0.05, width: 0.5, height: 0.6, rotation: 20, radius: 0.2, feather: 0.02, opacity: 1, invert: false, outside: 'hide', blur: 0.02 };
  for (const shape of ['rectangle', 'circle']) {
    for (const invert of [false, true]) {
      for (const outside of ['hide', 'blur']) {
        const mask = { ...base, shape, invert, outside };
        assert.ok(render({ mask }) > 0, JSON.stringify(mask));
        assert.ok(render({ mask, scale: 0.7, posX: -0.1 }) > 0, `scaled ${JSON.stringify(mask)}`);
      }
    }
  }
  assert.ok(render({ mask: { ...base, shape: 'circle', feather: 0 }, effectFilters: exportEffectFilters({ effects: [{ id: 'bw', amount: 1 }] }) }) > 0);
});

/** One RGB pixel of a render of a flat grey card with a white square. */
function pixelsOf(clip, points) {
  const chain = buildFrameFilters(clip, 320, 180, 30).join(',');
  const raw = execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi',
    '-i', 'color=c=0x808080:s=320x180,drawbox=x=150:y=80:w=20:h=20:color=white:t=fill',
    '-frames:v', '1', '-vf', chain, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { maxBuffer: 1 << 24 });
  return points.map(([x, y]) => Array.from(raw.subarray((y * 320 + x) * 3, (y * 320 + x) * 3 + 3)));
}

test('sharpen leaves flat areas alone (ffmpeg kernels are whole numbers only)', { skip: !ffmpeg }, () => {
  // A fractional kernel used to be truncated to a bare x3, turning grey white.
  const [flat] = pixelsOf({ effectFilters: exportEffectFilters({ effects: [{ id: 'sharpen', amount: 0.5 }] }) }, [[40, 40]]);
  for (const c of flat) assert.ok(Math.abs(c - 128) <= 2, `flat grey stayed grey, got ${flat}`);
});

test('a hidden mask outside is black and the inside untouched', { skip: !ffmpeg }, () => {
  // A filter that cannot run on planar RGB once moved the whole merge to YUV,
  // where the mask only reached brightness and the outside showed through.
  const mask = { shape: 'rectangle', x: 0, y: 0, width: 0.4, height: 0.4, rotation: 0, radius: 0, feather: 0, opacity: 1, invert: false, outside: 'hide', blur: 0.02 };
  const [outside, inside] = pixelsOf({ mask }, [[10, 10], [160, 90]]);
  assert.deepEqual(outside, [0, 0, 0]);
  for (const c of inside) assert.ok(c >= 250, `inside kept the white square, got ${inside}`);
  const [inverted] = pixelsOf({ mask: { ...mask, invert: true } }, [[160, 90]]);
  assert.deepEqual(inverted, [0, 0, 0]);
  const [half] = pixelsOf({ mask: { ...mask, opacity: 0.5 } }, [[10, 10]]);
  for (const c of half) assert.ok(Math.abs(c - 64) <= 2, `half opacity halves the outside, got ${half}`);
});

test('export refuses anything that is not one known filter', () => {
  assert.throws(() => effectFilters(['movie=C\\:/secret.mp4'], 100), /unknown effect filter/);
  assert.throws(() => effectFilters(['gblur=sigma=2,movie=x'], 100), /unknown effect filter/);
  assert.throws(() => effectFilters(['gblur=sigma=2[a];[a]null'], 100), /unknown effect filter/);
  assert.deepEqual(effectFilters(['gblur=sigma={W:0.01}', 'rgbashift=rh=-{Wi:0.005}:bh={Wi:0.005}'], 1920),
    ['gblur=sigma=19.200', 'rgbashift=rh=-10:bh=10']);
});

test('a mask with no shape adds nothing, and unknown shapes are ignored', () => {
  assert.deepEqual(maskGraph(undefined, 100), []);
  assert.deepEqual(maskGraph({ shape: 'heart' }, 100), []);
});
