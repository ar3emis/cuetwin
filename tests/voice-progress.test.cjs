const test = require('node:test');
const assert = require('node:assert/strict');
const { buildSync } = require('esbuild');
const Module = require('node:module');
const path = require('node:path');
const built = buildSync({ entryPoints: ['src/media/voiceClone.ts'], bundle: true, platform: 'node', format: 'cjs', write: false });
const compiled = new Module(path.join(__dirname, 'voice-progress.bundle.cjs'), module);
compiled.filename = compiled.id;
compiled._compile(built.outputFiles[0].text, compiled.filename);
const { displayedVoiceProgress } = compiled.exports;
const { engineGenerationLabel } = require('../electron/voiceJobSupersede.cjs');

test('long first GPU batch is not Generating 0', () => {
  const started = displayedVoiceProgress({
    status: 'running',
    phase: 'generating',
    chunks_done: 0,
    chunks_total: 23,
    chunks_rendered: 0,
  });
  assert.equal(started.label, 'Generating segment 1/23...');
  assert.equal(started.done, 0, 'a segment being generated is not ready');
  const midBatch = displayedVoiceProgress({
    status: 'running',
    phase: 'generating',
    chunks_done: 0,
    chunks_total: 23,
    chunks_rendered: 8,
    active_chunk: 7,
  });
  assert.equal(midBatch.label, 'Generating segment 8/23...');
  const checking = displayedVoiceProgress({
    status: 'running',
    phase: 'verifying',
    chunks_done: 3,
    chunks_total: 23,
    chunks_rendered: 23,
    active_chunk: 7,
  });
  assert.equal(checking.label, 'Generating segment 8/23...');
  assert.equal(checking.done, 3, 'rendered segments still need their checks');
});

test('synthesis, checking and retries stay on the same segment in both app paths', () => {
  for (let segment = 0; segment < 3; segment++) {
    for (const phase of ['generating', 'verifying', 'generating', 'verifying']) {
      const status = { status: 'running', phase, chunks_total: 3, chunks_done: segment,
        active_chunk: segment, chunks_rendered: phase === 'verifying' ? segment + 1 : segment, attempt: 1 };
      const displayed = displayedVoiceProgress(status);
      assert.equal(displayed.label, `Generating segment ${segment + 1}/3...`);
      assert.equal(engineGenerationLabel(status), displayed.label);
      assert.equal(displayed.done, segment);
    }
  }
  const done = displayedVoiceProgress({ status: 'done', chunks_total: 3, chunks_done: 3 });
  assert.equal(done.label, 'Speech ready.');
  assert.equal(done.done, 3);
});

test('generation counters use completed segments when the active segment is missing', () => {
  const status = { chunks_total: 5, chunks_done: 2, chunks_rendered: 5, phase: 'verifying' };
  assert.equal(displayedVoiceProgress(status).label, 'Generating segment 3/5...');
  assert.equal(engineGenerationLabel(status), 'Generating segment 3/5...');
  assert.equal(displayedVoiceProgress({ status: 'queued' }).label, 'Waiting for the voice engine...');
});
