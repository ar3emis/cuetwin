// Transform keyframes: export maths mirrors the preview, the export payload
// carries keys, base (static) values stay put, and edits that re-base a clip
// (split, freeze, compound flattening) keep the motion where it was.
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');
const { buildSync } = require('esbuild');
const keys = require('../electron/transformKeys.cjs');
const { buildFrameFilters } = require('../electron/render.cjs');

function load(contents, name) {
  const out = buildSync({ stdin: { contents, resolveDir: path.join(__dirname, '..') }, bundle: true, platform: 'node', format: 'cjs', write: false });
  const mod = new Module(path.join(__dirname, name), module);
  mod.filename = path.join(__dirname, name);
  mod._compile(out.outputFiles[0].text, mod.filename);
  return mod.exports;
}
const lib = load(`export * from './src/edit/transformKeyframes';
  export { timelineExportPayload } from './src/media/timelineExport';
  export { useProjectStore, flattenCompounds, resetSequenceHistoryForTests } from './src/store/projectStore';`, 'transform-keyframes-lib.cjs');
const { sampleTransformAt, timelineExportPayload, useProjectStore: store, flattenCompounds } = lib;

// Deterministic PRNG so failures reproduce.
let seed = 12345;
const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
const pick = (a) => a[Math.floor(rnd() * a.length)];
function randomClip() {
  const n = Math.floor(rnd() * 5);
  const ks = [];
  for (let i = 0; i < n; i++) {
    const k = { at: pick([0, 5, 10, 10, 30, 47.5, 60, 90]) };
    for (const p of ['scale', 'posX', 'posY']) if (rnd() < 0.6) k[p] = p === 'scale' ? 0.2 + rnd() * 3 : rnd() - 0.5;
    ks.push(k);
  }
  const clip = { id: 'c', durationFrames: 90, keyframes: ks };
  if (rnd() < 0.5) clip.scale = 0.5 + rnd();
  if (rnd() < 0.5) clip.posX = rnd() - 0.5;
  return clip;
}
/** Evaluate a generated ffmpeg expression in JS (if / lte / arithmetic only). */
function evalExpr(expr, variable, value) {
  const js = expr.replace(/\bif\(/g, 'IF(').replace(/\blte\(/g, 'LTE(').replace(/\bgte\(/g, 'GTE(').split(variable).join('X');
  return new Function('IF', 'LTE', 'GTE', 'X', `return ${js};`)((c, a, b) => (c ? a : b), (a, b) => (a <= b ? 1 : 0), (a, b) => (a >= b ? 1 : 0), value);
}

test('renderer sampling matches the preview sampleTransformAt on random clips', () => {
  for (let i = 0; i < 400; i++) {
    const clip = randomClip();
    for (const f of [0, 1, 4.5, 10, 29, 47.5, 61, 89, 200]) {
      const a = sampleTransformAt(clip, f);
      const b = keys.sampleTransform(clip, f);
      for (const p of ['scale', 'posX', 'posY']) assert.ok(Math.abs(a[p] - b[p]) < 1e-9, `${p} at ${f}: ${a[p]} vs ${b[p]} ${JSON.stringify(clip)}`);
    }
  }
});

test('the per-frame ffmpeg expression evaluates to the same curve', () => {
  for (let i = 0; i < 300; i++) {
    const clip = randomClip();
    const { plan } = keys.transformPlan(clip);
    for (const p of ['scale', 'posX', 'posY']) {
      const expr = keys.channelExpression(plan[p], 't*60');
      for (const f of [0, 3, 10, 22.25, 47.5, 60, 75, 120]) {
        const want = sampleTransformAt(clip, f)[p];
        const got = evalExpr(expr, 't*60', f);
        assert.ok(Math.abs(want - got) < 1e-5, `${p}@${f}: ${want} vs ${got} (${expr})`);
      }
    }
  }
});

test('frame filters: static clips unchanged, keyed-but-constant uses the key, moving clips get a per-frame chain', () => {
  const plain = buildFrameFilters({ scale: 1.5, posX: 0.1 }, 1920, 1080, 60);
  assert.ok(!plain.join(',').includes('eval=frame'), 'no per-frame work for a fixed transform');
  // Footage fills its box (object-fit: cover, as the preview), stills fit inside it.
  assert.deepEqual(plain.slice(0, 2), ['scale=2880:1620:force_original_aspect_ratio=increase', 'crop=2880:1620']);
  assert.equal(buildFrameFilters({ still: true, scale: 1.5 }, 1920, 1080, 60)[0], 'scale=2880:1620:force_original_aspect_ratio=decrease');
  assert.deepEqual(buildFrameFilters({}, 1920, 1080, 60).slice(0, 2), ['scale=1920:1080:force_original_aspect_ratio=increase', 'crop=1920:1080']);
  // One key: the preview shows the key's value, never the static field.
  const oneKey = buildFrameFilters({ scale: 1, keyframes: [{ at: 12, scale: 2 }] }, 1920, 1080, 60);
  assert.equal(oneKey[0], 'scale=3840:2160:force_original_aspect_ratio=increase');
  const moving = buildFrameFilters({ keyframes: [{ at: 0, scale: 1 }, { at: 60, scale: 2, posX: 0.25 }] }, 1920, 1080, 60).join(',');
  assert.match(moving, /scale=w='max\(2,trunc\(iw\*\(if\(lte\(\(t\*60\)/);
  assert.match(moving, /color=c=black:s=1920x1080:r=60\[kfbg\]/);
  assert.match(moving, /overlay=x='\(W-w\)\/2\+\(/);
  assert.match(moving, /eval=frame:shortest=1/);
  // A transition window that starts 15 frames before the clip samples at local -15..
  const windowed = buildFrameFilters({ keyOffset: -15, keyframes: [{ at: 0, posX: 0 }, { at: 30, posX: 0.5 }] }, 640, 360, 30).join(',');
  assert.ok(windowed.includes('t*30+-15.000000'), windowed);
});

test('keysToExport rescales timeline frames to export frames', () => {
  assert.deepEqual(keys.keysToExport([{ at: 30, scale: 2 }, { at: 45, posX: 0.1, bogus: 1 }], 2), [{ at: 60, scale: 2 }, { at: 90, posX: 0.1 }]);
  assert.equal(keys.keysToExport([], 2), undefined);
  assert.equal(keys.keysToExport(undefined, 2), undefined);
});

test('export payload carries keys for video, still and stacked-still clips, never audio', () => {
  const tracks = [{ id: 'v2', kind: 'video' }, { id: 'v1', kind: 'video' }, { id: 'a1', kind: 'audio' }];
  const assets = [{ id: 'v', path: 'C:/m/v.mp4', hasAudio: true, durationFrames: 300 }, { id: 'i', path: 'C:/m/i.png' }, { id: 'a', path: 'C:/m/a.wav' }];
  const k = [{ at: 0, scale: 1 }, { at: 30, scale: 2 }];
  const base = { trimBefore: 0, volume: 1, durationFrames: 60 };
  const out = timelineExportPayload([
    { ...base, id: 'v', name: 'v', kind: 'video', assetId: 'v', trackId: 'v1', startFrame: 0, keyframes: k },
    { ...base, id: 's', name: 's', kind: 'image', assetId: 'i', trackId: 'v1', startFrame: 60, keyframes: k },
    { ...base, id: 'o', name: 'o', kind: 'image', assetId: 'i', trackId: 'v2', startFrame: 0, keyframes: k },
    { ...base, id: 'a', name: 'a', kind: 'audio', assetId: 'a', trackId: 'a1', startFrame: 0, keyframes: k },
  ], assets, tracks, 30);
  assert.deepEqual(out.clips.find((c) => c.id === 'v').keyframes, k);
  assert.deepEqual(out.clips.find((c) => c.id === 's').keyframes, k);
  assert.equal(out.clips.find((c) => c.id === 'a').keyframes, undefined);
  assert.deepEqual(out.imageOverlays[0].keyframes, k);
});

function setup(clips, extra = {}) {
  lib.resetSequenceHistoryForTests?.();
  store.setState({ clips, tracks: [{ id: 'v', kind: 'video' }], selectedClipId: null, selectedClipIds: [], transitions: [], dividers: [],
    relink: false, magnet: false, playhead: 0, past: [], future: [], assets: [],
    sequences: [{ id: 'sequence-root', name: 'Timeline 1', role: 'timeline', tracks: [], clips: [], transitions: [], dividers: [] }], ...extra });
}
const get = (id) => store.getState().clips.find((c) => c.id === id);
const vclip = (extra = {}) => ({ id: 'c', name: 'c', kind: 'video', trackId: 'v', startFrame: 100, durationFrames: 90, trimBefore: 0, volume: 1, ...extra });

test('toggling or editing a keyed channel never rewrites the static base value', () => {
  setup([vclip({ scale: 1.2 })], { playhead: 100 });
  store.getState().toggleTransformKeyframe(['c'], 'scale');           // key 0 @ 1.2
  store.setState({ playhead: 160 });
  store.getState().setClipTransform('c', { scale: 2 });                 // key 60 @ 2 (keyed channel)
  assert.equal(get('c').scale, 1.2, 'editing a keyed channel updates its key, not the base');
  store.setState({ playhead: 130 });
  store.getState().toggleTransformKeyframe(['c'], 'scale');           // key 30 @ sampled 1.6
  assert.equal(get('c').scale, 1.2, 'adding a key mid-ramp keeps the base');
  assert.ok(Math.abs(sampleTransformAt(get('c'), 30).scale - 1.6) < 1e-9);
  // Unkeyed channels still edit the base.
  store.getState().setClipTransform('c', { posX: 0.2 });
  assert.equal(get('c').posX, 0.2);
  assert.ok(!(get('c').keyframes || []).some((k) => typeof k.posX === 'number'));
  // Removing every key returns the channel to its base - predictably.
  for (const at of [0, 30, 60]) store.getState().removeTransformKeyframeAt('c', at);
  assert.equal(get('c').keyframes, undefined);
  assert.equal(sampleTransformAt(get('c'), 45).scale, 1.2);
});

test('reset transform also clears a clip that only has keys', () => {
  setup([vclip({ keyframes: [{ at: 0, scale: 2 }] })]);
  store.getState().resetClipTransform('c');
  assert.equal(get('c').keyframes, undefined);
});

test('split keeps the motion: the right half is re-based onto its own first frame', () => {
  const k = [{ at: 0, scale: 1, posX: 0 }, { at: 60, scale: 2, posX: 0.3 }];
  setup([vclip({ keyframes: k })], { selectedClipId: 'c', selectedClipIds: ['c'], playhead: 140 });
  const original = vclip({ keyframes: k });
  store.getState().splitClipAtPlayhead();
  const [left, right] = store.getState().clips;
  assert.equal(right.startFrame, 140);
  for (const f of [0, 20, 39]) assert.deepEqual(sampleTransformAt(left, f), sampleTransformAt(original, f));
  for (const f of [0, 10, 20, 49]) {
    const a = sampleTransformAt(right, f), b = sampleTransformAt(original, 40 + f);
    for (const p of ['scale', 'posX', 'posY']) assert.ok(Math.abs(a[p] - b[p]) < 1e-9, `right@${f} ${p}`);
  }
});

test('freeze holds the framing of the freeze point and the tail continues the curve', () => {
  const k = [{ at: 0, scale: 1 }, { at: 60, scale: 2 }];
  setup([vclip({ keyframes: k })]);
  store.getState().freezeFrameAt('c', 130);
  const clips = store.getState().clips;
  const still = clips.find((c) => c.freeze);
  const tail = clips.find((c) => !c.freeze && c.startFrame > 130);
  assert.equal(still.keyframes, undefined);
  assert.ok(Math.abs(still.scale - 1.5) < 1e-9);
  assert.ok(Math.abs(sampleTransformAt(tail, 0).scale - 1.5) < 1e-9);
  assert.ok(Math.abs(sampleTransformAt(tail, 30).scale - 2) < 1e-9);
});

test('flattened compound children keep their keyframes on the right frames (trim + speed) and compose the section transform', () => {
  const child = { id: 'k', name: 'k', kind: 'video', trackId: 'cv', startFrame: 0, durationFrames: 200, trimBefore: 0, volume: 1,
    keyframes: [{ at: 0, scale: 1, posX: 0 }, { at: 100, scale: 2, posX: 0.2 }] };
  const seq = { id: 'sec', clips: [child], tracks: [{ id: 'cv', kind: 'video' }] };
  // Compound: starts at 50, skips 40 frames in, plays 2x, scaled 0.5 and shifted.
  const holder = { id: 'h', name: 'h', kind: 'compound', sequenceId: 'sec', trackId: 'v', startFrame: 50, durationFrames: 60, trimBefore: 40,
    playbackRate: 2, volume: 1, scale: 0.5, posX: 0.1 };
  const [flat] = flattenCompounds([holder], [seq]);
  for (const f of [0, 10, 30, 59]) {
    const c = sampleTransformAt(child, 40 + f * 2);
    const want = { scale: c.scale * 0.5, posX: 0.1 + c.posX * 0.5, posY: 0 };
    const got = sampleTransformAt(flat, f);
    for (const p of ['scale', 'posX', 'posY']) assert.ok(Math.abs(got[p] - want[p]) < 1e-9, `f=${f} ${p}: ${got[p]} vs ${want[p]}`);
  }
  // Keys on the section itself animate what is inside it.
  const keyedHolder = { ...holder, keyframes: [{ at: 0, scale: 1 }, { at: 60, scale: 0.5 }] };
  const plainChild = { ...child, keyframes: undefined, posX: 0.2 };
  const [flat2] = flattenCompounds([keyedHolder], [{ ...seq, clips: [plainChild] }]);
  for (const f of [0, 15, 30, 59]) {
    const ps = sampleTransformAt(keyedHolder, f).scale;
    const got = sampleTransformAt(flat2, f);
    assert.ok(Math.abs(got.scale - ps) < 1e-9 && Math.abs(got.posX - (0.1 + 0.2 * ps)) < 1e-9, `section keys f=${f}`);
  }
});
