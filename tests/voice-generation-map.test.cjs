const test = require('node:test');
const assert = require('node:assert/strict');
const { buildSync } = require('esbuild');
const vm = require('node:vm');
const path = require('node:path');

function load(globals = {}) {
  const bundled = buildSync({
    entryPoints: [path.join(__dirname, '../src/media/voiceGeneration.ts')],
    bundle: true,
    write: false,
    platform: 'node',
    format: 'cjs',
    external: ['../types', './voiceClone'],
  });
  const mod = { exports: {} };
  vm.runInNewContext(bundled.outputFiles[0].text, {
    module: mod,
    exports: mod.exports,
    require,
    Buffer,
    atob: (s) => Buffer.from(s, 'base64').toString('binary'),
    btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
    TextEncoder,
    URL,
    ...globals,
  });
  return mod.exports;
}

test('wav header duration is read from base64 so streamed lines cannot collapse to 1s', () => {
  const { wavSecondsFromBase64 } = load();
  const sr = 24000;
  const samples = sr * 2;
  const byteRate = sr * 2;
  const dataBytes = samples * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sr, 24);
  buf.writeUInt32LE(byteRate, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataBytes, 40);
  const seconds = wavSecondsFromBase64(buf.toString('base64'));
  assert.ok(seconds && Math.abs(seconds - 2) < 0.02);
  assert.equal(wavSecondsFromBase64('not-a-wav'), null);
});

test('chunk scripts require the engine split for multipart takes', () => {
  const { chunkScriptsForTake } = load();
  const one = chunkScriptsForTake('Hello world.', 1);
  assert.equal(one.length, 1);
  assert.equal(one[0], 'Hello world.');
  const engine = chunkScriptsForTake('One. Two. Three.', 3, ['One.', 'Two.', 'Three.']);
  assert.equal(engine.join('|'), 'One.|Two.|Three.');
  const packed = chunkScriptsForTake('One. Two. Three. Four.', 2);
  assert.equal(packed.length, 0);
  assert.equal(chunkScriptsForTake('One. Two.', 2).length, 0, 'even sentence counts cannot establish engine boundaries');
  for (const invalid of [['One.'], ['One.', ''], ['One.', 2]]) {
    assert.equal(chunkScriptsForTake('One. Two.', 2, invalid).length, 0);
  }
});

test('voiceGenerationOf reads the clip copy then the asset mapping', () => {
  const { voiceGenerationOf, hasSavedVoiceScript, buildVoiceGeneration } = load();
  const meta = buildVoiceGeneration({
    script: 'Welcome back.',
    voiceId: 'sameek',
    voiceName: 'Sameek',
    scriptSource: 'approved',
  });
  const asset = { id: 'a1', voiceGeneration: meta };
  const clip = { id: 'c1', kind: 'audio', assetId: 'a1' };
  assert.equal(voiceGenerationOf(clip, [asset]).script, 'Welcome back.');
  assert.equal(hasSavedVoiceScript(clip, [asset]), true);
  assert.equal(hasSavedVoiceScript({ id: 'c2', kind: 'audio', assetId: 'missing' }, [asset]), false);
  const copied = { ...clip, voiceGeneration: { ...meta, script: 'On the clip.' } };
  assert.equal(voiceGenerationOf(copied, [asset]).script, 'On the clip.');
});

/**
 * Cutting a take must not leave Detect script (and Regenerate) working from
 * the whole recording - the words that matter are the ones the cut still plays.
 */
const asset60s = { id: 'a1', name: 'vo.wav', kind: 'audio', durationFrames: 1800 };
const sixtyWords = Array.from({ length: 60 }, (_, i) => `word${i + 1}`).join(' ');
const wholeTakeMeta = {
  kind: 'voice',
  scriptSource: 'transcribed',
  voiceId: 'sameek',
  createdAt: 0,
  script: sixtyWords,
};
const audioClip = (over) => ({
  id: 'c1',
  kind: 'audio',
  trackId: 'a',
  name: 'vo',
  volume: 1,
  assetId: 'a1',
  startFrame: 0,
  trimBefore: 0,
  durationFrames: 1800,
  voiceGeneration: wholeTakeMeta,
  ...over,
});

test('a cut take is read as its own source window, an untrimmed one as the file', () => {
  const { clipSourceWindow, clipCoversWholeSource } = load();
  assert.equal(clipCoversWholeSource(audioClip({}), [asset60s]), true);
  assert.equal(clipSourceWindow(audioClip({}), [asset60s], 30), null, 'whole take reads the file');

  // The window object crosses a vm boundary, so compare the numbers, not the shape.
  const span = (over) => {
    const w = clipSourceWindow(audioClip(over), [asset60s], 30);
    return w ? [w.startSeconds, w.durationSeconds] : null;
  };
  // 20s..30s of a 60s take.
  assert.deepEqual(span({ trimBefore: 600, durationFrames: 300 }), [20, 10]);
  // Same 10s of source, played at 2x - the window follows the source, not the timeline.
  assert.deepEqual(span({ trimBefore: 600, durationFrames: 150, playbackRate: 2 }), [20, 10]);
});

test('a cut has no reusable script until its actual region is detected', () => {
  const { scriptForClipEditor, visibleVoiceScript } = load();
  assert.equal(scriptForClipEditor(audioClip({}), [asset60s]), sixtyWords, 'whole take keeps every word');
  const cut = scriptForClipEditor(audioClip({ trimBefore: 600, durationFrames: 300 }), [asset60s]);
  assert.equal(cut, '', 'proportional word counts are not speech alignment');
  assert.equal(visibleVoiceScript(audioClip({ trimBefore: 600, durationFrames: 300 }), [asset60s]), undefined);
});

test('detect is offered again on a cut, and not once it has been read for that cut', () => {
  const { clipScriptNeedsDetect } = load();
  assert.equal(clipScriptNeedsDetect(audioClip({}), [asset60s]), false, 'whole take with a script is done');
  assert.equal(
    clipScriptNeedsDetect(audioClip({ trimBefore: 600, durationFrames: 300 }), [asset60s]),
    true,
    'a cut still carrying the whole script needs reading',
  );
  const read = audioClip({
    trimBefore: 600,
    durationFrames: 300,
    voiceGeneration: {
      ...wholeTakeMeta,
      script: 'just the cut words',
      scriptWindow: { startSeconds: 20, durationSeconds: 10 },
    },
  });
  assert.equal(clipScriptNeedsDetect(read, [asset60s]), false);
  assert.equal(load().scriptForClipEditor(read, [asset60s]), 'just the cut words', 'a detected cut is not re-sliced');
});

test('subsequent trim, split, extension and fps changes invalidate a saved script window', () => {
  const { clipScriptNeedsDetect, scriptForClipEditor } = load();
  const read = audioClip({ trimBefore: 600, durationFrames: 300,
    voiceGeneration: { ...wholeTakeMeta, script: 'Only this detected region.',
      scriptWindow: { startSeconds: 20, durationSeconds: 10 } } });
  for (const change of [
    { trimBefore: 601, durationFrames: 299 }, // one-frame trim
    { durationFrames: 150 }, // left split
    { trimBefore: 750, durationFrames: 150 }, // right split
    { durationFrames: 330 }, // extend the out point
    { trimBefore: 0, durationFrames: 1800 }, // reset to the whole file
  ]) {
    const changed = { ...read, ...change };
    assert.equal(clipScriptNeedsDetect(changed, [asset60s], 30), true);
    assert.equal(scriptForClipEditor(changed, [asset60s], 30), '');
  }
  assert.equal(clipScriptNeedsDetect(read, [asset60s], 60), true);
  const fps60 = { ...read, trimBefore: 1200, durationFrames: 600 };
  assert.equal(scriptForClipEditor(fps60, [{ ...asset60s, durationFrames: 3600 }], 60), 'Only this detected region.');
  assert.equal(clipScriptNeedsDetect({ ...read, startFrame: 900 }, [asset60s], 30), false, 'moving on timeline preserves source audio');
  assert.equal(clipScriptNeedsDetect({ ...read, playbackRate: 2, durationFrames: 150 }, [asset60s], 30), false, 'same source region at another playback speed');
});

test('new per-clip scripts survive while ambiguous legacy multipart scripts need detection', () => {
  const { buildVoiceGeneration, scriptForVoiceRegenerate, scriptForClipEditor, clipScriptNeedsDetect } = load();
  const legacy = { ...wholeTakeMeta, script: 'First. Second.', fullScript: 'First. Second.', chunkCount: 2, chunkIndex: 0 };
  assert.equal(scriptForVoiceRegenerate(legacy), '');
  assert.equal(clipScriptNeedsDetect(audioClip({ voiceGeneration: legacy }), [asset60s]), true);
  const current = buildVoiceGeneration({ script: 'Second.', fullScript: 'Second.', voiceId: 'instant',
    scriptSource: 'generated', chunkCount: 2, chunkIndex: 1 });
  assert.equal(current.scriptScope, 'clip');
  assert.equal(current.scriptSource, 'generated');
  assert.equal(scriptForClipEditor(audioClip({ voiceGeneration: current }), [asset60s]), 'Second.');
  assert.equal(scriptForVoiceRegenerate({ ...legacy, script: 'First.' }), 'First.', 'legacy independently mapped chunk remains usable');
});

test('renderer manifests preserve Unicode per-clip text and fail when the recovery copy differs', async () => {
  let stored;
  let badRead = '';
  let writtenPath;
  const { saveVoiceScriptManifest } = load({
    window: { cuetwin: { writeFile: async (file, data) => {
      writtenPath = file;
      stored = JSON.parse(Buffer.from(data, 'base64').toString('utf8'));
      return { ok: true };
    } } },
    fetch: async url => {
      assert.equal(url, 'file:///D:/take%20one.wav.script.json');
      return { ok: true, json: async () => badRead === 'script' ? { ...stored, script: 'wrong take' }
        : badRead === 'window' ? { ...stored, scriptWindow: { startSeconds: 0, durationSeconds: 60 } } : stored };
    },
  });
  const generation = { ...wholeTakeMeta, script: 'Café — this clip only.', chunkIndex: 1, chunkCount: 2,
    scriptScope: 'clip', scriptWindow: { startSeconds: 20, durationSeconds: 10 } };
  const asset = { id: 'a', path: 'D:\\take one.wav', url: 'file:///D:/take%20one.wav', voiceGeneration: generation };
  const clip = { id: 'c', voiceGeneration: generation };
  await saveVoiceScriptManifest(asset, clip);
  assert.equal(writtenPath, 'D:\\take one.wav.script.json');
  assert.equal(stored.script, generation.script);
  assert.equal(stored.clipId, 'c');
  assert.equal(stored.scriptSource, 'transcribed', 'transcriptions are not relabeled as generated');
  assert.equal(stored.scriptScope, 'clip');
  assert.deepEqual(stored.scriptWindow, generation.scriptWindow, 'recovery must retain which source region the words describe');
  badRead = 'script';
  await assert.rejects(saveVoiceScriptManifest(asset, clip), /verify/);
  badRead = 'window';
  await assert.rejects(saveVoiceScriptManifest(asset, clip), /verify/);
  await assert.rejects(saveVoiceScriptManifest(asset, { id: 'other', voiceGeneration: { script: 'different' } }), /mapping/);
});
