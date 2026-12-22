const test = require('node:test');
const assert = require('node:assert/strict');
const {
  shouldApplyJobEvent,
  engineWaitStatusMessage,
  shouldFinishAfterStream,
  generatingProgressLabel,
} = require('../electron/voiceJobSupersede.cjs');

test('a cancelled first take cannot replace the regenerating take in the UI', () => {
  const current = { id: 'job-2', status: 'starting', startedAt: 200 };
  assert.equal(
    shouldApplyJobEvent(current, { id: 'job-1', status: 'cancelled', startedAt: 100 }),
    false,
  );
  assert.equal(
    shouldApplyJobEvent(current, { id: 'job-2', status: 'generating', startedAt: 200 }),
    true,
  );
});

test('same-clip restart is not labelled queued when nothing else is running', () => {
  assert.equal(
    engineWaitStatusMessage({ replaceClipId: 'clip-1' }, 0),
    'Stopping the previous take...',
  );
  assert.equal(
    engineWaitStatusMessage({ replaceClipId: 'clip-1' }, 1),
    'Queued on the voice engine...',
  );
  assert.equal(engineWaitStatusMessage({ replaceClipId: null }, 0), 'Starting...');
});

test('streamed chunks finish the job without waiting on engine done', () => {
  assert.equal(
    shouldFinishAfterStream({ streamChunks: true, streamedChunks: 1, chunksTotal: 1 }, { chunks_total: 1 }),
    true,
  );
  assert.equal(
    shouldFinishAfterStream({ streamChunks: true, streamedChunks: 1, chunksTotal: 2 }, { chunks_total: 2 }),
    false,
  );
  assert.equal(
    shouldFinishAfterStream({ streamChunks: false, streamedChunks: 1, chunksTotal: 1 }, { chunks_total: 1 }),
    false,
  );
  assert.equal(
    shouldFinishAfterStream({ streamChunks: true, streamedChunks: 1, chunksTotal: 1 },
      { chunks_total: 1, require_final_verification: true }),
    false,
  );
});

test('failed or cancelled speech never succeeds because its chunks were rendered', () => {
  const job = { streamChunks: true, streamedChunks: 1, chunksTotal: 1 };
  for (const status of ['error', 'cancelled']) {
    assert.equal(shouldFinishAfterStream(job, { status, chunks_total: 1 }), false);
  }
});

test('generating label identifies the active segment without claiming it is ready', () => {
  assert.equal(
    generatingProgressLabel({ chunksTotal: 1, chunksDone: 0, chunksRendered: 0, statusMessage: 'Generating...' }),
    'Generating segment 1/1...',
  );
  assert.equal(
    generatingProgressLabel({ chunksTotal: 1, chunksDone: 1, statusMessage: 'Take is on the timeline...' }),
    'Take is on the timeline...',
  );
});

test('an older checking message is shown as segment generation', () => {
  assert.equal(generatingProgressLabel({ chunksTotal: 3, chunksDone: 1, chunksRendered: 3,
    statusMessage: 'Checking speech... 1/3' }), 'Generating segment 2/3...');
});
