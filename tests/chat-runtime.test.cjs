const test = require('node:test');
const assert = require('node:assert/strict');
const { buildSync } = require('esbuild');
const vm = require('node:vm');
const path = require('node:path');

function loadRuntime() {
  const bundled = buildSync({
    entryPoints: [path.join(__dirname, '../src/ai/chatRuntime.ts')],
    bundle: true,
    write: false,
    platform: 'node',
    format: 'cjs',
  });
  const mod = { exports: {} };
  vm.runInNewContext(bundled.outputFiles[0].text, {
    module: mod,
    exports: mod.exports,
    require,
    AbortController,
    crypto,
    setInterval,
    clearInterval,
  });
  return mod.exports;
}

test('chat tasks survive without a mounted panel and only stop when asked', () => {
  const runtime = loadRuntime();
  const seen = [];
  const unsub = runtime.subscribeChatTasks(() => seen.push(runtime.getChatTasks().length));
  const { id, signal } = runtime.startChatTask('chat', 'Make a trailer');
  assert.equal(runtime.getChatTasks().length, 1);
  assert.equal(signal.aborted, false);
  runtime.setChatTaskProgress(id, 'Planning the edit…');
  assert.equal(runtime.getChatTasks()[0].progress, 'Planning the edit…');
  const unsub2 = runtime.subscribeChatTasks(() => {});
  unsub2();
  assert.equal(runtime.getChatTasks()[0].progress, 'Planning the edit…');
  assert.equal(signal.aborted, false);
  runtime.stopChatTask(id);
  assert.equal(signal.aborted, true);
  assert.match(runtime.getChatTasks()[0].progress, /Stopping/);
  runtime.dropChatTask(id);
  assert.equal(runtime.getChatTasks().length, 0);
  unsub();
});

test('voice tasks reuse a job id, expose the clip, and cancel through onAbort', () => {
  const runtime = loadRuntime();
  let aborted = 0;
  const { id, signal } = runtime.startChatTask('voice', 'Regenerate: hello', {
    id: 'job-1',
    clipId: 'clip-a',
    startFrame: 40,
    onAbort: () => {
      aborted += 1;
    },
  });
  assert.equal(id, 'job-1');
  runtime.startChatTask('voice', 'Regenerate: hello there', {
    id: 'job-1',
    clipId: 'clip-a',
  });
  assert.equal(runtime.getChatTasks().length, 1);
  assert.equal(runtime.getChatTasks()[0].title, 'Regenerate: hello there');
  assert.equal(runtime.getChatTasks()[0].clipId, 'clip-a');
  runtime.patchChatTask(id, { progress: 'Queued (1 ahead)' });
  assert.equal(runtime.getChatTasks()[0].progress, 'Queued (1 ahead)');
  runtime.stopChatTask(id);
  assert.equal(signal.aborted, true);
  assert.equal(aborted, 1);
  runtime.dropChatTask(id);
  assert.equal(runtime.getChatTasks().length, 0);
});
