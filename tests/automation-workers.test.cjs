const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { createAutomationServer } = require('../electron/automation.cjs');
const { createWorkerPool, normalizeProjectPath } = require('../electron/automationWorkers.cjs');

const PROJECT_A = path.resolve('G:/Video Files/CueTwin/Meshy/Meshy.cuetwin.json');
const PROJECT_B = path.resolve('G:/Video Files/CueTwin/House/House.cuetwin.json');

test('background lanes run beside the front lane; state and calls route by project', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cuetwin-lanes-'));
  let finishFront, finishBack, cancelledBack;
  const backCalls = [];
  const lane = {
    key: `background:${normalizeProjectPath(PROJECT_A)}`,
    dispatch: (method, body) => {
      if (method === 'state') return { context: { projectPath: PROJECT_A, revision: 7 } };
      backCalls.push(body.name);
      return new Promise(resolve => { finishBack = resolve; });
    },
    cancel: id => { cancelledBack = id; },
  };
  const api = await createAutomationServer({
    userData: dir,
    dispatch: (method) => method === 'state'
      ? { context: { projectPath: PROJECT_B, revision: 1 } }
      : new Promise(resolve => { finishFront = resolve; }),
    route: async project => (project === PROJECT_A ? lane : null),
  });
  const { url, token, session } = api.discovery;
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const post = body => fetch(url + '/v1/call', { method: 'POST', headers, body: JSON.stringify(body) });
  try {
    const front = await (await fetch(url + '/v1/state', { headers })).json();
    assert.equal(front.lane, 'front');
    assert.equal(front.context.projectPath, PROJECT_B);
    const back = await (await fetch(url + `/v1/state?project=${encodeURIComponent(PROJECT_A)}`, { headers })).json();
    assert.equal(back.lane, lane.key);
    assert.equal(back.context.revision, 7);
    // A project the router sends to the front reads the front state.
    assert.equal((await (await fetch(url + `/v1/state?project=${encodeURIComponent(PROJECT_B)}`, { headers })).json()).lane, 'front');

    assert.equal((await post({ name: 'undo', arguments: {}, session, requestId: 'front-job-0001' })).status, 202);
    // The front lane is busy, yet the background project takes a command at once.
    const started = await post({ name: 'place_clips', arguments: {}, session, project: PROJECT_A, requestId: 'back-job-0001' });
    assert.equal(started.status, 202);
    assert.equal((await started.json()).lane, lane.key);
    // One command at a time per lane.
    assert.equal((await post({ name: 'undo', arguments: {}, session, project: PROJECT_A, requestId: 'back-job-0002' })).status, 409);
    assert.equal((await post({ name: 'undo', arguments: {}, session, requestId: 'front-job-0002' })).status, 409);
    // Cancel goes to the lane that runs the job.
    await fetch(url + '/v1/jobs/back-job-0001', { method: 'DELETE', headers });
    assert.equal(cancelledBack, 'back-job-0001');
    finishBack({ ok: true }); finishFront({ ok: true });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal((await (await fetch(url + '/v1/jobs/back-job-0001', { headers })).json()).status, 'completed');
    assert.deepEqual(backCalls, ['place_clips']);
    assert.equal((await post({ name: 'undo', arguments: {}, session, project: 42, requestId: 'bad-proj-0001' })).status, 400);
  } finally { api.close(); }
});

test('without a router a named project is refused instead of silently editing the front one', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cuetwin-lanes-'));
  let calls = 0;
  const api = await createAutomationServer({ userData: dir, dispatch: () => { calls++; return { ok: true }; } });
  const { url, token, session } = api.discovery;
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  try {
    const res = await fetch(url + '/v1/call', { method: 'POST', headers, body: JSON.stringify({ name: 'undo', arguments: {}, session, project: PROJECT_A, requestId: 'no-route-0001' }) });
    assert.equal(res.status, 501);
    assert.equal(calls, 0);
  } finally { api.close(); }
});

test('legacy open and context-only edits stay in the background without navigating the front editor', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cuetwin-routing-'));
  const frontCalls = [], backCalls = [];
  const context = { projectPath: PROJECT_A, sequenceId: 'section-a', revision: 2 };
  const lane = {
    key: 'background:a',
    dispatch: (method, body) => {
      backCalls.push({ method, body });
      return method === 'state' ? { context } : { ok: true, context };
    },
    cancel() {},
  };
  const api = await createAutomationServer({ userData: dir,
    dispatch: (method, body) => { frontCalls.push({ method, body }); return { context: { projectPath: PROJECT_B } }; },
    route: async project => project === PROJECT_A ? lane : null,
  });
  const { url, token, session } = api.discovery;
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const call = async body => {
    const response = await fetch(url + '/v1/call', { method: 'POST', headers, body: JSON.stringify({ session, ...body }) });
    const started = await response.json();
    if (response.status !== 202) return { status: response.status, job: started };
    for (let attempt = 0; attempt < 50; attempt++) {
      const job = await (await fetch(url + '/v1/jobs/' + started.id, { headers })).json();
      if (job.status !== 'running') return { status: response.status, job };
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw new Error('Job did not finish');
  };
  try {
    const opened = await call({ name: 'open_project', arguments: { path: PROJECT_A }, context: { projectPath: PROJECT_B }, requestId: 'legacy-open-0001' });
    assert.equal(opened.job.status, 'completed');
    assert.deepEqual(opened.job.result.context, context);
    const edit = await call({ name: 'switch_sequence', arguments: { id: 'section-next' }, context, requestId: 'legacy-edit-0001' });
    assert.equal(edit.job.status, 'completed');
    assert.equal(edit.job.lane, lane.key);
    assert.deepEqual(backCalls.map(c => c.method), ['state', 'call']);
    assert.deepEqual(frontCalls, []);
    assert.equal((await call({ name: 'undo', project: PROJECT_B, context, requestId: 'mismatch-0001' })).status, 409);
    assert.equal((await call({ name: 'open_project', arguments: { path: PROJECT_A }, project: PROJECT_B, requestId: 'bad-open-0001' })).status, 400);
    assert.equal((await call({ name: 'open_project', arguments: {}, requestId: 'empty-open-0001' })).status, 400);
  } finally { api.close(); }
});

/** Just enough of Electron to drive the pool: windows are EventEmitters with a webContents that records sends. */
function fakeElectron() {
  const ipc = new EventEmitter();
  const handlers = new Map();
  const ipcMain = {
    on: (ch, fn) => ipc.on(ch, fn),
    removeListener: (ch, fn) => ipc.removeListener(ch, fn),
    handle: (ch, fn) => handlers.set(ch, fn),
    removeHandler: ch => handlers.delete(ch),
  };
  const windows = [];
  class BrowserWindow extends EventEmitter {
    constructor(opts) {
      super();
      this.opts = opts;
      this.destroyed = false;
      const self = this;
      this.webContents = Object.assign(new EventEmitter(), {
        sent: [],
        send(channel, payload) { this.sent.push({ channel, payload }); },
        isDestroyed: () => self.destroyed,
      });
      windows.push(this);
    }
    isDestroyed() { return this.destroyed; }
    destroy() { this.destroyed = true; this.emit('closed'); }
  }
  const session = { fromPartition: name => ({ name, protocol: { registerFileProtocol() {} } }) };
  return { ipc, handlers, ipcMain, windows, BrowserWindow, session };
}

test('a stalled optional preference read does not prevent a background editor from starting', async () => {
  const fx = fakeElectron();
  const pool = createWorkerPool({
    BrowserWindow: fx.BrowserWindow, session: fx.session, ipcMain: fx.ipcMain,
    preload: 'preload.cjs', loadWorker: () => Promise.resolve(),
    getEditorStorage: () => new Promise(() => {}),
  });
  try {
    const lane = pool.lane(PROJECT_A);
    await new Promise(resolve => setImmediate(resolve));
    const win = fx.windows[0];
    const started = Date.now();
    const init = await fx.handlers.get('automation:workerInit')({ sender: win.webContents });
    assert.equal(init.ok, true);
    assert.equal(init.projectPath, PROJECT_A);
    assert.deepEqual(init.storage, {});
    assert.ok(Date.now() - started < 3000, 'Preferences held the editor startup');
    fx.ipc.emit('automation:ready', { sender: win.webContents });
    assert.ok(await lane);
  } finally { pool.dispose(); }
});

test('worker pool: one hidden editor per project, own storage, heartbeats, handoff back to the editor', async () => {
  const fx = fakeElectron();
  const saved = [];
  const pool = createWorkerPool({
    BrowserWindow: fx.BrowserWindow, session: fx.session, ipcMain: fx.ipcMain,
    preload: 'preload.cjs',
    loadWorker: () => Promise.resolve(),
    getEditorStorage: () => ({ cuetwin_selected_voice: 'sameek', cuetwin_project_v1: '{"huge":1}', cuetwin_opened_path: 'C:/other.cuetwin.json', big: 'x'.repeat(70000) }),
    onSaved: p => saved.push(p),
  });
  try {
    const lanePromise = pool.lane(PROJECT_A);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(fx.windows.length, 1);
    const win = fx.windows[0];
    assert.equal(win.opts.show, false);
    assert.match(win.opts.webPreferences.partition, /^automation-worker-/);
    // The worker asks main which project it holds; preferences come along, the
    // editor's own project keys and oversized values do not.
    const init = await fx.handlers.get('automation:workerInit')({ sender: win.webContents });
    assert.equal(init.projectPath, PROJECT_A);
    assert.deepEqual(Object.keys(init.storage), ['cuetwin_selected_voice']);
    fx.ipc.emit('automation:ready', { sender: win.webContents });
    const lane = await lanePromise;
    // The same project reuses its worker.
    assert.equal((await pool.lane(PROJECT_A)).key, lane.key);
    assert.equal(fx.windows.length, 1);

    const call = lane.dispatch('call', { requestId: 'job-1', name: 'place_clips' });
    const request = win.webContents.sent.find(m => m.channel === 'automation:request');
    assert.equal(request.payload.id, 'job-1');
    fx.ipc.emit('automation:reply', { sender: win.webContents }, { id: 'job-1', heartbeat: true });
    // Another window's reply for the same id is ignored.
    fx.ipc.emit('automation:reply', { sender: {} }, { id: 'job-1', result: { wrong: true } });

    // Handoff waits for the running command, then closes the worker.
    let handed = null;
    const handoff = pool.handoff(PROJECT_A).then(r => { handed = r; });
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.equal(handed, null);
    assert.equal(win.destroyed, false);
    fx.ipc.emit('automation:workerSaved', { sender: win.webContents }, PROJECT_A);
    assert.deepEqual(saved, [PROJECT_A]);
    fx.ipc.emit('automation:reply', { sender: win.webContents }, { id: 'job-1', result: { ok: true } });
    assert.deepEqual(await call, { ok: true });
    await handoff;
    assert.deepEqual(handed, { ok: true, held: true });
    assert.equal(win.destroyed, true);
    // While the editor switches to it, the project routes to the editor.
    assert.equal(pool.claimedByEditor(PROJECT_A), true);
    assert.equal(pool.claimedByEditor(PROJECT_B), false);
    await assert.rejects(lane.dispatch('call', { requestId: 'job-2', name: 'undo' }), /handed back/);
    assert.deepEqual(await pool.handoff(PROJECT_B), { ok: true, held: false });
  } finally { pool.dispose(); }
});

test('handoff opens a project while its snapshot export finishes independently', async () => {
  const fx = fakeElectron();
  const pool = createWorkerPool({ BrowserWindow: fx.BrowserWindow, session: fx.session, ipcMain: fx.ipcMain, preload: 'p', loadWorker: () => Promise.resolve() });
  try {
    const opening = pool.lane(PROJECT_A);
    await new Promise(resolve => setImmediate(resolve));
    const win = fx.windows[0];
    fx.ipc.emit('automation:ready', { sender: win.webContents });
    const lane = await opening;
    const exportJob = lane.dispatch('call', { requestId: 'export-1', name: 'export_timeline' });
    assert.deepEqual(await pool.handoff(PROJECT_A), { ok: true, held: true });
    assert.equal(win.destroyed, false);
    assert.equal(pool.list().length, 0);
    assert.equal(pool.frontLane(PROJECT_A, 'visible'), null);
    await assert.rejects(lane.dispatch('call', { requestId: 'edit-1', name: 'place_clips' }), /handed back/);
    fx.ipc.emit('automation:reply', { sender: win.webContents }, { id: 'export-1', progress: 'Rendering' });
    fx.ipc.emit('automation:reply', { sender: win.webContents }, { id: 'export-1', result: { ok: true, outputPath: 'result.mp4' } });
    assert.deepEqual(await exportJob, { ok: true, outputPath: 'result.mp4' });
    assert.equal(win.destroyed, true);
  } finally { pool.dispose(); }
});

test('worker pool refuses non-project paths and reports a worker that cannot open its project', async () => {
  const fx = fakeElectron();
  const pool = createWorkerPool({ BrowserWindow: fx.BrowserWindow, session: fx.session, ipcMain: fx.ipcMain, preload: 'p', loadWorker: () => Promise.resolve() });
  try {
    await assert.rejects(pool.lane('relative/path.cuetwin.json'), /absolute path/);
    await assert.rejects(pool.lane(path.resolve('C:/x/notes.txt')), /absolute path/);
    const pending = pool.lane(PROJECT_B);
    await new Promise(resolve => setImmediate(resolve));
    fx.ipc.emit('automation:workerFailed', { sender: fx.windows[0].webContents }, 'Not a CueTwin project file.');
    await assert.rejects(pending, /Not a CueTwin project file/);
    assert.equal(fx.windows[0].destroyed, true);
    assert.equal(pool.list().length, 0);
  } finally { pool.dispose(); }
});

// ---- hidden editors for a timeline of the project that IS in front ---------

const tick = () => new Promise(resolve => setImmediate(resolve));
async function until(check, what = 'condition') {
  for (let i = 0; i < 400; i++) {
    const value = check();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  throw new Error(`Timed out waiting for ${what}`);
}
const requestsTo = win => win.webContents.sent.filter(m => m.channel === 'automation:request').map(m => m.payload);
/** Answer the oldest unanswered request of a kind, as the hidden editor's window would. */
async function answer(fx, win, match, result, answered) {
  const request = await until(() => requestsTo(win).find(r => !answered.has(r.id) && match(r)), 'a request to the hidden editor');
  answered.add(request.id);
  fx.ipc.emit('automation:reply', { sender: win.webContents }, { id: request.id, result });
  return request;
}

/** The editor window, as the pool sees it: it holds PROJECT_A with `visible` on screen. */
function fakeFront(visible = 'main') {
  const calls = [];
  const front = {
    calls,
    visible,
    replies: {},
    request: async (method, body) => {
      calls.push({ method, body });
      if (front.replies[method]) return front.replies[method](body);
      if (method === 'state') return { context: { projectPath: PROJECT_A, sequenceId: front.visible, revision: 5 } };
      if (method === 'shadowSync') return { ok: true, mode: 'hard', sequenceId: body.sequenceId, baseKey: 'k1', snapshot: {} };
      if (method === 'shadowMerge') return { ok: true, baseKey: 'k2', saved: true };
      if (method === 'shadowCreateSection') return { ok: true, id: 'made-1', name: body.name || 'Section 1' };
      if (method === 'shadowRenameSequence') return { ok: true, id: body.id, name: body.name };
      return { ok: true };
    },
    of: method => calls.filter(c => c.method === method).map(c => c.body),
  };
  return front;
}

function shadowPool() {
  const fx = fakeElectron();
  const saved = [];
  const pool = createWorkerPool({ BrowserWindow: fx.BrowserWindow, session: fx.session, ipcMain: fx.ipcMain, preload: 'preload.cjs', loadWorker: () => Promise.resolve(), onSaved: p => saved.push(p) });
  const front = fakeFront();
  pool.setFront(front.request);
  const answered = new Set();
  /** Run a switch_sequence that opens (or retargets) the hidden editor and play the window's part. */
  const open = async (sequenceId, requestId) => {
    const lane = pool.frontLane(PROJECT_A, front.visible, { name: 'switch_sequence', arguments: { id: sequenceId }, context: { projectPath: PROJECT_A, sequenceId: front.visible, revision: 5 } });
    const before = fx.windows.filter(w => !w.destroyed).length;
    const done = lane.dispatch('call', { requestId, name: 'switch_sequence', arguments: { id: sequenceId } });
    await tick();
    const win = fx.windows[fx.windows.length - 1];
    if (fx.windows.filter(w => !w.destroyed).length > before) fx.ipc.emit('automation:ready', { sender: win.webContents });
    else await answer(fx, win, r => r.method === 'shadowReload', { ok: true, sequenceId }, answered);
    await answer(fx, win, r => r.method === 'state', { context: { projectPath: PROJECT_A, sequenceId, revision: 2 } }, answered);
    return { lane, win, result: await done };
  };
  return { fx, pool, front, saved, answered, open };
}

test('a timeline of the front project the user is not viewing gets a hidden editor, and requests for the project stay on it', async () => {
  const { fx, pool, front, saved, answered, open } = shadowPool();
  try {
    // Nothing to do with a hidden editor: state reads, edits of the visible
    // timeline and a "switch" to where the user already is go to the editor window.
    assert.equal(pool.frontLane(PROJECT_A, 'main', null), null);
    assert.equal(pool.frontLane(PROJECT_A, 'main', { name: 'place_clips', context: { sequenceId: 'main' } }), null);
    assert.equal(pool.frontLane(PROJECT_A, 'main', { name: 'switch_sequence', arguments: { id: 'main' } }), null);
    assert.equal(pool.shadowInfo(PROJECT_A), null);

    const { lane, win, result } = await open('S', 'job-switch-1');
    assert.equal(lane.key, `shadow:${normalizeProjectPath(PROJECT_A)}`);
    assert.deepEqual(result, { ok: true, context: { projectPath: PROJECT_A, sequenceId: 'S', revision: 2 } });
    assert.equal(win.opts.show, false);
    // The window learns it is a shadow, and for which timeline.
    const init = await fx.handlers.get('automation:workerInit')({ sender: win.webContents });
    assert.deepEqual(init.shadow, { sequenceId: 'S' });
    // It gets the project from the editor window, not from disk.
    const synced = await fx.handlers.get('automation:sectionSync')({ sender: win.webContents }, { have: null });
    assert.equal(synced.baseKey, 'k1');
    assert.deepEqual(front.of('shadowSync'), [{ have: null, stale: false, projectPath: PROJECT_A, sequenceId: 'S' }]);

    // Sticky: later requests for the project land on the hidden editor...
    const sticky = pool.frontLane(PROJECT_A, 'main', null);
    assert.equal(sticky.key, lane.key);
    assert.deepEqual(sticky.describe(), { headless: { sequenceId: 'S', visibleSequenceId: 'main' } });
    assert.deepEqual(pool.shadowInfo(PROJECT_A), { sequenceId: 'S' });
    assert.equal(pool.frontLane(PROJECT_A, 'main', { name: 'delete_clips', project: PROJECT_A, context: { sequenceId: 'S' } }).key, lane.key);
    // ...including a command that still carries the visible timeline's context
    // (a client that switched, then read state without naming the project). It
    // is told what happened instead of being let loose on the visible timeline.
    const confused = pool.frontLane(PROJECT_A, 'main', { name: 'delete_clips', context: { sequenceId: 'main' } });
    assert.equal(confused.key, lane.key);
    await assert.rejects(confused.dispatch('call', { requestId: 'job-confused-1', name: 'delete_clips', arguments: {}, context: { projectPath: PROJECT_A, sequenceId: 'main', revision: 5 } }),
      /hidden editor holds sequence S .* Read state with project set .* switch_sequence with main/);
    assert.equal(requestsTo(win).some(r => r.id === 'job-confused-1'), false, 'it never reached the hidden editor');
    const stateRead = sticky.dispatch('state', {});
    await answer(fx, win, r => r.method === 'state', { context: { sequenceId: 'S' }, clips: [] }, answered);
    assert.deepEqual(await stateRead, { context: { sequenceId: 'S' }, clips: [] });

    // A command: the editor window is told it started, gets the timeline back
    // to merge, and is told it ended. The shadow itself never reports a save.
    const call = sticky.dispatch('call', { requestId: 'job-edit-1', name: 'delete_clips', arguments: {} });
    await until(() => requestsTo(win).some(r => r.id === 'job-edit-1'), 'the command to reach the hidden editor');
    assert.deepEqual(await fx.handlers.get('automation:sectionBegin')({ sender: win.webContents }, { id: 'job-edit-1', name: 'delete_clips' }), { ok: true });
    assert.deepEqual(front.of('shadowBegin'), [{ id: 'job-edit-1', name: 'delete_clips', projectPath: PROJECT_A, sequenceId: 'S' }]);
    const merged = await fx.handlers.get('automation:sectionMerge')({ sender: win.webContents }, { baseKey: 'k1', label: 'External AI: delete clips', content: { clips: [] }, assets: [], assetPatches: {} });
    assert.equal(merged.baseKey, 'k2');
    assert.equal(front.of('shadowMerge')[0].sequenceId, 'S');
    fx.ipc.emit('automation:workerSaved', { sender: win.webContents }, PROJECT_A);
    assert.deepEqual(saved, []);
    assert.equal(front.of('shadowEnd').length, 0);
    fx.ipc.emit('automation:reply', { sender: win.webContents }, { id: 'job-edit-1', result: { ok: true } });
    assert.deepEqual(await call, { ok: true });
    await tick();
    assert.deepEqual(front.of('shadowEnd'), [{ projectPath: PROJECT_A, id: 'job-edit-1' }]);
    // A request from a window that is not a shadow is refused.
    assert.equal((await fx.handlers.get('automation:sectionMerge')({ sender: {} }, {})).gone, true);

    // The user opens the timeline (or leaves the project) while a command is
    // running: the editor window asks for it back. The command finishes, its
    // merge still reaches the editor window, and only then does the shadow close.
    const running = sticky.dispatch('call', { requestId: 'job-edit-2', name: 'generate_voice', arguments: {} });
    await until(() => requestsTo(win).some(r => r.id === 'job-edit-2'), 'the second command to start');
    await fx.handlers.get('automation:sectionBegin')({ sender: win.webContents }, { id: 'job-edit-2', name: 'generate_voice' });
    let released = null;
    const release = pool.releaseShadow(PROJECT_A).then(r => { released = r; });
    await new Promise(resolve => setTimeout(resolve, 250));
    assert.equal(released, null);
    assert.equal(win.destroyed, false);
    assert.throws(() => pool.frontLane(PROJECT_A, 'main', null), /handed back/);
    assert.equal(pool.shadowInfo(PROJECT_A), null);
    assert.equal((await fx.handlers.get('automation:sectionMerge')({ sender: win.webContents }, { baseKey: 'k2', content: { clips: [] } })).ok, true);
    fx.ipc.emit('automation:reply', { sender: win.webContents }, { id: 'job-edit-2', result: { ok: true } });
    assert.deepEqual(await running, { ok: true });
    await release;
    assert.deepEqual(released, { ok: true, held: true });
    assert.equal(win.destroyed, true);
    await tick();
    assert.equal(front.of('shadowClosed').length, 1);
    // Released: the project is the editor window's again.
    assert.equal(pool.frontLane(PROJECT_A, 'S', null), null);
    await assert.rejects(sticky.dispatch('state', {}), /handed back/);
    assert.deepEqual(await pool.releaseShadow(PROJECT_A), { ok: true, held: false });

    // A command that cannot be changing the timeline (a read, a transcription:
    // the editor window was never told it began) does not keep the user waiting.
    const again = await open('S', 'job-switch-2');
    const reading = again.lane.dispatch('call', { requestId: 'job-read-1', name: 'transcribe_media', arguments: {} });
    await until(() => requestsTo(again.win).some(r => r.id === 'job-read-1'), 'the read to start');
    assert.deepEqual(await pool.releaseShadow(PROJECT_A), { ok: true, held: true });
    assert.equal(again.win.destroyed, true);
    await assert.rejects(reading, /handed back/);
  } finally { pool.dispose(); }
});

test('a hidden section editor moves to another hidden timeline, and closes when the client returns to the visible one', async () => {
  const { fx, pool, front, answered, open } = shadowPool();
  try {
    const first = await open('S', 'job-switch-1');
    // Same timeline again: nothing to reload.
    const again = first.lane.dispatch('call', { requestId: 'job-switch-2', name: 'switch_sequence', arguments: { id: 'S' } });
    await answer(fx, first.win, r => r.method === 'state', { context: { sequenceId: 'S', revision: 2 } }, answered);
    assert.equal((await again).context.sequenceId, 'S');
    assert.equal(requestsTo(first.win).filter(r => r.method === 'shadowReload').length, 0);

    // Another timeline the user is not viewing: the same window is pointed at it.
    const second = await open('X', 'job-switch-3');
    assert.equal(fx.windows.length, 1);
    assert.equal(second.result.context.sequenceId, 'X');
    assert.deepEqual(pool.shadowInfo(PROJECT_A), { sequenceId: 'X' });
    await fx.handlers.get('automation:sectionSync')({ sender: second.win.webContents }, { have: 'k1' });
    assert.equal(front.of('shadowSync').pop().sequenceId, 'X');

    // rename_sequence is the editor window's to do; the hidden editor then reads the result.
    const renamed = second.lane.dispatch('call', { requestId: 'job-rename-1', name: 'rename_sequence', arguments: { id: 'X', name: 'Outro 2' } });
    await answer(fx, second.win, r => r.method === 'state', { context: { sequenceId: 'X', revision: 3 } }, answered);
    assert.deepEqual(await renamed, { ok: true, id: 'X', name: 'Outro 2', context: { sequenceId: 'X', revision: 3 } });
    assert.deepEqual(front.of('shadowRenameSequence'), [{ projectPath: PROJECT_A, id: 'X', name: 'Outro 2' }]);

    // Back to the timeline the user is viewing: the hidden editor closes and
    // the answer comes from the editor window.
    const back = pool.frontLane(PROJECT_A, 'main', { name: 'switch_sequence', arguments: { id: 'main' }, context: { sequenceId: 'X' } });
    assert.equal(back.key, second.lane.key);
    assert.deepEqual(await back.dispatch('call', { requestId: 'job-switch-4', name: 'switch_sequence', arguments: { id: 'main' } }), { ok: true, context: { projectPath: PROJECT_A, sequenceId: 'main', revision: 5 } });
    assert.equal(second.win.destroyed, true);
    assert.equal(pool.shadowInfo(PROJECT_A), null);
    assert.equal(pool.frontLane(PROJECT_A, 'main', null), null);
    await assert.rejects(first.lane.dispatch('call', { requestId: 'job-bad-1', name: 'switch_sequence', arguments: {} }), /needs the id/);
  } finally { pool.dispose(); }
});

test('create_section for the front project: the editor window adds it, a hidden editor opens it', async () => {
  const { fx, pool, front } = shadowPool();
  try {
    const lane = pool.frontLane(PROJECT_A, 'main', { name: 'create_section', arguments: { name: 'Reception' }, context: { sequenceId: 'main' } });
    assert.match(lane.key, /^shadow:/);
    const done = lane.dispatch('call', { requestId: 'job-create-1', name: 'create_section', arguments: { name: 'Reception' } });
    await until(() => fx.windows.length === 1, 'the hidden editor to be spawned');
    // Anchored where the client is working: with no hidden editor yet, the visible timeline.
    assert.deepEqual(front.of('shadowCreateSection'), [{ projectPath: PROJECT_A, name: 'Reception', anchorSequenceId: 'main' }]);
    const win = fx.windows[0];
    assert.deepEqual((await fx.handlers.get('automation:workerInit')({ sender: win.webContents })).shadow, { sequenceId: 'made-1' });
    fx.ipc.emit('automation:ready', { sender: win.webContents });
    const answered = new Set();
    await answer(fx, win, r => r.method === 'state', { context: { projectPath: PROJECT_A, sequenceId: 'made-1', revision: 2 } }, answered);
    assert.deepEqual(await done, { id: 'made-1', name: 'Reception', active: 'made-1', context: { projectPath: PROJECT_A, sequenceId: 'made-1', revision: 2 } });

    // From inside a hidden editor, the next section goes under ITS timeline's root.
    front.replies.shadowCreateSection = () => ({ ok: true, id: 'made-2', name: 'Section 2' });
    const nested = lane.dispatch('call', { requestId: 'job-create-2', name: 'create_section', arguments: {} });
    await answer(fx, win, r => r.method === 'shadowReload', { ok: true }, answered);
    await answer(fx, win, r => r.method === 'state', { context: { sequenceId: 'made-2' } }, answered);
    assert.equal((await nested).id, 'made-2');
    assert.equal(front.of('shadowCreateSection')[1].anchorSequenceId, 'made-1');

    // The editor window refusing leaves nothing behind.
    front.replies.shadowCreateSection = () => ({ ok: false, error: 'Could not create a section: no Main timeline was found for the active sequence.' });
    await assert.rejects(lane.dispatch('call', { requestId: 'job-create-3', name: 'create_section', arguments: {} }), /no Main timeline/);
    assert.equal(fx.windows.length, 1);
    // Created, but the hidden editor could not open it: the error says it
    // exists, so a retry does not make another.
    front.replies.shadowCreateSection = () => ({ ok: true, id: 'made-3', name: 'Lobby' });
    const stuck = lane.dispatch('call', { requestId: 'job-create-4', name: 'create_section', arguments: { name: 'Lobby' } });
    const reload = await until(() => requestsTo(win).find(r => r.method === 'shadowReload' && !answered.has(r.id)), 'the retarget request');
    fx.ipc.emit('automation:reply', { sender: win.webContents }, { id: reload.id, error: 'The editor window did not answer.' });
    await assert.rejects(stuck, /"Lobby" was created \(id made-3\).*Do not create it again/);
  } finally { pool.dispose(); }
});

test('a hidden section editor closes when the editor window stops lending the timeline, and never outlives the project being in front', async () => {
  const { fx, pool, front, open } = shadowPool();
  try {
    const { win } = await open('S', 'job-switch-1');
    // The user opened the timeline: the editor window answers "gone".
    front.replies.shadowSync = () => ({ ok: false, gone: true, visible: true, error: 'That sequence is open in the editor now. Read state again.' });
    const refused = await fx.handlers.get('automation:sectionSync')({ sender: win.webContents }, { have: 'k1' });
    assert.equal(refused.gone, true);
    await until(() => win.destroyed, 'the hidden editor to close');
    assert.equal(pool.shadowInfo(PROJECT_A), null);
    assert.equal(pool.frontLane(PROJECT_A, 'S', null), null);
    delete front.replies.shadowSync;

    // An unknown timeline: the window reports it cannot start, the command fails with that.
    const lane = pool.frontLane(PROJECT_A, 'main', { name: 'switch_sequence', arguments: { id: 'nope' } });
    const failing = lane.dispatch('call', { requestId: 'job-switch-2', name: 'switch_sequence', arguments: { id: 'nope' } });
    await until(() => fx.windows.length === 2, 'a second hidden editor');
    fx.ipc.emit('automation:workerFailed', { sender: fx.windows[1].webContents }, 'Unknown sequence.');
    await assert.rejects(failing, { message: 'Unknown sequence.' });
    assert.equal(fx.windows[1].destroyed, true);

    // The project comes to the front through handoff(): a shadow has nothing
    // on disk for the editor to re-read.
    const third = await open('S', 'job-switch-3');
    assert.deepEqual(await pool.handoff(PROJECT_A), { ok: true, held: false });
    assert.equal(third.win.destroyed, true);
    // The project left the front without asking for the timeline back: a
    // background request for it replaces the shadow with an ordinary editor.
    const fourth = await open('S', 'job-switch-4');
    const background = pool.lane(PROJECT_A);
    await tick();
    assert.equal(fourth.win.destroyed, true);
    const fresh = fx.windows[fx.windows.length - 1];
    assert.equal((await fx.handlers.get('automation:workerInit')({ sender: fresh.webContents })).shadow, null);
    fx.ipc.emit('automation:ready', { sender: fresh.webContents });
    assert.match((await background).key, /^background:/);
    // And while an ordinary background editor holds a project, no shadow is made for it.
    assert.throws(() => pool.frontLane(PROJECT_A, 'main', { name: 'switch_sequence', arguments: { id: 'S' } }), /handed back to the editor window/);
  } finally { pool.dispose(); }
});

test('the server passes the command to the router and adds the lane description to state replies', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cuetwin-shadow-route-'));
  const routed = [];
  const shadowContext = { projectPath: PROJECT_A, sequenceId: 'S', revision: 2 };
  const frontContext = { projectPath: PROJECT_A, sequenceId: 'main', revision: 9 };
  const shadowCalls = [];
  let shadowOpen = false;
  const shadow = {
    key: 'shadow:a',
    describe: () => ({ headless: { sequenceId: 'S', visibleSequenceId: 'main' } }),
    dispatch: async (method, body) => {
      if (method === 'state') return { context: shadowContext };
      shadowCalls.push(body.name);
      if (body.name === 'switch_sequence') { shadowOpen = body.arguments.id !== 'main'; return { ok: true, context: shadowOpen ? shadowContext : frontContext }; }
      // As the real lane does for a command carrying the visible timeline's context.
      if (body.context?.sequenceId === 'main') throw new Error('A hidden editor holds sequence S of this project, so commands for the project go there.');
      return { ok: true, context: shadowContext };
    },
    cancel() {},
  };
  const frontCalls = [];
  const api = await createAutomationServer({ userData: dir,
    dispatch: (method, body) => { if (method === 'state') return { context: frontContext }; frontCalls.push(body.name); return { ok: true, context: frontContext }; },
    route: async (project, call) => {
      routed.push(call ? call.name : null);
      return call?.name === 'switch_sequence' || shadowOpen ? shadow : null;
    },
    describeFront: () => (shadowOpen ? { headless: { project: PROJECT_A, sequenceId: 'S' } } : {}),
  });
  const { url, token, session } = api.discovery;
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const state = async (project) => (await fetch(url + '/v1/state' + (project ? `?project=${encodeURIComponent(project)}` : ''), { headers })).json();
  let n = 0;
  const call = async body => {
    const started = await (await fetch(url + '/v1/call', { method: 'POST', headers, body: JSON.stringify({ session, requestId: `shadow-route-${++n}`, ...body }) })).json();
    for (let attempt = 0; attempt < 50; attempt++) {
      const job = await (await fetch(url + '/v1/jobs/' + started.id, { headers })).json();
      if (job.status !== 'running') return job;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw new Error('Job did not finish');
  };
  try {
    // The loop every existing client runs: state, switch_sequence, state, tool.
    const first = await state(PROJECT_A);
    assert.equal(first.lane, 'front');
    assert.equal(first.headless, undefined);
    const switched = await call({ name: 'switch_sequence', arguments: { id: 'S' }, context: first.context });
    assert.equal(switched.status, 'completed');
    assert.equal(switched.lane, 'shadow:a');
    assert.deepEqual(switched.result.context, shadowContext);
    const second = await state(PROJECT_A);
    assert.equal(second.lane, 'shadow:a');
    assert.deepEqual(second.headless, { sequenceId: 'S', visibleSequenceId: 'main' });
    assert.deepEqual(second.context, shadowContext);
    const edit = await call({ name: 'delete_clips', arguments: {}, context: second.context });
    assert.equal(edit.lane, 'shadow:a');
    // A plain state read still shows what the user sees, and says a hidden editor exists.
    const plain = await state();
    assert.equal(plain.lane, 'front');
    assert.deepEqual(plain.context, frontContext);
    assert.deepEqual(plain.headless, { project: PROJECT_A, sequenceId: 'S' });
    // A client that goes on with the context from that plain read is stopped
    // with the reason; nothing runs on the timeline the user is viewing.
    const confused = await call({ name: 'place_clips', arguments: {}, context: plain.context });
    assert.equal(confused.status, 'failed');
    assert.equal(confused.lane, 'shadow:a');
    assert.match(confused.error, /hidden editor holds sequence S/);
    assert.deepEqual(frontCalls, []);
    // Back to the visible timeline: stickiness ends.
    const back = await call({ name: 'switch_sequence', arguments: { id: 'main' }, project: PROJECT_A, context: second.context });
    assert.deepEqual(back.result.context, frontContext);
    assert.equal((await state(PROJECT_A)).lane, 'front');
    assert.deepEqual(shadowCalls, ['switch_sequence', 'delete_clips', 'place_clips', 'switch_sequence']);
    assert.deepEqual(routed, [null, 'switch_sequence', null, 'delete_clips', 'place_clips', 'switch_sequence', null]);
  } finally { api.close(); }
});
