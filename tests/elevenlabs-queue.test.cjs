const test = require('node:test');
const assert = require('node:assert/strict');
const { createElevenLabsQueue } = require('../electron/elevenLabsQueue.cjs');

test('more than three ElevenLabs jobs wait and run in order as slots finish', async () => {
  const queue = createElevenLabsQueue(3);
  const started = [];
  const finish = [];
  const jobs = Array.from({ length: 7 }, (_, id) => queue.run(() => {
    started.push(id);
    return new Promise(resolve => { finish[id] = resolve; });
  }));
  await Promise.resolve();
  assert.deepEqual(started, [0, 1, 2]);
  assert.deepEqual(queue.getState(), { active: 3, waiting: 4, limit: 3 });
  finish[1](1);
  await jobs[1];
  await Promise.resolve();
  assert.deepEqual(started, [0, 1, 2, 3]);
  for (const id of [0, 2, 3, 4, 5, 6]) {
    if (!finish[id]) await Promise.resolve();
    finish[id](id);
    await jobs[id];
  }
  assert.equal(queue.getState().active, 0);
});

test('concurrency 429 requeues, lowers parallelism, and retries', async () => {
  const queue = createElevenLabsQueue(3);
  let calls = 0;
  let queued = 0;
  const result = await queue.run(() => {
    calls += 1;
    if (calls === 1) {
      const error = new Error('ElevenLabs 429: Too many concurrent requests.');
      error.status = 429;
      throw error;
    }
    return 'audio ready';
  }, { retryDelayMs: 1, onRateLimited: () => { queued += 1; } });
  assert.equal(result, 'audio ready');
  assert.equal(calls, 2);
  assert.equal(queued, 1);
  assert.equal(queue.getState().limit, 2);
});

test('queued cancellation releases its place; other 429 errors still fail', async () => {
  const queue = createElevenLabsQueue(1);
  let finish;
  const running = queue.run(() => new Promise(resolve => { finish = resolve; }));
  const controller = new AbortController();
  const queued = queue.run(() => 'should not start', { signal: controller.signal });
  controller.abort();
  await assert.rejects(queued, /cancelled/i);
  finish('done');
  await running;
  assert.deepEqual(queue.getState(), { active: 0, waiting: 0, limit: 1 });
  await assert.rejects(queue.run(() => {
    const error = new Error('ElevenLabs 429: Monthly quota exhausted.');
    error.status = 429;
    throw error;
  }), /quota exhausted/i);
});
