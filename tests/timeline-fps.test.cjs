const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');
const { buildSync } = require('esbuild');

function load(entry, name) {
  const out = buildSync({ entryPoints: [path.join(__dirname, entry)], bundle: true, platform: 'node', format: 'cjs', write: false });
  const mod = new Module(path.join(__dirname, name), module);
  mod.filename = path.join(__dirname, name);
  mod._compile(out.outputFiles[0].text, mod.filename);
  return mod.exports;
}
const fpsLib = load('../src/edit/timelineFps.ts', 'timeline-fps-lib.cjs');
const { useProjectStore: store } = load('../src/store/projectStore.ts', 'timeline-fps-store.cjs');

test('snap uses the recorded rate, not the VFR average', () => {
  // Real CueTwin screen capture: r_frame_rate 60/1, avg_frame_rate ~20.8.
  assert.equal(fpsLib.snapTimelineFps(60, 20.817), 60);
  assert.equal(fpsLib.snapTimelineFps(59.94, 59.94), 60);
  assert.equal(fpsLib.snapTimelineFps(29.97), 30);
  assert.equal(fpsLib.snapTimelineFps(23.976), 24);
  assert.equal(fpsLib.snapTimelineFps(25), 25);
  assert.equal(fpsLib.snapTimelineFps(144), 60);
  // Bogus timebase (30000/1) and a VFR average are not trusted.
  assert.equal(fpsLib.snapTimelineFps(30000, 4.6), null);
  assert.equal(fpsLib.snapTimelineFps(undefined, 20.8), null);
});

test('rescale keeps touching clips touching (start and end rounded)', () => {
  const a = fpsLib.rescaleClip({ startFrame: 0, durationFrames: 25, trimBefore: 7 }, 30 / 24);
  const b = fpsLib.rescaleClip({ startFrame: 25, durationFrames: 13, trimBefore: 0 }, 30 / 24);
  assert.equal(a.startFrame + a.durationFrames, b.startFrame);
  assert.equal(a.trimBefore, 9);
});

test('setFps 30 -> 60 converts clips, transitions, assets, playhead and undo history', () => {
  const clip = (id, start, dur, extra = {}) => ({ id, kind: 'video', trackId: 'v', name: id, startFrame: start, durationFrames: dur, trimBefore: 15, volume: 1, ...extra });
  store.setState({
    settings: { ...store.getState().settings, fps: 30, fpsManual: false },
    assets: [{ id: 'as', name: 'a.mp4', kind: 'video', path: 'C:/a.mp4', url: '', durationFrames: 900 }],
    clips: [clip('c1', 0, 90, { assetId: 'as', keyframes: [{ at: 30, scale: 2 }] }), clip('c2', 90, 60, { assetId: 'as' })],
    transitions: [{ id: 't', kind: 'fade', fromClipId: 'c1', toClipId: 'c2', durationFrames: 12 }],
    playhead: 45,
    zoom: 2,
    past: [{ label: 'x', tracks: [], assets: [], mediaFolders: [], clips: [clip('old', 30, 30)], transitions: [], dividers: [], sequences: [], selectedClipId: null, playhead: 10 }],
    future: [],
  });
  store.getState().setFps(60, { manual: true });
  const s = store.getState();
  assert.equal(s.settings.fps, 60);
  assert.equal(s.settings.fpsManual, true);
  assert.deepEqual(s.clips.map((c) => [c.startFrame, c.durationFrames, c.trimBefore]), [[0, 180, 30], [180, 120, 30]]);
  assert.equal(s.clips[0].keyframes[0].at, 60);
  assert.equal(s.transitions[0].durationFrames, 24);
  assert.equal(s.assets[0].durationFrames, 1800);
  assert.equal(s.playhead, 90);
  assert.equal(s.zoom, 1);
  assert.deepEqual([s.past[0].clips[0].startFrame, s.past[0].playhead], [60, 20]);
  // Same rate is a no-op on the frames.
  store.getState().setFps(60);
  assert.equal(store.getState().clips[1].startFrame, 180);
});
