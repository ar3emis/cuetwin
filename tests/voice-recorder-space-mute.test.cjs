const test = require('node:test');
const assert = require('node:assert/strict');
const esbuild = require('esbuild');
const vm = require('node:vm');
const path = require('node:path');

function fakeMedia(extra = {}) {
  return {
    muted: false,
    paused: false,
    srcObject: null,
    pause() {
      this.paused = true;
    },
    ...extra,
  };
}

async function load() {
  const media = [];
  const document = {
    querySelectorAll(selector) {
      if (selector === 'audio, video' || selector === '.voice-preview audio') return media;
      return [];
    },
  };
  const bundled = await esbuild.build({
    stdin: {
      contents: `
        export * from ${JSON.stringify(path.join(__dirname, '../src/media/recordVoice.ts').replace(/\\/g, '/'))};
        export * from ${JSON.stringify(path.join(__dirname, '../src/media/playbackHold.ts').replace(/\\/g, '/'))};
        export { useProjectStore as testStore } from '../src/store/projectStore';
      `,
      resolveDir: __dirname,
      sourcefile: 'voice-recorder-space-mute.entry.ts',
      loader: 'ts',
    },
    bundle: true,
    write: false,
    platform: 'node',
    format: 'cjs',
    plugins: [
      {
        name: 'stub-project-store',
        setup(build) {
          build.onResolve({ filter: /store\/projectStore$/ }, () => ({
            path: 'project-store-stub',
            namespace: 'stub',
          }));
          build.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
            contents: `
              const state = {
                isPlaying: false,
                scrubbing: false,
                setScrubbing() {},
                setPlaying(playing) { state.isPlaying = playing; },
              };
              export const useProjectStore = {
                getState() {
                  return state;
                },
                subscribe() {
                  return () => {};
                },
              };
            `,
            loader: 'js',
          }));
        },
      },
    ],
  });
  const mod = { exports: {} };
  vm.runInNewContext(bundled.outputFiles[0].text, {
    module: mod,
    exports: mod.exports,
    require,
    document,
    window: { setTimeout, clearTimeout },
    Set,
    WeakMap,
    WeakSet,
    Map,
  });
  return { api: mod.exports, media, document };
}

test('opening the voice recorder mutes project audio and closing restores it', async () => {
  const { api, media } = await load();
  const timeline = fakeMedia();
  const liveMic = fakeMedia({ srcObject: {} });
  media.push(timeline, liveMic);

  api.setVoiceRecorderOpen(true);
  assert.equal(api.isVoiceRecorderOpen(), true);
  assert.equal(api.isPreviewAudioMuted(), true);
  assert.equal(timeline.muted, true);
  assert.equal(liveMic.muted, false);

  api.setVoiceRecorderOpen(false);
  assert.equal(api.isVoiceRecorderOpen(), false);
  assert.equal(api.isPreviewAudioMuted(), false);
  assert.equal(timeline.muted, false);
});

test('opening the voice recorder stops a playing timeline', async () => {
  const { api } = await load();
  api.testStore.getState().setPlaying(true);
  api.setVoiceRecorderOpen(true);
  assert.equal(api.testStore.getState().isPlaying, false);
  api.setVoiceRecorderOpen(false);
});

test('the recorder mute is a static import (the renderer has no require)', () => {
  // esbuild bundles require() for Node, so the tests above passed while the
  // Vite build left a raw require that threw in the window and never muted.
  const source = require('node:fs').readFileSync(path.join(__dirname, '../src/media/recordVoice.ts'), 'utf8');
  assert.doesNotMatch(source, /\brequire\(/);
});

test('Space capture toggle fires while the recorder is open', async () => {
  const { api } = await load();
  let n = 0;
  const off = api.registerVoiceRecorderCapture(() => {
    n += 1;
  });
  api.setVoiceRecorderOpen(true);
  api.toggleVoiceRecorderCapture();
  api.toggleVoiceRecorderCapture();
  assert.equal(n, 2);
  off();
  api.toggleVoiceRecorderCapture();
  assert.equal(n, 2);
  api.setVoiceRecorderOpen(false);
});

test('playhead restore cannot unmute while the recorder is open', async () => {
  const { api } = await load();
  const param = {
    value: 1,
    cancelScheduledValues() {},
    setValueAtTime(v) {
      this.value = v;
    },
    linearRampToValueAtTime(v) {
      this.value = v;
    },
  };
  const context = {
    currentTime: 0,
    createBufferSource() {
      return { addEventListener() {} };
    },
  };
  api.registerPlaybackAudioGraph(context, { gain: param });
  api.setPreviewAudioMuted(true);
  assert.equal(param.value, 0);
  param.value = 1;
  api.restorePlaybackGain();
  assert.equal(param.value, 0);
  api.setPreviewAudioMuted(false);
  assert.equal(param.value, 1);
});
