// Keys stay on the same picture when a clip's in-point is trimmed (applied
// once, on release) or its speed changes.
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');
const { buildSync } = require('esbuild');

function load(contents, name) {
  const out = buildSync({ stdin: { contents, resolveDir: path.join(__dirname, '..') }, bundle: true, platform: 'node', format: 'cjs', write: false });
  const mod = new Module(path.join(__dirname, name), module);
  mod.filename = path.join(__dirname, name);
  mod._compile(out.outputFiles[0].text, mod.filename);
  return mod.exports;
}
const lib = load(`export * from './src/edit/transformKeyframes';
  export { useProjectStore, resetSequenceHistoryForTests } from './src/store/projectStore';`, 'keyframe-followups-lib.cjs');
const { useProjectStore: store, sampleTransformAt, retimeKeyframes, headTrimKeyShift } = lib;

function setup(clips, extra = {}) {
  lib.resetSequenceHistoryForTests?.();
  store.setState({ clips, tracks: [{ id: 'v', kind: 'video' }], selectedClipId: null, selectedClipIds: [], transitions: [], dividers: [],
    relink: false, magnet: false, playhead: 0, past: [], future: [], assets: [{ id: 'a', name: 'a.mp4', kind: 'video', path: 'C:/a.mp4', url: '', durationFrames: 900 }],
    sequences: [{ id: 'sequence-root', name: 'Timeline 1', role: 'timeline', tracks: [], clips: [], transitions: [], dividers: [] }], ...extra });
}
const get = (id) => store.getState().clips.find((c) => c.id === id);
const K = [{ at: 0, scale: 1, posX: 0 }, { at: 60, scale: 2, posX: 0.3 }];
const clip = (extra = {}) => ({ id: 'c', name: 'c', kind: 'video', assetId: 'a', trackId: 'v', startFrame: 100, durationFrames: 120, trimBefore: 30, volume: 1, keyframes: K, ...extra });
/** Pose on the source frame `src` (trim + local * rate). */
const poseAtSource = (c, src) => sampleTransformAt(c, (src - (c.trimBefore || 0)) / (c.playbackRate || 1));
const close = (a, b, note) => { for (const p of ['scale', 'posX', 'posY']) assert.ok(Math.abs(a[p] - b[p]) < 1e-9, `${note} ${p}: ${a[p]} vs ${b[p]}`); };

test('in-point trim: keys move once on release and stay on the same source frames', () => {
  const orig = clip();
  setup([orig]);
  // Live drag: several steps, keys untouched until release.
  for (const d of [5, 12, 20]) store.getState().resizeClip('c', 120 - d, 100 + d, 30 + d);
  assert.deepEqual(get('c').keyframes.map((k) => k.at), [0, 60], 'no per-frame key edits during the drag');
  store.getState().finishClipResize('c', 'start');
  const now = get('c');
  assert.equal(now.trimBefore, 50);
  assert.deepEqual(now.keyframes.map((k) => k.at), [-20, 40]);
  for (const src of [50, 60, 90, 120, 149]) close(poseAtSource(now, src), poseAtSource(orig, src), `source ${src}`);
});

test('in-point extend (revealing the head) and 2x speed clips shift by source frames / rate', () => {
  const orig = clip({ playbackRate: 2, durationFrames: 60 });
  setup([orig]);
  store.getState().resizeClip('c', 70, 90, 10);          // reveal 20 source frames = 10 timeline frames
  store.getState().finishClipResize('c', 'start');
  const now = get('c');
  assert.deepEqual(now.keyframes.map((k) => k.at), [10, 70]);
  for (const src of [10, 30, 60, 100]) close(poseAtSource(now, src), poseAtSource(orig, src), `source ${src}`);
});

test('out-point trims never move keys; stills keep motion pinned to the held out-point', () => {
  setup([clip()]);
  store.getState().resizeClip('c', 90);
  store.getState().finishClipResize('c', 'end');
  assert.deepEqual(get('c').keyframes.map((k) => k.at), [0, 60]);
  assert.equal(headTrimKeyShift({ startFrame: 0, durationFrames: 90 }, { startFrame: 15, durationFrames: 75 }, false), 15);
  assert.equal(headTrimKeyShift({ startFrame: 0, durationFrames: 90 }, { startFrame: 0, durationFrames: 100 }, false), -10);
});

test('an abandoned trim gesture still settles its keys', () => {
  setup([clip()]);
  store.getState().resizeClip('c', 110, 110, 40);
  store.getState().clearTimelineDragPreview();
  assert.deepEqual(get('c').keyframes.map((k) => k.at), [-10, 50]);
  // The next gesture starts fresh.
  store.getState().resizeClip('c', 100);
  store.getState().finishClipResize('c', 'end');
  assert.deepEqual(get('c').keyframes.map((k) => k.at), [-10, 50]);
});

test('speed change rescales keys so they stay on the same source frames', () => {
  const orig = clip();
  setup([orig], { selectedClipId: 'c', selectedClipIds: ['c'] });
  store.getState().setClipSpeed('c', 2);
  const now = get('c');
  assert.equal(now.playbackRate, 2);
  assert.deepEqual(now.keyframes.map((k) => k.at), [0, 30]);
  for (const src of [30, 60, 90, 150]) close(poseAtSource(now, src), poseAtSource(orig, src), `source ${src}`);
  store.getState().setClipSpeed('c', 0.5);
  assert.deepEqual(get('c').keyframes.map((k) => k.at), [0, 120]);
});

test('retimeKeyframes rounds to whole frames and merges keys that collide', () => {
  assert.deepEqual(retimeKeyframes([{ at: 0, scale: 1 }, { at: 1, scale: 1.5 }, { at: 10, scale: 2 }], 1, 4).map((k) => [k.at, k.scale]), [[0, 1.5], [3, 2]]);
  assert.equal(retimeKeyframes(undefined, 1, 2), undefined);
});

test('packed retimes (applyRetimePlan) rescale keys too', () => {
  setup([clip()]);
  store.getState().applyRetimePlan([{ id: 'c', startFrame: 100, durationFrames: 80, playbackRate: 1.5 }]);
  assert.deepEqual(get('c').keyframes.map((k) => k.at), [0, 40]);
});
