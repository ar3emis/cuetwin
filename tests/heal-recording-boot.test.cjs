const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');
const { buildSync } = require('esbuild');

const bundled = buildSync({
  entryPoints: [path.join(__dirname, '../src/store/projectStore.ts')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  write: false,
});
const compiled = new Module(path.join(__dirname, 'heal-store.cjs'), module);
compiled.filename = path.join(__dirname, 'heal-store.cjs');
compiled._compile(bundled.outputFiles[0].text, compiled.filename);
const { useProjectStore: store, healProjectSnapshot } = compiled.exports;

test('heal strips stuck recording assets with empty url and their clips', () => {
  const snap = {
    version: 1,
    savedAt: 1,
    settings: { fps: 30, width: 1920, height: 1080, plan: 'free' },
    assets: [
      { id: 'good', name: 'ok.mp4', kind: 'video', url: 'file:///ok.mp4', path: 'ok.mp4', durationFrames: 30, hasAudio: true, probed: true, thumbColor: '#fff' },
      { id: 'stuck', name: 'Take', kind: 'video', url: '', path: '', durationFrames: 1, hasAudio: true, probed: false, thumbColor: '#f00', recordingStatus: 'recording', captureId: 'c1' },
    ],
    tracks: [{ id: 'v', name: 'V1', kind: 'video', locked: false, muted: false }],
    clips: [
      { id: 'c-good', kind: 'video', trackId: 'v', name: 'ok', startFrame: 0, durationFrames: 30, trimBefore: 0, volume: 1, assetId: 'good', src: 'file:///ok.mp4' },
      { id: 'c-stuck', kind: 'video', trackId: 'v', name: 'Take', startFrame: 30, durationFrames: 1, trimBefore: 0, volume: 1, assetId: 'stuck', src: '' },
    ],
    transitions: [],
    playhead: 0,
    zoom: 1,
    magnet: true,
    relink: true,
  };
  const { snapshot, healed } = healProjectSnapshot(snap);
  assert.equal(healed, true);
  assert.equal(snapshot.assets.length, 1);
  assert.equal(snapshot.assets[0].id, 'good');
  assert.equal(snapshot.clips.length, 1);
  assert.equal(snapshot.clips[0].id, 'c-good');
});

test('hydrate uses the active sequence clips when top-level clips are empty', () => {
  store.getState().hydrate({
    version: 1,
    savedAt: 1,
    settings: { fps: 30, width: 1920, height: 1080, plan: 'free' },
    assets: [
      { id: 'good', name: 'ok.mp4', kind: 'video', url: 'file:///ok.mp4', path: 'ok.mp4', durationFrames: 30, hasAudio: true, probed: true, thumbColor: '#fff' },
    ],
    tracks: [{ id: 'v', name: 'V1', kind: 'video', locked: false, muted: false }],
    clips: [],
    transitions: [],
    sequences: [
      {
        id: 'style-section-01',
        name: '01 Interface',
        role: 'section',
        tracks: [{ id: 'v', name: 'V1', kind: 'video', locked: false, muted: false }],
        clips: [
          { id: 'c-good', kind: 'video', trackId: 'v', name: 'ok', startFrame: 0, durationFrames: 30, trimBefore: 0, volume: 1, assetId: 'good', src: 'file:///ok.mp4' },
        ],
      },
    ],
    activeSequenceId: 'style-section-01',
    playhead: 0,
    zoom: 1,
    magnet: false,
    relink: false,
  });
  const s = store.getState();
  assert.equal(s.clips.length, 1);
  assert.equal(s.clips[0].id, 'c-good');
  assert.equal(s.activeSequenceId, 'style-section-01');
});

test('hydrate heals stuck recording autosave so preview is not blank', () => {
  store.getState().hydrate({
    version: 1,
    savedAt: 1,
    settings: { fps: 30, width: 1920, height: 1080, plan: 'free' },
    assets: [
      { id: 'stuck', name: 'Take', kind: 'video', url: '', path: '', durationFrames: 1, hasAudio: true, probed: false, thumbColor: '#f00', recordingStatus: 'saving', captureId: 'c2' },
    ],
    tracks: [{ id: 'v', name: 'V1', kind: 'video', locked: false, muted: false }],
    clips: [
      { id: 'c-stuck', kind: 'video', trackId: 'v', name: 'Take', startFrame: 0, durationFrames: 1, trimBefore: 0, volume: 1, assetId: 'stuck', src: '' },
    ],
    transitions: [],
    playhead: 0,
    zoom: 1,
  });
  const s = store.getState();
  assert.equal(s.assets.length, 0);
  assert.equal(s.clips.length, 0);
  assert.equal(s.selectedAssetId, null);
});
