const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const { buildSync } = require('esbuild');
const { readScriptManifest, copyScriptManifest } = require('../electron/voiceScripts.cjs');
const script = 'Café — exactly this clip. 你好。';
const generation = { kind: 'voice', script, scriptSource: 'transcribed', scriptScope: 'clip', voiceId: 'instant',
  scriptWindow: { startSeconds: 2, durationSeconds: 1 }, chunkIndex: 1, chunkCount: 2, createdAt: 1 };
const bundle = file => {
  const built = buildSync({ entryPoints: [path.join(__dirname, '..', file)], bundle: true, platform: 'node', format: 'cjs', write: false });
  const compiled = new Module(path.join(__dirname, 'voice-import-bundle.cjs'), module);
  compiled.filename = path.join(__dirname, 'voice-import-bundle.cjs');
  compiled._compile(built.outputFiles[0].text, compiled.filename);
  return compiled.exports;
};
const { useProjectStore: store } = bundle('src/store/projectStore.ts');
const { payloadFromAssets, parseAssetFiles } = bundle('src/media/assetDrag.ts');
const { scriptForClipEditor } = bundle('src/media/voiceGeneration.ts');

test('recovery reads only the adjacent manifest and preserves exact script and source window', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cuetwin-script-import-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const audio = path.join(dir, 'voice.wav');
  fs.writeFileSync(`${audio}.script.json`, JSON.stringify({ version: 1, ...generation,
    audioPath: 'Z:/untrusted-path.wav', assetId: 'other-project-asset', clipId: 'other-project-clip' }));
  const read = readScriptManifest(audio);
  assert.equal(read.script, script);
  assert.equal(read.scriptSource, 'transcribed');
  assert.equal(read.scriptScope, 'clip');
  assert.deepEqual(read.scriptWindow, generation.scriptWindow);
  for (const key of ['audioPath', 'assetId', 'clipId']) assert.equal(read[key], undefined, `foreign ${key} is never adopted`);
  const copied = path.join(dir, 'new-voice.wav');
  copyScriptManifest(audio, copied);
  const recovery = JSON.parse(fs.readFileSync(`${copied}.script.json`, 'utf8'));
  assert.equal(recovery.audioPath, copied);
  assert.equal(recovery.assetId, null);
  assert.equal(recovery.clipId, null);
  assert.equal(readScriptManifest(copied).script, script);
});

test('invalid and oversized recovery files do not become scripts for the whole recording', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cuetwin-script-invalid-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const audio = path.join(dir, 'voice.wav'), file = `${audio}.script.json`;
  assert.equal(readScriptManifest(audio), undefined);
  for (const invalid of ['{', JSON.stringify({ version: 2, ...generation }),
    JSON.stringify({ version: 1, ...generation, script: '' }),
    JSON.stringify({ version: 1, ...generation, scriptWindow: { startSeconds: -1, durationSeconds: 3 } }),
    JSON.stringify({ version: 1, ...generation, scriptWindow: { startSeconds: 0, durationSeconds: '3' } }),
    JSON.stringify({ version: 1, ...generation, script: 'x'.repeat(1024 * 1024) })]) {
    fs.writeFileSync(file, invalid);
    assert.equal(readScriptManifest(audio), undefined);
  }
});

test('file import and cross-project asset drag retain scripts with new local asset IDs', () => {
  store.setState({ assets: [], clips: [], mediaFolders: [], tracks: [{ id: 'a', kind: 'audio' }], magnet: false });
  const file = { path: 'D:/voice.wav', name: 'voice.wav', url: 'file:///D:/voice.wav', ext: '.wav', voiceGeneration: generation };
  const [asset] = store.getState().importAssets([file]);
  assert.equal(asset.voiceGeneration.script, script);
  store.getState().updateAsset(asset.id, { durationFrames: 90 });
  const clip = store.getState().addClipFromAsset(asset.id, 0, 'a');
  assert.equal(scriptForClipEditor(clip, store.getState().assets, 30), '', 'a window transcript cannot describe the whole imported file');
  assert.equal(scriptForClipEditor({ ...clip, trimBefore: 60, durationFrames: 30 }, store.getState().assets, 30), script);
  const dragged = parseAssetFiles(JSON.stringify(payloadFromAssets([asset])));
  store.setState({ assets: [] });
  const [copied] = store.getState().importCopiedAssets(dragged);
  assert.notEqual(copied.id, asset.id);
  assert.deepEqual(copied.voiceGeneration, generation);
});
