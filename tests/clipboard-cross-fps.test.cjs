// Pasting clips copied in one project into another project with a different fps.
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');
const { buildSync } = require('esbuild');

const bundled = buildSync({ entryPoints: [path.join(__dirname, '../src/store/projectStore.ts')], bundle: true, platform: 'node', format: 'cjs', write: false });
const compiled = new Module(path.join(__dirname, 'clipboard-fps-store.cjs'), module);
compiled.filename = path.join(__dirname, 'clipboard-fps-store.cjs');
compiled._compile(bundled.outputFiles[0].text, compiled.filename);
const { useProjectStore: store } = compiled.exports;

const tracks = [
  { id: 'v', name: 'V1', kind: 'video', locked: false, muted: false },
  { id: 'a', name: 'A1', kind: 'audio', locked: false, muted: false },
];
const clip = (id, kind, start, duration, extra = {}) => ({
  id, kind, startFrame: start, durationFrames: duration, trackId: kind === 'audio' ? 'a' : 'v', trimBefore: 0, volume: 1, name: id, ...extra,
});
const asset = (id, p, frames) => ({ id, name: id, kind: 'video', path: p, url: `file://${p}`, durationFrames: frames });

function project(fps, extra = {}) {
  store.setState({
    settings: { ...store.getState().settings, fps },
    tracks, clips: [], assets: [], sequences: [{ id: 'sequence-root', name: 'Timeline 1', role: 'timeline', tracks: [], clips: [], transitions: [], dividers: [] }],
    selectedClipId: null, selectedClipIds: [], transitions: [], relink: true, magnet: false, zoom: 1, playhead: 0, past: [], future: [],
    ...extra,
  });
}

test('60 fps clips pasted into a 30 fps project keep their real duration, trim and keyframe times', () => {
  project(60, {
    assets: [asset('clipA', 'G:/media/a.mp4', 1200)],
    clips: [clip('v1', 'video', 120, 300, { assetId: 'clipA', trimBefore: 60, keyframes: [{ at: 0, scale: 1 }, { at: 120, scale: 1.5 }] })],
    selectedClipIds: ['v1'], selectedClipId: 'v1',
  });
  store.getState().copySelected();
  // Switch to the other project (hydrate keeps the clipboard).
  project(30, { playhead: 90 });
  store.getState().pasteClipboard();
  const s = store.getState();
  assert.equal(s.clips.length, 1);
  const p = s.clips[0];
  assert.equal(p.startFrame, 90, 'lands at the playhead');
  assert.equal(p.durationFrames, 150, '300 frames @60 = 5 s = 150 frames @30');
  assert.equal(p.trimBefore, 30);
  assert.deepEqual(p.keyframes.map((k) => k.at), [0, 60]);
  assert.equal(s.assets.length, 1, 'missing media comes along');
  assert.equal(s.assets[0].durationFrames, 600);
});

test('same-fps, same-project paste is unchanged and adds nothing', () => {
  project(30, { assets: [asset('x', 'G:/m/x.mp4', 300)], clips: [clip('v1', 'video', 0, 100, { assetId: 'x' })], selectedClipIds: ['v1'], selectedClipId: 'v1', playhead: 200 });
  store.getState().copySelected();
  store.getState().pasteClipboard();
  const s = store.getState();
  assert.equal(s.clips.length, 2);
  assert.equal(s.clips[1].durationFrames, 100);
  assert.equal(s.assets.length, 1);
});

test('asset already in the target under another id is reused by path', () => {
  project(24, { assets: [asset('src-id', 'G:\\Media\\B.mp4', 240)], clips: [clip('v1', 'video', 0, 48, { assetId: 'src-id' })], selectedClipIds: ['v1'], selectedClipId: 'v1' });
  store.getState().copySelected();
  project(24, { assets: [asset('dst-id', 'g:/media/b.mp4', 240)] });
  store.getState().pasteClipboard();
  const s = store.getState();
  assert.equal(s.assets.length, 1);
  assert.equal(s.clips[0].assetId, 'dst-id');
});

test('a section compound brings its (rescaled) sequence along', () => {
  const section = { id: 'sec-1', name: 'Intro', role: 'section', tracks, clips: [clip('in1', 'video', 0, 120, { assetId: 'clipA' })], transitions: [{ id: 't', kind: 'fade', fromClipId: 'in1', toClipId: 'in1', durationFrames: 12 }], dividers: [] };
  project(60, {
    assets: [asset('clipA', 'G:/media/a.mp4', 1200)],
    sequences: [{ id: 'sequence-root', name: 'Timeline 1', role: 'timeline', tracks: [], clips: [], transitions: [], dividers: [] }, section],
    clips: [clip('c1', 'compound', 0, 120, { sequenceId: 'sec-1' })],
    selectedClipIds: ['c1'], selectedClipId: 'c1',
  });
  store.getState().copySelected();
  project(30);
  store.getState().pasteClipboard();
  const s = store.getState();
  const seq = s.sequences.find((q) => q.id === 'sec-1');
  assert.ok(seq, 'section sequence added');
  assert.equal(seq.clips[0].durationFrames, 60);
  assert.equal(seq.transitions[0].durationFrames, 6);
  assert.equal(s.clips[0].durationFrames, 60);
  assert.equal(s.assets.length, 1);
});

test('changing the source project fps after copying does not double-convert', () => {
  project(60, { clips: [clip('v1', 'video', 0, 120)], selectedClipIds: ['v1'], selectedClipId: 'v1' });
  store.getState().copySelected();
  store.getState().setFps(30);
  assert.equal(store.getState().clipClipboard[0].durationFrames, 60);
  assert.equal(store.getState().clipClipboardMeta.fps, 30);
  project(30);
  store.getState().pasteClipboard();
  assert.equal(store.getState().clips[0].durationFrames, 60);
});
