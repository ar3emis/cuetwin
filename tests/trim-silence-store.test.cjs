const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');
const { buildSync } = require('esbuild');

test('timeline trim defaults to audio analysis and honors optional breath detection', async () => {
  const output = buildSync({
    stdin: {
      contents: "export { useProjectStore } from './src/store/projectStore'; export { setTrimSilenceSettings } from './src/media/trimSilenceSettings';",
      resolveDir: path.join(__dirname, '..'), loader: 'ts',
    },
    bundle: true, platform: 'node', format: 'cjs', write: false,
  });
  const compiled = new Module(path.join(__dirname, 'trim-store.cjs'), module);
  compiled.filename = path.join(__dirname, 'trim-store.cjs');
  compiled._compile(output.outputFiles[0].text, compiled.filename);
  const { useProjectStore: store, setTrimSilenceSettings } = compiled.exports;
  const beforeWindow = global.window;
  const calls = [];
  const generation = { kind: 'voice', scriptScope: 'clip', script: 'A quiet sentence.', fullScript: 'A quiet sentence.' };
  const clip = { id: 'voice', assetId: 'take', kind: 'audio', trackId: 'a', startFrame: 120, trimBefore: 60, durationFrames: 180, name: 'Take', volume: 1, voiceGeneration: generation };
  global.window = {
    dispatchEvent() {},
    cuetwin: { analyzeSilence: async (file, options) => { calls.push({ file, options }); return { ok: true, segments: [{ start: 1.2, end: 3.8 }] }; } },
  };
  try {
    for (const [preference, options, expected] of [[false, {}, false], [true, {}, true], [true, { speechAware: false }, false]]) {
      setTrimSilenceSettings({ speechAware: preference });
      store.setState({ clips: [clip], assets: [{ id: 'take', path: 'C:/audio/take.wav' }], tracks: [{ id: 'a', kind: 'audio' }], settings: { ...store.getState().settings, fps: 60 } });
      const result = await store.getState().trimSilenceOnClips(['voice'], options);
      assert.equal(result.ok, true, result.error);
      const request = calls.at(-1);
      assert.equal(request.options.speechAware, expected);
      assert.equal(request.options.startSeconds, 1);
      assert.equal(request.options.durationSeconds, 3, 'only the selected source window is scanned');
      assert.deepEqual(store.getState().clips[0].voiceGeneration, generation, 'trim preserves narration metadata');
    }
  } finally {
    if (beforeWindow === undefined) delete global.window; else global.window = beforeWindow;
  }
});
