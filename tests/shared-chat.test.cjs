const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const { buildSync } = require('esbuild');

const bundled = buildSync({ stdin: {
  contents: "export { createChatStore, messageBelongsToProject } from './src/store/chatStore'; export { useProjectStore } from './src/store/projectStore';",
  resolveDir: path.join(__dirname, '..'), loader: 'ts',
}, bundle: true, platform: 'node', format: 'cjs', write: false });
const compiled = new Module(path.join(__dirname, 'shared-chat-compiled.cjs'), module);
compiled.filename = path.join(__dirname, 'shared-chat-compiled.cjs');
compiled._compile(bundled.outputFiles[0].text, compiled.filename);
const { createChatStore, messageBelongsToProject, useProjectStore } = compiled.exports;
const message = (id, content) => ({ id, role: 'user', content, timestamp: 1 });
const project = (messages) => ({ version: 1, savedAt: 1, settings: { fps: 30 },
  assets: [], tracks: [], clips: [], transitions: [], magnet: false, aiMessages: messages });
const backend = () => {
  const state = { saved: null, projectPath: 'D:/A.cuetwin.json' };
  return { state, load: async () => state.saved, save: async (history) => { state.saved = structuredClone(history); },
    projectPath: () => state.projectPath };
};

test('project switches replace timeline state without replacing the shared conversation', async () => {
  const persistence = backend();
  const chat = createChatStore(persistence);
  const a = [message('a', 'Talk about A')];
  const b = [message('b', 'Old B transcript')];
  useProjectStore.getState().hydrate(project(a));
  await chat.getState().initialize(useProjectStore.getState().aiMessages, persistence.projectPath());
  persistence.state.projectPath = 'D:/B.cuetwin.json';
  useProjectStore.getState().hydrate(project(b));
  await chat.getState().initialize(useProjectStore.getState().aiMessages, persistence.projectPath());
  chat.getState().pushAIMessage('user', 'Now edit B');
  const history = chat.getState().aiMessages;
  useProjectStore.getState().hydrate(project(a));
  assert.equal(chat.getState().aiMessages, history);
  assert.deepEqual(history.map(m => m.content), ['Talk about A', 'Now edit B']);
  assert.deepEqual(history.map(m => m.projectPath), ['D:/A.cuetwin.json', 'D:/B.cuetwin.json']);
  assert.deepEqual(a, [message('a', 'Talk about A')]);
  assert.deepEqual(b, [message('b', 'Old B transcript')]);
  await chat.getState().flush();
});

test('restart restores the shared chat; New chat does not resurrect a project transcript', async () => {
  const persistence = backend();
  const first = createChatStore(persistence);
  await first.getState().initialize([message('a', 'Existing conversation')], persistence.projectPath());
  first.getState().pushAIMessage('assistant', 'Still here');
  await first.getState().flush();
  const restarted = createChatStore(persistence);
  await restarted.getState().initialize([message('b', 'Wrong project history')], 'D:/B.cuetwin.json');
  assert.deepEqual(restarted.getState().aiMessages.map(m => m.content), ['Existing conversation', 'Still here']);
  restarted.getState().clearAIChat();
  await restarted.getState().flush();
  const cleared = restarted.getState().aiMessages;
  const again = createChatStore(persistence);
  await again.getState().initialize([message('b', 'Wrong project history')], 'D:/B.cuetwin.json');
  assert.deepEqual(again.getState().aiMessages, cleared);
});

test('a late disk read preserves a newly submitted message', async () => {
  const persistence = backend();
  let resolve;
  persistence.load = () => new Promise(r => { resolve = r; });
  const chat = createChatStore(persistence);
  const loading = chat.getState().initialize([], persistence.projectPath());
  chat.getState().pushAIMessage('user', 'New message');
  resolve({ version: 1, savedAt: 1, messages: [message('old', 'Earlier message')] });
  await loading;
  await chat.getState().flush();
  assert.deepEqual(chat.getState().aiMessages.map(m => m.content), ['Earlier message', 'New message']);
  assert.deepEqual(persistence.state.saved.messages, chat.getState().aiMessages);
});

test('New chat during a disk read cannot be overwritten by the previous conversation', async () => {
  const persistence = backend();
  let resolve;
  persistence.load = () => new Promise(r => { resolve = r; });
  const chat = createChatStore(persistence);
  const loading = chat.getState().initialize([], persistence.projectPath());
  chat.getState().clearAIChat();
  const cleared = chat.getState().aiMessages;
  resolve({ version: 1, savedAt: 1, messages: [message('old', 'Earlier message')] });
  await loading;
  assert.equal(chat.getState().aiMessages, cleared);
});

test('draft edits preserve the project archive and project ownership', async () => {
  const persistence = backend();
  const draft = { ...message('draft', 'Intro\n\nOld words'), role: 'assistant', kind: 'script_draft',
    meta: { status: 'pending', intro: 'Intro', script: 'Old words' } };
  const chat = createChatStore(persistence);
  await chat.getState().initialize([draft], 'D:/A.cuetwin.json');
  chat.getState().editAIMessage('draft', 'Exact spoken text');
  const edited = chat.getState().aiMessages[0];
  assert.equal(draft.meta.script, 'Old words');
  assert.equal(edited.meta.script, 'Exact spoken text');
  assert.equal(messageBelongsToProject(edited, 'd:\\a.cuetwin.json'), true);
  assert.equal(messageBelongsToProject(edited, 'D:/B.cuetwin.json'), false);
});

test('disk history keeps the newest revision and recovers an interrupted write', () => {
  const history = require('../electron/chatHistory.cjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cuetwin-chat-test-'));
  try {
    const first = { version: 1, savedAt: 1, messages: [message('a', 'First')] };
    const latest = { version: 1, savedAt: 2, messages: [message('b', 'Latest')] };
    assert.equal(history.read(dir).history, null);
    assert.equal(history.write(dir, first).ok, true);
    assert.equal(history.write(dir, latest).ok, true);
    assert.equal(history.write(dir, first).ok, true);
    assert.deepEqual(history.read(dir).history, latest);
    fs.writeFileSync(path.join(dir, 'chat-history.json'), '{broken');
    assert.deepEqual(history.read(dir).history, first);
    assert.equal(history.write(dir, { messages: [] }).ok, false);
  } finally {
    assert.ok(path.resolve(dir).startsWith(path.resolve(os.tmpdir()) + path.sep));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
