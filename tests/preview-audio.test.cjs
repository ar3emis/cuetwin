const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { buildSync } = require('esbuild');

function loadPreviewAudio(documentStub) {
  const mod = { exports: {} };
  const code = buildSync({
    entryPoints: ['src/media/previewAudio.ts'],
    bundle: true,
    write: false,
    format: 'cjs',
    platform: 'node',
  }).outputFiles[0].text;
  vm.runInNewContext(code, { module: mod, exports: mod.exports, document: documentStub });
  return mod.exports;
}

test('starting a preview stops every other take; transport stops all previews', () => {
  const elements = Array.from({ length: 3 }, () => ({
    paused: false,
    pause() {
      this.paused = true;
    },
  }));
  const api = loadPreviewAudio({ querySelectorAll: () => elements });
  api.stopVoicePreviews(elements[1]);
  assert.deepEqual(
    elements.map((e) => e.paused),
    [true, false, true],
  );
  api.stopVoicePreviews();
  assert.ok(elements.every((e) => e.paused));
});

test('detached queue preview is stopped via registry (querySelector cannot see it)', () => {
  const inDom = {
    paused: false,
    classList: { contains: () => false },
    pause() {
      this.paused = true;
    },
  };
  const detached = {
    paused: false,
    className: 'ai-queue-preview',
    pause() {
      this.paused = true;
    },
  };
  const api = loadPreviewAudio({
    querySelectorAll: (sel) => {
      // Detached Audio is never returned from the document.
      if (String(sel).includes('ai-queue-preview')) return [inDom].filter(() => false);
      return [inDom];
    },
  });
  let stops = 0;
  api.subscribeQueuePreviewStop(() => {
    stops += 1;
    api.setActiveQueuePreview(null);
  });
  api.setActiveQueuePreview(detached);
  api.stopAllAuditionExcept('timeline');
  assert.equal(detached.paused, true);
  assert.equal(stops, 1);
  assert.equal(api.getActiveQueuePreview(), null);
});

test('stopAllAuditionExcept queue leaves transport callers to setPlaying(false)', () => {
  const voice = {
    paused: false,
    pause() {
      this.paused = true;
    },
  };
  const api = loadPreviewAudio({
    querySelectorAll: (sel) => (String(sel).includes('voice-preview') ? [voice] : []),
  });
  api.stopAllAuditionExcept('queue');
  assert.equal(voice.paused, true);
});
