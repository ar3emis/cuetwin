/**
 * CueTwin AI must drop each finished voice sentence onto the timeline
 * while later sentences are still generating — not wait for the joined WAV.
 * Run: node --test tests/voice-chunk-stream.test.cjs
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const fs = require('fs');
const path = require('path');
const { buildSync } = require('esbuild');

const root = path.join(__dirname, '..');
const tools = fs.readFileSync(path.join(root, 'src/ai/tools.ts'), 'utf8');
const client = fs.readFileSync(path.join(root, 'src/media/voiceClone.ts'), 'utf8');

const bundled = buildSync({
  stdin: {
    contents: `
      export {
        shouldStreamVoiceChunks,
        nextVoiceChunkStartFrame,
        chunkAudioUrl,
      } from ${JSON.stringify('./src/media/voiceClone.ts')};
    `,
    resolveDir: root,
    loader: 'ts',
  },
  bundle: true,
  platform: 'node',
  format: 'cjs',
  write: false,
});
const compiled = new Module(path.join(root, 'tests/voice-chunk-stream.bundle.cjs'), module);
compiled.filename = path.join(root, 'tests/voice-chunk-stream.bundle.cjs');
compiled._compile(bundled.outputFiles[0].text, compiled.filename);
const { shouldStreamVoiceChunks, nextVoiceChunkStartFrame, chunkAudioUrl } = compiled.exports;

test('streams first-take chunks only when the job is a single candidate', () => {
  assert.equal(shouldStreamVoiceChunks({}), true);
  assert.equal(shouldStreamVoiceChunks({ candidates_total: 1 }), true);
  assert.equal(shouldStreamVoiceChunks({ candidates_total: 2 }), false);
  assert.equal(shouldStreamVoiceChunks({ candidates_total: 1, require_final_verification: true }), false);
  assert.equal(shouldStreamVoiceChunks({ candidates_total: 1, status: 'error' }), false);
  assert.equal(shouldStreamVoiceChunks({ candidates_total: 1, status: 'cancelled' }), false);
});

test('next sentence starts after the previous clip plus the engine pause', () => {
  assert.equal(nextVoiceChunkStartFrame(90, 300, 30), 99);
  assert.equal(nextVoiceChunkStartFrame(90, 300, 30, 0), 90);
  assert.equal(nextVoiceChunkStartFrame(90, 300, 30, 1000), 120);
});

test('chunk audio URL hits the per-sentence engine endpoint', () => {
  assert.equal(
    chunkAudioUrl('job-abc', 2),
    'http://127.0.0.1:7717/job/job-abc/chunk/2',
  );
});

test('voice client fetches each chunk and waitForJob awaits placement', () => {
  assert.match(client, /fetchChunkAsBase64/);
  assert.match(client, /\/job\/\$\{encodeURIComponent\(jobId\)\}\/chunk\/\$\{idx\}/);
  assert.match(client, /await onUpdate\?\.\(status\)/);
});

test('generate_voice places chunks during waitForJob instead of after the joined file', () => {
  assert.match(tools, /ingestReadyChunks/);
  assert.match(tools, /fetchChunkAsBase64\(job, index\)/);
  assert.match(tools, /Line 1 of \$\{total\} is on the timeline/);
  assert.match(tools, /you can play it while the rest generate/);
  const waitIdx = tools.indexOf('await waitForJob(');
  const ingestIdx = tools.indexOf('await ingestReadyChunks(s)');
  const joinedIdx = tools.indexOf('fetchAudioAsBase64(final.file)');
  assert.ok(waitIdx > 0 && ingestIdx > waitIdx, 'chunk ingest must run inside waitForJob');
  assert.ok(joinedIdx > ingestIdx, 'joined-file fetch is only the fallback after streaming');
  assert.match(tools, /streamChunks && placedAssets\.length > 0/);
});
