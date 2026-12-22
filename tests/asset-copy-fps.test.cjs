// Copying media between projects that run at different frame rates keeps the
// real length (seconds), and the exporter's source length follows timeline fps.
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');
const { buildSync } = require('esbuild');

function loadSrc(contents, name) {
  const out = buildSync({ stdin: { contents, resolveDir: path.join(__dirname, '..') }, bundle: true, platform: 'node', format: 'cjs', write: false });
  const mod = new Module(path.join(__dirname, name), module);
  mod.filename = path.join(__dirname, name);
  mod._compile(out.outputFiles[0].text, mod.filename);
  return mod.exports;
}
const lib = loadSrc(`export { useProjectStore, copiedDurationFrames } from './src/store/projectStore';
  export { payloadFromAssets, parseAssetFiles } from './src/media/assetDrag';
  export { timelineExportPayload } from './src/media/timelineExport';`, 'asset-copy-fps-lib.cjs');
const { useProjectStore: store, copiedDurationFrames, payloadFromAssets, parseAssetFiles, timelineExportPayload } = lib;

const asset = { id: 'src', name: 'talk.mp4', kind: 'video', path: 'C:/media/talk.mp4', url: 'file:///C:/media/talk.mp4', durationFrames: 300, hasAudio: true, probed: true };

test('copiedDurationFrames converts between timeline rates', () => {
  assert.equal(copiedDurationFrames(300, 30, 60), 600);
  assert.equal(copiedDurationFrames(600, 60, 24), 240);
  assert.equal(copiedDurationFrames(301, 30, 24), 241);
  assert.equal(copiedDurationFrames(300, 30, 30), 300);
  assert.equal(copiedDurationFrames(300, undefined, 60), 300, 'old payloads without a rate are kept as-is');
  assert.equal(copiedDurationFrames(1, 60, 24), 1, 'never collapses to zero');
  assert.equal(copiedDurationFrames(undefined, 30, 60), undefined);
});

test('drag payload carries the source timeline rate through JSON', () => {
  const [row] = parseAssetFiles(JSON.stringify(payloadFromAssets([asset], 30)));
  assert.equal(row.timelineFps, 30);
  assert.equal(row.durationFrames, 300);
  const [legacy] = parseAssetFiles(JSON.stringify(payloadFromAssets([asset])));
  assert.equal(legacy.timelineFps, undefined);
});

test('a 10 s clip copied from a 30 fps project into a 60 fps one stays 10 s', () => {
  store.setState({ settings: { ...store.getState().settings, fps: 60 }, assets: [] });
  const incoming = parseAssetFiles(JSON.stringify(payloadFromAssets([asset], 30)));
  const [created] = store.getState().importCopiedAssets(incoming);
  assert.equal(created.durationFrames, 600);
  const s = store.getState();
  const payload = timelineExportPayload([
    { id: 'c', name: 'c', kind: 'video', assetId: created.id, trackId: 'v', startFrame: 0, durationFrames: 600, trimBefore: 0, volume: 1 },
  ], s.assets, [{ id: 'v', kind: 'video' }], 60);
  assert.equal(payload.clips[0].sourceDurationSeconds, 10);
});

test('source seconds in the export payload are unchanged by a timeline rate change', () => {
  store.setState({
    settings: { ...store.getState().settings, fps: 30, fpsManual: false },
    assets: [{ ...asset }],
    clips: [{ id: 'c', name: 'c', kind: 'video', assetId: 'src', trackId: 'v', startFrame: 0, durationFrames: 150, trimBefore: 30, volume: 1 }],
    tracks: [{ id: 'v', kind: 'video' }], transitions: [], past: [], future: [], playhead: 0,
  });
  const seconds = () => {
    const s = store.getState();
    return timelineExportPayload(s.clips, s.assets, s.tracks, s.settings.fps).clips[0].sourceDurationSeconds;
  };
  assert.equal(seconds(), 10);
  for (const fps of [60, 24, 25, 30]) {
    store.getState().setFps(fps, { manual: true });
    assert.ok(Math.abs(seconds() - 10) < 1 / fps, `at ${fps} fps: ${seconds()}`);
  }
});
