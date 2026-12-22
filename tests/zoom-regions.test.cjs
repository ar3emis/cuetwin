// Zoom regions + keyframe easing: model, preview/export parity, store actions,
// cursor auto zoom and the cursor sampler.
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');
const { buildSync } = require('esbuild');
const keys = require('../electron/transformKeys.cjs');
const cursorTrack = require('../electron/cursorTrack.cjs');

function load(contents, name) {
  const out = buildSync({ stdin: { contents, resolveDir: path.join(__dirname, '..') }, bundle: true, platform: 'node', format: 'cjs', write: false });
  const mod = new Module(path.join(__dirname, name), module);
  mod.filename = path.join(__dirname, name);
  mod._compile(out.outputFiles[0].text, mod.filename);
  return mod.exports;
}
const lib = load(`export * from './src/edit/zoomRegions';
  export { sampleTransformAt } from './src/edit/transformKeyframes';
  export { easeProgress } from './src/edit/easing';
  export { useProjectStore } from './src/store/projectStore';`, 'zoom-regions-lib.cjs');
const { sampleTransformAt, easeProgress, applyZoomRegion, zoomRegionsOf, removeZoomRegion, autoZoomFromCursor, zoomFraming, useProjectStore: store } = lib;

/** Evaluate generated ffmpeg expressions in JS (if/lte/gte/lt/pow + arithmetic). */
function evalExpr(expr, variable, value) {
  const js = expr.replace(/\bif\(/g, 'IF(').replace(/\blte\(/g, 'LTE(').replace(/\bgte\(/g, 'GTE(').replace(/\blt\(/g, 'LT(').replace(/\bpow\(/g, 'Math.pow(').split(variable).join('X');
  return new Function('IF', 'LTE', 'GTE', 'LT', 'X', `return ${js};`)((c, a, b) => (c ? a : b), (a, b) => (a <= b ? 1 : 0), (a, b) => (a >= b ? 1 : 0), (a, b) => (a < b ? 1 : 0), value);
}

test('easing curves: endpoints, monotonic, preview == export formulas', () => {
  for (const kind of ['linear', 'in', 'out', 'in-out', undefined]) {
    assert.equal(easeProgress(kind, 0), 0);
    assert.equal(easeProgress(kind, 1), 1);
    let prev = -1;
    for (let u = 0; u <= 1.0001; u += 0.05) {
      const a = easeProgress(kind, u);
      assert.ok(a >= prev - 1e-12, `${kind} monotonic`);
      prev = a;
      assert.ok(Math.abs(a - keys.easeProgress(kind, u)) < 1e-12);
    }
  }
  assert.ok(easeProgress('in', 0.5) < 0.5 && easeProgress('out', 0.5) > 0.5 && Math.abs(easeProgress('in-out', 0.5) - 0.5) < 1e-12);
});

test('eased keys: preview sampling, renderer sampling and the ffmpeg expression agree', () => {
  let seed = 7;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  const eases = ['linear', 'in', 'out', 'in-out', undefined];
  for (let i = 0; i < 300; i++) {
    const ks = [];
    for (let j = 0; j < 1 + Math.floor(rnd() * 5); j++) {
      const k = { at: Math.round(rnd() * 90), ease: eases[Math.floor(rnd() * eases.length)] };
      for (const p of ['scale', 'posX', 'posY']) if (rnd() < 0.7) k[p] = p === 'scale' ? 0.5 + rnd() * 3 : rnd() - 0.5;
      ks.push(k);
    }
    const clip = { id: 'c', durationFrames: 90, keyframes: ks };
    const { plan } = keys.transformPlan({ ...clip, keyframes: keys.keysToExport(ks, 1) });
    for (const f of [0, 3, 10.5, 22, 45, 61, 77.25, 90]) {
      const a = sampleTransformAt(clip, f);
      const b = keys.sampleTransform({ ...clip, keyframes: keys.keysToExport(ks, 1) }, f);
      for (const p of ['scale', 'posX', 'posY']) {
        assert.ok(Math.abs(a[p] - b[p]) < 1e-9, `${p}@${f} preview ${a[p]} vs renderer ${b[p]}`);
        const e = evalExpr(keys.channelExpression(plan[p], 'n'), 'n', f);
        assert.ok(Math.abs(e - a[p]) < 1e-5, `${p}@${f} expr ${e} vs ${a[p]}`);
      }
    }
  }
});

const clip = (extra = {}) => ({ id: 'v', kind: 'video', trackId: 'v1', name: 'v', startFrame: 100, durationFrames: 300, trimBefore: 0, volume: 1, ...extra });

test('a region writes four eased keys that frame the target and round-trip', () => {
  const c = clip();
  const region = { id: 'z1', start: 30, end: 150, zoom: 2, x: 0.7, y: 0.4, easeIn: 12, easeOut: 18, ease: 'in-out' };
  const k = applyZoomRegion(c, region);
  assert.equal(k.length, 4);
  const withZoom = { ...c, keyframes: k };
  const [r] = zoomRegionsOf(withZoom);
  assert.deepEqual(r, region);
  // Before and after: untouched. Hold: target centred.
  { const s = sampleTransformAt(withZoom, 10); assert.deepEqual({ scale: s.scale, posX: s.posX, posY: s.posY }, { scale: 1, posX: 0, posY: 0 }); }
  { const s = sampleTransformAt(withZoom, 200); assert.deepEqual({ scale: s.scale, posX: s.posX, posY: s.posY }, { scale: 1, posX: 0, posY: 0 }); }
  const hold = sampleTransformAt(withZoom, 80);
  assert.equal(hold.scale, 2);
  assert.ok(Math.abs(hold.posX - -0.4) < 1e-9 && Math.abs(hold.posY - 0.2) < 1e-9);
  // Target point maps to the frame centre: (f - pos)/s = p, f = 0 -> p = -pos/s = target offset.
  assert.ok(Math.abs(-hold.posX / hold.scale - 0.2) < 1e-9);
  // Eased ramp: halfway through the ease-in is exactly halfway (in-out symmetric), a quarter is less than a quarter.
  assert.ok(Math.abs(sampleTransformAt(withZoom, 36).scale - 1.5) < 1e-9);
  assert.ok(sampleTransformAt(withZoom, 33).scale < 1.25);
  assert.equal(removeZoomRegion(withZoom, 'z1'), undefined);
});

test('framing never exposes the frame edge', () => {
  for (const [x, y] of [[0, 0], [1, 1], [0.02, 0.98], [0.5, 0.5]]) {
    for (const z of [1.05, 1.5, 2, 4]) {
      const f = zoomFraming({ scale: 1, posX: 0, posY: 0 }, z, x, y);
      assert.ok(Math.abs(f.posX) <= (f.scale - 1) / 2 + 1e-12 && Math.abs(f.posY) <= (f.scale - 1) / 2 + 1e-12);
    }
  }
});

test('region on a clip with its own motion returns to that motion and owns its span', () => {
  const c = clip({ keyframes: [{ at: 0, scale: 1.1 }, { at: 100, scale: 1.3 }, { at: 300, scale: 1.5 }] });
  const k = applyZoomRegion(c, { id: 'z', start: 60, end: 160, zoom: 2, x: 0.5, y: 0.5, easeIn: 10, easeOut: 10, ease: 'in-out' });
  assert.ok(!k.some((kk) => !kk.zoomId && kk.at > 60 && kk.at < 160), 'inner manual key removed');
  const withZoom = { ...c, keyframes: k };
  const base = (f) => sampleTransformAt({ ...c, keyframes: [{ at: 0, scale: 1.1 }, { at: 300, scale: 1.5 }] }, f).scale;
  assert.ok(Math.abs(sampleTransformAt(withZoom, 160).scale - sampleTransformAt(c, 160).scale) < 1e-9);
  assert.ok(Math.abs(sampleTransformAt(withZoom, 60).scale - sampleTransformAt(c, 60).scale) < 1e-9);
  assert.ok(sampleTransformAt(withZoom, 100).scale > 2 * base(60) - 1e-9);
});

test('store: add at playhead, coalesced edits, remove, undo', () => {
  store.setState({ clips: [clip()], playhead: 160, past: [], future: [], selectedClipId: 'v', settings: { ...store.getState().settings, fps: 30 } });
  const res = store.getState().addZoomRegion('v');
  assert.equal(res.ok, true);
  let [r] = zoomRegionsOf(store.getState().clips[0]);
  assert.equal(r.start, 60);
  assert.equal(r.end, 60 + 75);
  const pastAfterAdd = store.getState().past.length;
  store.getState().updateZoomRegion('v', { ...r, zoom: 2.5 });
  store.getState().updateZoomRegion('v', { ...r, zoom: 3 });
  assert.equal(store.getState().past.length, pastAfterAdd + 1, 'slider drags coalesce');
  [r] = zoomRegionsOf(store.getState().clips[0]);
  assert.equal(r.zoom, 3);
  // A second add at the same playhead steps past the first region.
  const second = store.getState().addZoomRegion('v');
  assert.equal(second.ok, true);
  assert.equal(zoomRegionsOf(store.getState().clips[0]).length, 2);
  assert.ok(zoomRegionsOf(store.getState().clips[0])[1].start >= r.end);
  store.getState().removeZoomRegion('v', r.id);
  assert.equal(zoomRegionsOf(store.getState().clips[0]).length, 1);
  store.getState().undo();
  assert.equal(zoomRegionsOf(store.getState().clips[0]).length, 2);
  assert.equal(store.getState().addZoomRegion('missing').ok, false);
});

test('auto zoom from cursor: zooms where the cursor settles, mapped through trim and speed', () => {
  const samples = [];
  const at = (t, x, y) => samples.push([t, x, y]);
  // 0-1 s travel, 1-3 s dwell at (0.8, 0.3), 3-4 s travel, 4-6.5 s dwell at (0.2, 0.7), then wander.
  for (let t = 0; t < 1; t += 0.05) at(t, 0.1 + t * 0.7, 0.9 - t * 0.6);
  for (let t = 1; t < 3; t += 0.05) at(t, 0.8 + Math.sin(t * 9) * 0.01, 0.3 + Math.cos(t * 7) * 0.01);
  for (let t = 3; t < 4; t += 0.05) at(t, 0.8 - (t - 3) * 0.6, 0.3 + (t - 3) * 0.4);
  for (let t = 4; t < 6.5; t += 0.05) at(t, 0.2, 0.7);
  for (let t = 6.5; t < 8; t += 0.05) at(t, Math.random(), Math.random());
  const regions = autoZoomFromCursor(samples, { durationFrames: 240, trimBefore: 0, playbackRate: 1 }, { fps: 30 });
  assert.equal(regions.length, 2);
  assert.ok(Math.abs(regions[0].x - 0.8) < 0.02 && Math.abs(regions[0].y - 0.3) < 0.02);
  assert.ok(Math.abs(regions[1].x - 0.2) < 0.02 && Math.abs(regions[1].y - 0.7) < 0.02);
  assert.ok(regions[0].start <= 30 && regions[0].end >= 88 && regions[0].end <= regions[1].start);
  // Trimmed 1 s in at 2x speed: source 4 s -> local (120 - 30) / 2 = 45.
  const trimmed = autoZoomFromCursor(samples, { durationFrames: 120, trimBefore: 30, playbackRate: 2 }, { fps: 30 });
  const second = trimmed.find((r) => Math.abs(r.x - 0.2) < 0.02);
  assert.ok(second && Math.abs(second.start - Math.round((4 - 0.45) * 30 - 30) / 2) <= 1, JSON.stringify(trimmed));
});

test('cursor sampler: normalised to the monitor, footage clock skips pauses, idle cursor is cheap', () => {
  let clock = 1000;
  let point = { x: 1920 + 480, y: 270 };
  let fire;
  const sampler = cursorTrack.createCursorSampler({
    getPoint: () => point, bounds: { x: 1920, y: 0, width: 1920, height: 1080 }, now: () => clock,
    setIntervalFn: (fn) => { fire = fn; return 1; }, clearIntervalFn: () => {},
  });
  const step = (ms) => { clock += ms; fire(); };
  step(33); step(33); // idle - no new samples
  point = { x: 1920 + 960, y: 540 }; step(33);
  sampler.setPaused(true); clock += 5000; fire(); sampler.setPaused(false);
  point = { x: 1920 + 1440, y: 810 }; step(100);
  const track = sampler.stop();
  assert.deepEqual(track.samples.map((s) => [s[1], s[2]]), [[0.25, 0.25], [0.5, 0.5], [0.75, 0.75]]);
  assert.equal(track.samples[2][0], 0.199, 'pause excluded from footage time');
  assert.equal(cursorTrack.createCursorSampler({ getPoint: () => point, bounds: null }), null);
  const displays = [{ id: 11, bounds: { x: 0, y: 0, width: 100, height: 100 } }, { id: 22, bounds: { x: 100, y: 0, width: 100, height: 100 } }];
  assert.equal(cursorTrack.boundsForSource('screen:1:0', new Map([['screen:1:0', '22']]), displays, displays[0]).x, 100);
  assert.equal(cursorTrack.boundsForSource('window:5:0', new Map(), displays, displays[0]), null);
  assert.equal(cursorTrack.sidecarPath('C:/r/take.webm'), 'C:/r/take.webm.cursor.json');
});

test('cursor track round-trips through the sidecar', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const media = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cur-')), 'take.webm');
  assert.deepEqual(await cursorTrack.readTrack(media), { ok: true, track: null });
  assert.equal(cursorTrack.writeTrack(media, { version: 1, width: 10, height: 10, samples: [[0, 0.1, 0.2], [1, 0.3, 0.4], ['x', 1, 1]] }), true);
  const res = await cursorTrack.readTrack(media);
  assert.deepEqual(res.track.samples, [[0, 0.1, 0.2], [1, 0.3, 0.4]]);
});
