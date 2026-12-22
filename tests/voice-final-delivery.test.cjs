const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { buildSync } = require('esbuild');
const { shouldFinishAfterStream, engineGenerationLabel } = require('../electron/voiceJobSupersede.cjs');

const client = buildSync({ entryPoints: ['src/media/voiceClone.ts'], bundle: true,
  platform: 'node', format: 'cjs', write: false }).outputFiles[0].text;

test('renderer speech polling rejects review audio even when a WAV was written', async () => {
  const mod = { exports: {} };
  const status = { status: 'error', chunks_done: 2, chunks_total: 2, file: 'bad.wav',
    review_file: 'D:/review/bad.wav', error: 'Speech needs review: the last sentence is missing.' };
  vm.runInNewContext(client, {
    module: mod, exports: mod.exports, require,
    window: {}, fetch: async () => new Response(JSON.stringify(status)),
    Response, AbortController, DOMException, Error,
  });
  await assert.rejects(mod.exports.waitForJob('job'), /last sentence is missing/);
});

const source = fs.readFileSync('electron/voiceJobs.cjs', 'utf8');
const streaming = source.slice(source.indexOf('async function placeStreamedChunks('), source.indexOf('async function saveWav('));
const polling = source.slice(source.indexOf('async function pollEngineJob('), source.indexOf('function totalDoneMessage('));

function poll(status) {
  const run = vm.runInNewContext(`${streaming}\n${polling}\npollEngineJob`, {
    AbortController, Error, Date, Number, Math, setTimeout,
    pollAbortByJob: new Map(), throwIfCancelled() {},
    fetchJson: async () => status, reviewAudioFileName: s => s.file || s.review_file,
    patch: (job, fields) => Object.assign(job, fields), logLine() {},
    shouldFinishAfterStream, engineGenerationLabel,
    saveChunkWav: async () => { throw new Error('Unverified chunk was downloaded'); },
  });
  return run({ id: 'job', engineJobId: 'engine-job', streamChunks: true,
    streamedChunks: 2, chunksTotal: 2, requireFinalVerification: true });
}

test('durable jobs reject failed final verification even after all chunks rendered', async () => {
  await assert.rejects(poll({ status: 'error', chunks_done: 2, chunks_total: 2,
    require_final_verification: true, file: 'bad.wav', review_file: 'D:/review/bad.wav',
    error: 'Speech needs review: the final words are missing.' }), /final words are missing/);
});

test('durable checked jobs deliver the joined file without downloading provisional chunks', async () => {
  const result = await poll({ status: 'done', chunks_done: 2, chunks_total: 2,
    require_final_verification: true, file: 'verified.wav' });
  assert.equal(result.file, 'verified.wav');
  assert.equal(result.acceptedWithReview, false);
  assert.equal(result.streamedComplete, undefined);
});
