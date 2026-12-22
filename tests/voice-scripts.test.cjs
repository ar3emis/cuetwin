const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { chunkScriptsFor, takeScript, writeScriptManifest } = require('../electron/voiceScripts.cjs');

test('engine chunk scripts preserve uneven splits and exact punctuation', () => {
  const text = 'Mr. Green opens CueTwin. Now trim the long recording, then add speech!';
  const scripts = ['Mr. Green opens CueTwin. Now trim the long recording,', 'then add speech!'];
  assert.deepEqual(chunkScriptsFor({ text }, { chunks_total: 2, chunk_scripts: scripts }), scripts);
  assert.deepEqual(chunkScriptsFor({ text, chunksTotal: 2, chunkScripts: scripts }, {}), scripts);
  assert.equal(takeScript({ text, chunksTotal: 2, chunkScripts: scripts }), scripts.join(' '));
});

test('missing or incomplete multipart metadata never gets guessed or full-script fallback', () => {
  const job = { text: 'First sentence. A much longer second sentence with more words.' };
  for (const chunk_scripts of [undefined, [], ['First sentence.'], ['First sentence.', ''], ['First sentence.', 3]]) {
    assert.equal(chunkScriptsFor(job, { chunks_total: 2, chunk_scripts }), null);
  }
  assert.deepEqual(chunkScriptsFor(job, { chunks_total: 1 }), [job.text]);
});

test('each audio file gets a verified recovery manifest containing only its own script', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cuetwin-scripts-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const job = { id: 'take', voiceId: 'instant', text: 'Sentence one. Sentence two.' };
  for (const [index, script] of ['Sentence one.', 'Sentence two.'].entries()) {
    const voiceGeneration = { script, scriptSource: 'generated', scriptScope: 'clip',
      scriptWindow: { startSeconds: index * 2, durationSeconds: 2 },
      voiceId: job.voiceId, generationGroupId: job.id, chunkIndex: index, chunkCount: 2 };
    const placed = { clip: { id: `clip-${index}`, voiceGeneration }, asset: { id: `asset-${index}`, voiceGeneration } };
    const wav = path.join(dir, `chunk-${index}.wav`);
    fs.writeFileSync(wav, 'test audio');
    const file = writeScriptManifest(wav, placed, job);
    const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(manifest.script, script);
    assert.equal(manifest.clipId, placed.clip.id);
    assert.equal(manifest.audioPath, wav);
    assert.equal(manifest.scriptSource, 'generated');
    assert.equal(manifest.scriptScope, 'clip');
    assert.deepEqual(manifest.scriptWindow, voiceGeneration.scriptWindow);
    assert.equal(JSON.stringify(manifest).includes(job.text), false);
  }
});

test('missing or inconsistent clip/asset scripts fail before completion', () => {
  for (const placed of [{}, { clip: { voiceGeneration: { script: 'Own text.' } }, asset: { voiceGeneration: { script: 'Different text.' } } }]) {
    assert.throws(() => writeScriptManifest('unused.wav', placed, {}), /exact Audio Script/);
  }
});
