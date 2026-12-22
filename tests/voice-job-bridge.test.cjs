const test = require('node:test');
const assert = require('node:assert/strict');
const { buildSync } = require('esbuild');
const vm = require('node:vm');
const path = require('node:path');

// Everything the bridge touches outside chatRuntime is stubbed: the store,
// preview audio and scrub cache are irrelevant to the task-list behaviour
// under test and would drag the whole app into the bundle. chatRuntime is
// bundled for real so the bridge and the test read one task list.
const STUB_BASENAMES = ['projectStore', 'projectScope', 'playbackHold', 'previewAudio', 'scrubCache', 'voiceLibrary', 'toast'];

function load() {
  const bundled = buildSync({
    stdin: {
      contents: [
        "export * as bridge from './src/media/voiceJobBridge';",
        "export * as runtime from './src/ai/chatRuntime';",
      ].join('\n'),
      resolveDir: path.join(__dirname, '..'),
      loader: 'ts',
    },
    bundle: true,
    write: false,
    platform: 'node',
    format: 'cjs',
    external: STUB_BASENAMES.map((name) => `*/${name}`),
  });
  const holds = [];
  const stubs = {
    projectStore: { useProjectStore: { getState: () => ({ clips: [] }), setState() {} } },
    projectScope: { normalizeProjectPath: (p) => String(p || '') },
    playbackHold: { silenceContextMedia() {} },
    previewAudio: { stopVoicePreviews() {} },
    scrubCache: {
      holdScrubWarming: (k) => holds.push(`hold:${k}`),
      releaseScrubWarming: (k) => holds.push(`release:${k}`),
    },
    voiceLibrary: { openProjectPath: () => '' },
    toast: { toast() {} },
  };
  const timeouts = new Map();
  let nextTimer = 1;
  const cancelled = [];
  let pushJob = null;
  let listed = [];
  const win = {
    setTimeout: (fn, ms) => {
      const id = nextTimer++;
      timeouts.set(id, { fn, ms });
      return id;
    },
    clearTimeout: (id) => timeouts.delete(id),
    setInterval: () => 0,
    clearInterval: () => {},
    cuetwin: {
      onVoiceJob: (handler) => {
        pushJob = handler;
        return () => {};
      },
      listVoiceJobs: async () => listed,
      cancelVoiceJob: async (id) => {
        cancelled.push(id);
        return { ok: true };
      },
    },
  };
  const mod = { exports: {} };
  vm.runInNewContext(bundled.outputFiles[0].text, {
    module: mod,
    exports: mod.exports,
    require: (spec) => {
      const base = path.basename(spec).replace(/\.[cm]?[jt]s$/, '');
      if (stubs[base]) return stubs[base];
      return require(spec);
    },
    window: win,
    crypto,
    AbortController,
    setInterval,
    clearInterval,
    Date,
    console,
  });
  const { bridge, runtime } = mod.exports;
  const off = bridge.installVoiceJobBridge();
  return {
    bridge,
    runtime,
    holds,
    timeouts,
    cancelled,
    off,
    push: (job) => pushJob(job),
    setList: (jobs) => {
      listed = jobs;
    },
    // The poll interval is stubbed out; re-installing runs one reconcile pass.
    reconcile: async () => {
      bridge.installVoiceJobBridge();
      await new Promise((r) => setImmediate(r));
    },
    fireTimers: () => {
      for (const [id, { fn }] of [...timeouts]) {
        timeouts.delete(id);
        fn();
      }
    },
  };
}

function job(overrides) {
  return {
    id: 'job-1',
    status: 'generating',
    statusMessage: '',
    chunksDone: 0,
    chunksTotal: 2,
    eta: null,
    error: null,
    createdAt: 1,
    startedAt: 1,
    projectPath: '',
    replaceClipId: null,
    wavPath: null,
    placedClipId: null,
    resultFile: null,
    scriptPreview: 'Hello there',
    ...overrides,
  };
}

test('a failed take keeps its row with the error until the hold timer clears it', () => {
  const t = load();
  t.push(job({ status: 'generating' }));
  assert.equal(t.runtime.getChatTasks().length, 1);
  t.push(job({ status: 'error', error: 'Voice engine returned 500' }));
  const tasks = t.runtime.getChatTasks();
  assert.equal(tasks.length, 1, 'row survives the terminal update');
  assert.equal(tasks[0].progress, 'Voice engine returned 500');
  assert.equal(tasks[0].kind, 'voice');
  // Hold was lengthened from 30 s to 90 s (SETTLED_TASK_TTL_MS) on purpose.
  const hold = [...t.timeouts.values()].find((x) => x.ms === 90_000);
  assert.ok(hold, 'a 90 s dismiss timer is armed');
  t.fireTimers();
  assert.equal(t.runtime.getChatTasks().length, 0, 'timer removes the row');
  t.off();
});

test('Stop closes a running take at once and its cancel leaves no row', async () => {
  const t = load();
  t.push(job({ status: 'generating' }));
  t.runtime.stopChatTask('job-1');
  assert.deepEqual(t.cancelled, ['job-1'], 'the job is cancelled in main');
  assert.equal(t.runtime.getChatTasks().length, 0, 'the row closes immediately');
  // Main may still list it as running for a beat, then confirms the cancel.
  t.setList([job({ status: 'generating' })]);
  await t.reconcile();
  assert.equal(t.runtime.getChatTasks().length, 0, 'the poll does not rebuild it');
  t.push(job({ status: 'cancelled' }));
  assert.equal(t.runtime.getChatTasks().length, 0, 'no "Cancelled." row');
  assert.equal(t.timeouts.size, 0, 'no hold timer');
  t.off();
});

test('a take cancelled elsewhere closes its row without a hold', () => {
  const t = load();
  t.push(job({ id: 'job-2', status: 'generating' }));
  assert.equal(t.runtime.getChatTasks().length, 1);
  t.push(job({ id: 'job-2', status: 'cancelled' }));
  assert.equal(t.runtime.getChatTasks().length, 0);
  assert.equal(t.timeouts.size, 0);
  t.off();
});

test('Stop on a held failure dismisses it without another cancel', () => {
  const t = load();
  t.push(job({ id: 'job-3', status: 'generating' }));
  t.push(job({ id: 'job-3', status: 'error', error: 'boom' }));
  assert.equal(t.runtime.getChatTasks().length, 1, 'failures keep their row');
  t.runtime.stopChatTask('job-3');
  assert.equal(t.runtime.getChatTasks().length, 0);
  assert.deepEqual(t.cancelled, [], 'no cancel IPC for a dead job');
  assert.equal(t.timeouts.size, 0, 'dismiss timer cleared');
  t.off();
});

test('the list poll neither drops a held row nor resurrects a dismissed one', async () => {
  const t = load();
  t.push(job({ status: 'error', error: 'boom' }));
  assert.equal(t.runtime.getChatTasks().length, 1);
  // The poll reports only live jobs; the held row is not in that list and
  // must survive anyway. It also replays the terminal job itself.
  t.setList([job({ status: 'error', error: 'boom' })]);
  await t.reconcile();
  assert.equal(t.runtime.getChatTasks().length, 1, 'held row survives the poll');
  assert.equal(t.runtime.getChatTasks()[0].progress, 'boom');
  t.fireTimers();
  assert.equal(t.runtime.getChatTasks().length, 0);
  // Late echoes after dismissal, from the push channel or the poll, stay gone.
  t.push(job({ status: 'error', error: 'boom' }));
  await t.reconcile();
  assert.equal(t.runtime.getChatTasks().length, 0);
  t.off();
});

test('a stale failed job replayed by the list on a fresh session makes no row', async () => {
  const t = load();
  // Main never prunes its job list: every take that ever failed comes back
  // through the poll on launch. None of them ended on this session's watch.
  t.setList([
    job({ id: 'old-1', status: 'error', error: 'old failure', scriptPreview: 'old take a' }),
    job({ id: 'old-2', status: 'cancelled', scriptPreview: 'old take b' }),
    job({ id: 'old-3', status: 'done', scriptPreview: 'old take c' }),
  ]);
  await t.reconcile();
  assert.equal(t.runtime.getChatTasks().length, 0);
  assert.equal(t.timeouts.size, 0, 'no dismiss timers armed');
  // A job the poll saw running and then failing did end here, so it is held.
  t.setList([job({ id: 'new-1', status: 'generating', scriptPreview: 'new take' })]);
  await t.reconcile();
  assert.equal(t.runtime.getChatTasks().length, 1);
  t.setList([job({ id: 'new-1', status: 'error', error: 'engine died', scriptPreview: 'new take' })]);
  await t.reconcile();
  assert.equal(t.runtime.getChatTasks().length, 1);
  assert.equal(t.runtime.getChatTasks()[0].progress, 'engine died');
  assert.equal(t.runtime.getChatTasks()[0].settled, true);
  t.off();
});

test('a held row is marked settled so nothing counts it as work in flight', () => {
  const t = load();
  t.push(job({ status: 'generating' }));
  assert.equal(t.runtime.getChatTasks()[0].settled, undefined);
  t.push(job({ status: 'error', error: 'boom' }));
  const [row] = t.runtime.getChatTasks();
  assert.equal(row.settled, true);
  assert.equal(row.progress, 'boom');
  assert.equal(row.kind, 'voice');
  t.off();
});

test('the list poll leaves chat speech rows alone and still drops vanished main jobs', async () => {
  const t = load();
  // Chat Approve speech runs in the renderer: a voice row main never lists.
  const chat = t.runtime.startChatTask('voice', 'So I am in the Meshy workspace');
  try {
    t.push(job({ id: 'main-1', status: 'generating' }));
    assert.equal(t.runtime.getChatTasks().length, 2);
    t.setList([]);
    await t.reconcile();
    // Array.from builds the array in this realm; the bundle runs in its own vm context.
    const ids = Array.from(t.runtime.getChatTasks(), (task) => task.id);
    assert.deepEqual(ids, [chat.id], 'chat speech row survives; the vanished main job is dropped');
    assert.equal(chat.signal.aborted, false, 'its Stop handle still works');
  } finally {
    // Clear the row so the runtime's real clock interval stops and node can exit.
    t.runtime.dropChatTask(chat.id);
    t.off();
  }
});

// Behaviour changed on purpose: a finished take keeps a *settled* row (so Find
// stays available) instead of vanishing; it is not counted as work in flight.
test('done jobs leave a settled row, stop counting as running and release the scrub hold', () => {
  const t = load();
  try {
    t.push(job({ status: 'generating' }));
    assert.equal(t.bridge.isVoiceJobRunning(), true);
    assert.deepEqual(t.holds, ['hold:voice-job']);
    t.push(job({ status: 'done' }));
    const rows = t.runtime.getChatTasks();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].settled, true);
    assert.equal(t.bridge.isVoiceJobRunning(), false);
    assert.deepEqual(t.holds, ['hold:voice-job', 'release:voice-job']);
  } finally {
    t.runtime.dropChatTask('job-1');
    t.off();
  }
});
