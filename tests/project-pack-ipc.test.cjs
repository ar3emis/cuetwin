const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { registerProjectPackIpc } = require('../electron/projectPackIpc.cjs');

async function setup(t, overrides = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cuepack-ipc-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const handlers = new Map(), messages = [];
  const sender = Object.assign(new EventEmitter(), { id: 1, isDestroyed: () => false, send: (channel, payload) => messages.push({ channel, payload }) });
  const dialog = { showSaveDialog: async () => ({ canceled: true }), showOpenDialog: async () => ({ canceled: true }), ...overrides };
  registerProjectPackIpc({ ipcMain: { handle: (name, handler) => handlers.set(name, handler) }, dialog,
    getWindow: () => null, projects: { safeName: name => name, getRoot: () => dir } });
  const project = { version: 1, name: 'IPC Test', assets: [], clips: [], tracks: [], settings: { fps: 30 } };
  return { dir, dialog, messages, sender, project, invoke: (name, payload) => handlers.get(`projectPack:${name}`)({ sender }, payload) };
}

test('IPC appends .CuePack, forwards progress, imports to the chosen destination and returns a project', async t => {
  const f = await setup(t);
  f.dialog.showSaveDialog = async (_window, options) => {
    assert.equal(options.defaultPath, 'IPC Test.CuePack');
    return { canceled: false, filePath: path.join(f.dir, 'Transfer') };
  };
  const exported = await f.invoke('export', { jobId: 'export', project: f.project, projectPath: '' });
  assert.equal(exported.ok, true);
  assert.equal(path.extname(exported.path), '.CuePack');
  assert.equal(f.messages.at(-1).payload.progress, 100);
  assert.equal(f.messages.at(-1).payload.bundleName, 'Transfer.CuePack');
  assert.equal(f.messages.at(-1).payload.jobId, 'export');
  let opens = 0;
  f.dialog.showOpenDialog = async (_window, options) => {
    opens++;
    return { canceled: false, filePaths: [options.properties.includes('openFile') ? exported.path : path.join(f.dir, 'imported')] };
  };
  const imported = await f.invoke('import', { jobId: 'import' });
  assert.equal(imported.ok, true);
  assert.equal(opens, 2);
  assert.equal(imported.project.name, 'IPC Test');
  assert.equal(f.sender.listenerCount('destroyed'), 0);
});

test('IPC declines overwrite after extension normalization and preserves the old file', async t => {
  const f = await setup(t);
  const target = path.join(f.dir, 'existing.CuePack');
  await fs.writeFile(target, 'old bundle');
  f.dialog.showSaveDialog = async () => ({ canceled: false, filePath: target.slice(0, -8) });
  let asked = false;
  f.dialog.showMessageBox = async () => { asked = true; return { response: 1 }; };
  const result = await f.invoke('export', { jobId: 'export', project: f.project });
  assert.equal(asked, true);
  assert.deepEqual(result, { ok: false, cancelled: true });
  assert.equal(await fs.readFile(target, 'utf8'), 'old bundle');
});

test('duplicate job IDs are refused, cancellation while choosing files releases only that job', async t => {
  const f = await setup(t);
  let choose;
  f.dialog.showSaveDialog = () => new Promise(resolve => { choose = resolve; });
  const pending = f.invoke('export', { jobId: 'one', project: f.project });
  assert.equal(f.messages[0].payload.phase, 'choosing');
  assert.match(f.messages[0].payload.message, /Save dialog/);
  const duplicate = await f.invoke('import', { jobId: 'one' });
  assert.match(duplicate.error, /already running/);
  await f.invoke('cancel', 'one');
  choose({ canceled: false, filePath: path.join(f.dir, 'Cancelled.CuePack') });
  assert.deepEqual(await pending, { ok: false, cancelled: true });
  assert.deepEqual(await fs.readdir(f.dir), []);
  assert.deepEqual(await f.invoke('import', { jobId: 'three' }), { ok: false, cancelled: true });
  assert.equal(f.sender.listenerCount('destroyed'), 0);
});

test('a second export opens its own dialog and finishes while the first is still writing', async t => {
  const f = await setup(t);
  const firstPath = path.join(f.dir, 'First.CuePack');
  const secondPath = path.join(f.dir, 'Second.CuePack');
  let choices = 0, releaseFirst, beganFirst;
  const firstStarted = new Promise(resolve => { beganFirst = resolve; });
  const firstGate = new Promise(resolve => { releaseFirst = resolve; });
  const realOpen = fs.open;
  t.mock.method(fs, 'open', async (file, ...args) => {
    if (String(file).startsWith(firstPath + '.') && String(file).endsWith('.partial')) {
      beganFirst(); await firstGate;
    }
    return realOpen(file, ...args);
  });
  f.dialog.showSaveDialog = async () => ({ canceled: false, filePath: ++choices === 1 ? firstPath : secondPath });
  const first = f.invoke('export', { jobId: 'first', project: { ...f.project, name: 'First project' } });
  try {
    await firstStarted;
    const second = await f.invoke('export', { jobId: 'second', project: { ...f.project, name: 'Second project' } });
    assert.equal(choices, 2);
    assert.equal(second.ok, true);
    assert.equal(second.path, secondPath);
    assert.equal(await fs.stat(firstPath).then(() => true, () => false), false);
    const audit = await require('../electron/projectPack.cjs').importProjectPack({ inputPath: secondPath, destination: path.join(f.dir, 'audit') });
    assert.equal(audit.project.name, 'Second project');
    assert.ok(f.messages.some(m => m.payload.jobId === 'first'));
    assert.ok(f.messages.some(m => m.payload.jobId === 'second' && m.payload.progress === 100));
    await f.invoke('cancel', 'first');
  } finally { releaseFirst(); }
  assert.deepEqual(await first, { ok: false, cancelled: true });
  assert.equal(await fs.stat(secondPath).then(() => true, () => false), true, 'Cancelling the first job must preserve the second bundle');
  assert.equal((await fs.readdir(f.dir)).some(file => file.endsWith('.partial')), false);
  assert.equal(f.sender.listenerCount('destroyed'), 0);
});

test('concurrent exports cannot write the same output; the path is released on completion', async t => {
  const f = await setup(t);
  const outputPath = path.join(f.dir, 'Same.CuePack');
  let release, begun;
  const started = new Promise(resolve => { begun = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const realOpen = fs.open;
  t.mock.method(fs, 'open', async (file, ...args) => {
    if (String(file).endsWith('.partial')) { begun(); await gate; }
    return realOpen(file, ...args);
  });
  f.dialog.showSaveDialog = async () => ({ canceled: false, filePath: outputPath });
  const first = f.invoke('export', { jobId: 'one', project: f.project });
  try {
    await started;
    const conflict = await f.invoke('export', { jobId: 'two', project: f.project });
    assert.equal(conflict.ok, false);
    assert.match(conflict.error, /different filename/);
  } finally { release(); }
  assert.equal((await first).ok, true);
  assert.equal((await f.invoke('export', { jobId: 'three', project: f.project })).ok, true);
});

test('IPC errors are returned and do not leave a stuck job', async t => {
  const f = await setup(t, { showOpenDialog: async () => { throw new Error('Dialog failed'); } });
  assert.match((await f.invoke('import', { jobId: 'one' })).error, /Dialog failed/);
  assert.match((await f.invoke('import', { jobId: 'two' })).error, /Dialog failed/);
  assert.equal(f.sender.listenerCount('destroyed'), 0);
});
