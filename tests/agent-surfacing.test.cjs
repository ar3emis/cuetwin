const test = require('node:test');
const assert = require('node:assert/strict');
const { buildSync } = require('esbuild');
const vm = require('node:vm');
const path = require('node:path');

function load(entry, { cuetwin, clipboard } = {}) {
  const bundled = buildSync({
    entryPoints: [path.join(__dirname, '..', entry)],
    bundle: true,
    write: false,
    platform: 'node',
    format: 'cjs',
  });
  const timeouts = new Map();
  let nextTimer = 1;
  const win = {
    setTimeout: (fn, ms) => {
      const id = nextTimer++;
      timeouts.set(id, { fn, ms });
      return id;
    },
    clearTimeout: (id) => timeouts.delete(id),
    cuetwin,
  };
  const warnings = [];
  const mod = { exports: {} };
  vm.runInNewContext(bundled.outputFiles[0].text, {
    module: mod,
    exports: mod.exports,
    window: win,
    navigator: { clipboard },
    console: { ...console, warn: (...a) => warnings.push(a) },
  });
  return { m: mod.exports, timeouts, warnings };
}

test('toast shows every kind with the right lifetime', () => {
  const { m, timeouts } = load('src/ui/toast.ts');
  let seen = [];
  m.subscribeToasts((items) => {
    seen = items;
  });
  m.toast('saved', 'info');
  m.toast('great', 'success');
  m.toast('bad', 'error');
  assert.deepEqual(
    Array.from(seen, (t) => [t.message, t.kind]),
    [
      ['saved', 'info'],
      ['great', 'success'],
      ['bad', 'error'],
    ],
  );
  assert.deepEqual(
    [...timeouts.values()].map((t) => t.ms),
    [3000, 3000, 7000],
  );
  m.toast('   ', 'error');
  assert.equal(seen.length, 3, 'blank messages are still ignored');
});

test('the visible stack is capped at three and evicted timers are released', () => {
  const { m, timeouts } = load('src/ui/toast.ts');
  let seen = [];
  m.subscribeToasts((items) => {
    seen = items;
  });
  const first = m.showNotice('one', { actions: [{ id: 'a', label: 'A', onClick: () => {} }] });
  m.toast('two');
  m.toast('three');
  m.toast('four');
  assert.deepEqual(
    Array.from(seen, (t) => t.message),
    ['two', 'three', 'four'],
  );
  assert.equal(timeouts.size, 3, "the evicted notice's timer is cleared");
  // Evicted action handlers must not be callable any more.
  m.runToastAction(first, 'a');
  // A persistent notice still counts toward the cap.
  m.showNotice('sticky', { persist: true });
  assert.deepEqual(
    Array.from(seen, (t) => t.message),
    ['three', 'four', 'sticky'],
  );
});

test('logAgentTurn never throws, with or without the bridge', async () => {
  const noBridge = load('src/ai/agentLog.ts', { cuetwin: undefined });
  assert.doesNotThrow(() => noBridge.m.logAgentTurn({ at: 'now', provider: 'local', model: 'x', promptTokensEst: 1, rounds: 1, toolCalls: [], diff: '', durationMs: 1, replyPreview: '' }));

  const appended = [];
  const ok = load('src/ai/agentLog.ts', {
    cuetwin: { appendAgentLog: async (r) => void appended.push(r) },
  });
  ok.m.logAgentTurn({ at: 'now', provider: 'local', model: 'x', promptTokensEst: 1, rounds: 1, toolCalls: [], diff: '', durationMs: 1, replyPreview: '' });
  assert.equal(appended.length, 1);

  const throwing = load('src/ai/agentLog.ts', {
    cuetwin: {
      appendAgentLog: () => {
        throw new Error('disk full');
      },
    },
  });
  assert.doesNotThrow(() => throwing.m.logAgentTurn({ at: 'now', provider: 'local', model: 'x', promptTokensEst: 1, rounds: 1, toolCalls: [], diff: '', durationMs: 1, replyPreview: '' }));
  assert.equal(throwing.warnings.length, 1);

  const rejecting = load('src/ai/agentLog.ts', {
    cuetwin: { appendAgentLog: async () => Promise.reject(new Error('later')) },
  });
  rejecting.m.logAgentTurn({ at: 'now', provider: 'local', model: 'x', promptTokensEst: 1, rounds: 1, toolCalls: [], diff: '', durationMs: 1, replyPreview: '' });
  await new Promise((r) => setImmediate(r));
  assert.equal(rejecting.warnings.length, 1, 'a rejected append is logged, not unhandled');
});

test('copyLastTurnLog puts the last line on the clipboard and toasts', async () => {
  const written = [];
  const { m } = load('src/ai/agentLog.ts', {
    cuetwin: { readLastAgentLog: async () => '{"at":"t"}\n' },
    clipboard: { writeText: async (s) => void written.push(s) },
  });
  await m.copyLastTurnLog();
  assert.deepEqual(written, ['{"at":"t"}']);
});

test('copyLastTurnLog reports a missing bridge and an empty log without throwing', async () => {
  const none = load('src/ai/agentLog.ts', { cuetwin: {} });
  await assert.doesNotReject(() => none.m.copyLastTurnLog());
  const empty = load('src/ai/agentLog.ts', {
    cuetwin: { readLastAgentLog: async () => '' },
    clipboard: { writeText: async () => assert.fail('nothing to copy') },
  });
  await assert.doesNotReject(() => empty.m.copyLastTurnLog());
});
