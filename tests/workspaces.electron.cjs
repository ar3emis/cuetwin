// Workspaces in the real editor: the full App in an offscreen window with an
// isolated profile and a fake disk behind a mocked bridge. Nothing outside the
// temp folder is read or written.
// Run: node_modules/electron/dist/electron.exe tests/workspaces.electron.cjs
const { app, BrowserWindow, dialog } = require('electron');
const { build } = require('esbuild');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cuetwin-workspaces-'));
app.setPath('userData', path.join(dir, 'profile'));
dialog.showErrorBox = (title, body) => console.error(`[error box] ${title}: ${body}`);
process.on('uncaughtException', (err) => finish(false, `uncaught: ${err && err.stack || err}`));

const source = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import App from './src/App';
import { useProjectStore as store } from './src/store/projectStore';
import { createEmptyProjectSnapshot } from './src/store/persist';
import './src/styles/app.css';

window.errors = [];
addEventListener('error', (e) => window.errors.push(e.message));
addEventListener('unhandledrejection', (e) => window.errors.push(String(e.reason && e.reason.stack || e.reason)));

const P = {
  holo: 'C:/fake/HoloPix/HoloPix.cuetwin.json',
  manus: 'C:/fake/Manus/Manus.cuetwin.json',
  hospital: 'C:/fake/Hospital/Hospital.cuetwin.json',
  gone: 'C:/fake/Gone/Gone.cuetwin.json',
  tripo: 'C:/fake/Tripo/Tripo.cuetwin.json',
  // Inside the Hospital workspace's folder but not listed in it.
  lobby: 'C:/fake/Hospital/Lobby/Lobby.cuetwin.json',
};
const key = (p) => String(p).replace(/\\\\/g, '/').toLowerCase();
const tracks = [{ id: 't1', name: 'T1', kind: 'text', locked: false, muted: false }];
const project = (name) => {
  const clips = [1, 2].map((n) => ({ id: name + '-' + n, name: name + ' ' + n, kind: 'text', trackId: 't1',
    startFrame: (n - 1) * 60, durationFrames: 60, trimBefore: 0, text: name + ' ' + n }));
  return { ...createEmptyProjectSnapshot(name), tracks, clips, activeSequenceId: 'sequence-root',
    sequences: [{ id: 'sequence-root', name: 'Timeline 1', role: 'timeline', tracks, clips, transitions: [], dividers: [] }] };
};
const disk = new Map([P.holo, P.manus, P.hospital, P.tripo, P.lobby].map((p) => [key(p), JSON.stringify(project(p.split('/').at(-2)))]));
window.writes = [];
window.workspaceWrites = [];
window.created = [];
// Bridge calls this test does not care about resolve to nothing, and work both
// as an unsubscribe function and as a promise.
const nothing = () => {
  const settled = Promise.resolve(undefined);
  const off = () => {};
  off.then = (a, b) => settled.then(a, b);
  off.catch = (b) => settled.catch(b);
  off.finally = (f) => settled.finally(f);
  return off;
};
const withStubs = (impl) => new Proxy(impl, {
  get: (target, prop) => (prop in target || typeof prop !== 'string' || prop === 'then' ? target[prop] : () => nothing()),
});
// migrate.html: an install from before workspaces - no workspaces.json, two open tabs.
const migrate = window.migrateMode === true;
window.cuetwin = withStubs({
  getWorkspaces: async () => migrate ? { ok: true, session: { version: 1, activeId: '', workspaces: [] } } : ({ ok: true, session: { version: 1, activeId: 'ws-a', workspaces: [
    { id: 'ws-a', name: 'Sponsors', activePath: P.manus, projects: [{ path: P.holo }, { path: P.manus }] },
    { id: 'ws-b', name: 'Hospital', folder: 'C:/fake/Hospital', activePath: '', projects: [{ path: P.hospital }, { path: P.gone }] },
  ] } }),
  createWorkspaceFolder: async (name) => ({ ok: true, dir: 'C:/fake/' + name }),
  createProject: async ({ name, snapshot, parentDir }) => {
    const file = (parentDir || 'C:/fake/root') + '/' + name + '/' + name + '.cuetwin.json';
    window.created.push({ name, parentDir: parentDir || '' });
    disk.set(key(file), JSON.stringify({ ...snapshot, name }));
    return { ok: true, path: file, dir: file.slice(0, file.lastIndexOf('/')), name };
  },
  setWorkspaces: async (payload) => { window.workspaceWrites.push(JSON.parse(JSON.stringify(payload))); return { ok: true }; },
  getOpenTabs: async () => ({ ok: true, session: migrate
    ? { version: 1, tabs: [{ path: P.holo }, { path: P.manus }], activePath: P.holo }
    : { version: 1, tabs: [], activePath: '' } }),
  setOpenTabs: async () => ({ ok: true }),
  bootstrapProject: async () => null,
  openRecentProject: async (p) => disk.has(key(p))
    ? { ok: true, path: p, project: JSON.parse(disk.get(key(p))) }
    : { ok: false, error: 'File not found: ' + p },
  writeFile: async (p, base64) => {
    disk.set(key(p), decodeURIComponent(escape(atob(base64))));
    window.writes.push(p);
    return { ok: true, path: p };
  },
  saveProjectFile: async () => 'C:/fake/Hospital Final/Hospital Final.cuetwin.json',
  onMenuAction: (handler) => { window.menu = handler; return () => {}; },
  setWindowTitle: async () => {},
});

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (label, fn, ms = 10000) => {
  const start = performance.now();
  let last;
  while (performance.now() - start < ms) {
    try { last = fn(); if (last) return last; } catch (err) { last = err; }
    await wait(25);
  }
  throw Error('Timed out: ' + label + ' (' + JSON.stringify(state()) + ')');
};
const tabs = () => [...document.querySelectorAll('.project-tab-name')].map((e) => e.textContent);
const activeTab = () => document.querySelector('.project-tab.active .project-tab-name')?.textContent || '';
const tree = () => [...document.querySelectorAll('.workspace-node')].map((node) => ({
  name: node.querySelector('.workspace-name')?.textContent || node.querySelector('.workspace-rename')?.value,
  active: node.querySelector('.workspace-row').classList.contains('active'),
  projects: [...node.querySelectorAll('.workspace-project')].map((p) =>
    p.querySelector('.workspace-project-name').textContent + (p.classList.contains('active') ? '*' : p.classList.contains('is-open') ? '' : '?')),
}));
const texts = () => store.getState().clips.map((c) => c.text).join('|');
const toasts = () => document.body.innerText;
const state = () => ({ tabs: tabs(), active: activeTab(), tree: tree(), texts: texts(), errors: window.errors });
const node = (name) => [...document.querySelectorAll('.workspace-node')].find((n) => n.querySelector('.workspace-name')?.textContent === name);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const unfold = (name) => {
  const n = node(name);
  if (n.getAttribute('aria-expanded') !== 'true') n.querySelector('.workspace-expand').click();
};
const setInput = (input, value) => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
};
const check = (cond, message) => { if (!cond) throw Error(message + ' ' + JSON.stringify(state())); };
const drag = (from, to) => {
  const data = new DataTransfer();
  from.dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer: data }));
  to.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: data }));
  to.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: data }));
  from.dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer: data }));
};

createRoot(document.getElementById('root')).render(<App />);

window.run = async () => {
  const steps = [];
  // 1. Launch reopens only the workspace that was open, with its front tab.
  await until('launch restore', () => same(tabs(), ['HoloPix', 'Manus']) && activeTab() === 'Manus' && texts() === 'Manus 1|Manus 2');
  // The sidebar lists workspaces; their projects are the tab row, not repeated under them.
  check(same(tree(), [
    { name: 'Sponsors', active: true, projects: [] },
    { name: 'Hospital', active: false, projects: [] },
  ]), 'Tree after launch');
  unfold('Sponsors');
  unfold('Hospital');
  await until('unfolded', () => tree()[1].projects.length === 2);
  check(same(tree(), [
    { name: 'Sponsors', active: true, projects: ['HoloPix', 'Manus*'] },
    { name: 'Hospital', active: false, projects: ['Hospital?', 'Gone?'] },
  ]), 'Unfolded tree');
  node('Sponsors').querySelector('.workspace-expand').click();
  steps.push('launch');

  // 2. An edit in Manus survives leaving the workspace.
  store.getState().addTextClip('Edited in Manus', 2);
  await wait(50);

  // 3. Opening a project that lives in another workspace switches there and
  //    opens that workspace's projects; the missing one stays listed.
  window.menu({ action: 'open-recent', path: P.hospital });
  await until('redirect to Hospital', () => same(tabs(), ['Hospital']) && texts() === 'Hospital 1|Hospital 2' && !document.querySelector('.workspace-tree.busy'));
  check(same(tree()[1], { name: 'Hospital', active: true, projects: ['Hospital*', 'Gone?'] }), 'Hospital tree');
  await until('missing project toast', () => toasts().includes('Could not open Gone'));
  steps.push('redirect');

  // 3b. A project inside a workspace's folder opens in that workspace even
  //     though it is not listed there yet. Closing it takes it back out.
  node('Sponsors').querySelector('.workspace-main').click();
  await until('Sponsors before folder test', () => same(tabs(), ['HoloPix', 'Manus']));
  window.menu({ action: 'open-recent', path: P.lobby });
  await until('Lobby in Hospital', () => same(tabs(), ['Hospital', 'Lobby']) && activeTab() === 'Lobby'
    && same(tree()[1].projects, ['Hospital', 'Gone?', 'Lobby*']) && !document.querySelector('.workspace-tree.busy'));
  [...document.querySelectorAll('.project-tab')].find((t) => t.textContent.includes('Lobby')).querySelector('.project-tab-close').click();
  await until('Lobby closed', () => same(tabs(), ['Hospital']) && same(tree()[1].projects, ['Hospital*', 'Gone?']));
  steps.push('workspace folder');

  // 4. Picking a workspace in the tree swaps the tab set back, front tab and
  //    edit intact, and does not unfold it in the sidebar.
  node('Sponsors').querySelector('.workspace-main').click();
  await until('back to Sponsors', () => same(tabs(), ['HoloPix', 'Manus']) && activeTab() === 'Manus' && texts().includes('Edited in Manus'));
  check(same(tree()[0].projects, []), 'Choosing a workspace unfolded it');
  steps.push('switch back');

  // 5. Clicking a project in another workspace opens it there.
  [...node('Hospital').querySelectorAll('.workspace-project-main')][0].click();
  await until('Hospital via project row', () => same(tabs(), ['Hospital']) && texts() === 'Hospital 1|Hospital 2');
  node('Sponsors').querySelector('.workspace-main').click();
  await until('Sponsors again', () => activeTab() === 'Manus');
  steps.push('project row');

  // 6. A new workspace starts with a blank project and its name ready to edit;
  //    a project opened now lands in it, replacing the blank tab.
  document.querySelector('.workspace-tree-header .workspace-tree-btn').click();
  await until('new workspace', () => document.querySelector('.workspace-rename') && same(tabs(), ['Untitled project']));
  const rename = document.querySelector('.workspace-rename');
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(rename, 'Client work');
  rename.dispatchEvent(new Event('input', { bubbles: true }));
  rename.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  await until('renamed', () => node('Client work'));
  check(texts() === '', 'New workspace is not blank');
  window.menu({ action: 'open-recent', path: P.tripo });
  await until('Tripo in Client work', () => same(tabs(), ['Tripo']) && node('Client work').querySelector('.workspace-row.active'));
  steps.push('new workspace');

  // 6b. "+" on the workspace makes a project in the workspace's own folder,
  //     which is created then, named after the workspace.
  node('Client work').querySelector('.workspace-row-btn:not(.danger)').click();
  const nameField = await until('new project modal', () => document.querySelector('.new-project-modal input'));
  check(document.querySelector('.new-project-modal').textContent.includes('Client work'), 'Modal does not name the workspace');
  setInput(nameField, 'Teaser');
  await wait(30);
  [...document.querySelectorAll('.new-project-modal .btn.primary')].find((b) => b.textContent === 'Create').click();
  await until('Teaser created', () => same(tabs(), ['Tripo', 'Teaser']) && activeTab() === 'Teaser');
  check(same(window.created, [{ name: 'Teaser', parentDir: 'C:/fake/Client work' }]), 'Created in: ' + JSON.stringify(window.created));
  await until('folder saved', () => window.workspaceWrites.some((w) => w.workspaces.some((ws) => ws.name === 'Client work' && ws.folder === 'C:/fake/Client work')));
  steps.push('new project in workspace');

  // 7. Opening a project already open in another workspace jumps to it.
  window.menu({ action: 'open-recent', path: P.holo });
  await until('jump to HoloPix', () => same(tabs(), ['HoloPix', 'Manus']) && activeTab() === 'HoloPix' && texts() === 'HoloPix 1|HoloPix 2');
  steps.push('jump');

  // 8. Drag Manus (open, parked) onto Hospital: it leaves Sponsors' tabs.
  unfold('Sponsors');
  const manusRow = await until('Sponsors unfolded', () => [...node('Sponsors').querySelectorAll('.workspace-project')].find((p) => p.textContent.includes('Manus')));
  drag(manusRow, node('Hospital').querySelector('.workspace-row'));
  await until('Manus moved', () => same(tabs(), ['HoloPix']) && tree()[1].projects.includes('Manus'));
  node('Hospital').querySelector('.workspace-main').click();
  await until('Hospital has Manus', () => same(tabs(), ['Hospital', 'Manus']));
  check(!toasts().match(/Could not open Gone[^]*Could not open Gone/), 'Missing project retried on a plain switch');
  steps.push('move');

  // 9. Closing a tab takes it out of its workspace.
  const manusTab = [...document.querySelectorAll('.project-tab')].find((t) => t.textContent.includes('Manus'));
  manusTab.querySelector('.project-tab-close').click();
  await until('Manus closed', () => same(tabs(), ['Hospital']) && !tree()[1].projects.some((p) => p.startsWith('Manus')));
  steps.push('close');

  // 9b. Save As moves the project's entry to the new file, in the same place.
  window.menu({ action: 'save-project-as' });
  await until('saved as', () => same(tabs(), ['Hospital Final']) && same(tree()[1].projects, ['Hospital Final*', 'Gone?']));
  steps.push('save as');

  // 10. Removing a workspace saves its open projects and drops it from the list.
  const writesBefore = window.writes.length;
  node('Client work').querySelector('.workspace-row-btn.danger').click();
  await until('confirm modal', () => document.querySelector('.modal h2')?.textContent === 'Remove workspace?');
  [...document.querySelectorAll('.modal .btn.primary')].find((b) => b.textContent === 'Remove workspace').click();
  await until('workspace removed', () => !node('Client work'));
  check(window.writes.slice(writesBefore).some((p) => p === P.tripo), 'Tripo was not saved before its workspace closed');
  steps.push('remove workspace');

  // 11. What reaches workspaces.json.
  await wait(400);
  const last = window.workspaceWrites[window.workspaceWrites.length - 1];
  check(last && last.activeId === 'ws-b', 'Active workspace not saved: ' + JSON.stringify(last));
  check(same(last.workspaces.map((w) => [w.name, w.projects.map((p) => p.path.split('/')[2])]),
    [['Sponsors', ['HoloPix']], ['Hospital', ['Hospital Final', 'Gone']]]), 'Saved workspaces: ' + JSON.stringify(last.workspaces));
  steps.push('persisted');

  // 12. The collapsed rail still switches workspaces.
  document.querySelector('.workspace-tree-header .workspace-tree-btn:last-child').click();
  await until('rail', () => document.querySelectorAll('.workspace-rail-badge').length === 2);
  document.querySelector('.workspace-rail-badge:not(.active)').click();
  await until('rail switch', () => same(tabs(), ['HoloPix']));
  steps.push('rail');

  return { steps, errors: window.errors };
};

window.runMigrate = async () => {
  await until('open tabs restored', () => same(tabs(), ['HoloPix', 'Manus']) && activeTab() === 'HoloPix');
  check(same(tree(), [{ name: 'My Workspace', active: true, projects: [] }]), 'Migrated tree');
  unfold('My Workspace');
  await until('migrated projects', () => same(tree(), [{ name: 'My Workspace', active: true, projects: ['HoloPix*', 'Manus'] }]));
  await until('workspaces.json written', () => window.workspaceWrites.some((w) =>
    w.workspaces.length === 1 && same(w.workspaces[0].projects.map((p) => p.path), [P.holo, P.manus])));
  return { steps: ['migrate'], errors: window.errors };
};
`;

let done = false;
function finish(ok, detail) {
  if (done) return;
  done = true;
  console.log(JSON.stringify({ ok, detail }, null, 2));
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* temp */ }
  app.exit(ok ? 0 : 1);
}
setTimeout(() => finish(false, 'Workspaces test timed out'), 120000).unref();

app.whenReady().then(async () => {
  try {
    await build({
      stdin: { contents: source, resolveDir: root, loader: 'tsx' },
      bundle: true, outdir: dir, entryNames: 'test', platform: 'browser', format: 'iife',
      define: { 'process.env.NODE_ENV': '"production"' }, logLevel: 'error',
    });
    fs.writeFileSync(path.join(dir, 'test.html'), '<link rel="stylesheet" href="test.css"><div id="root"></div><script src="test.js"></script>');
    fs.writeFileSync(path.join(dir, 'migrate.html'), '<link rel="stylesheet" href="test.css"><div id="root"></div><script>window.migrateMode = true;</script><script src="test.js"></script>');
    const win = new BrowserWindow({ show: false, width: 1600, height: 1000, webPreferences: { offscreen: true, backgroundThrottling: false } });
    await win.loadFile(path.join(dir, 'test.html'));
    const result = await win.webContents.executeJavaScript('window.run()', true);
    // --shot <file.png>: picture of the sidebar, reopened, for a visual check.
    const shotAt = process.argv.indexOf('--shot');
    if (shotAt > 0 && process.argv[shotAt + 1]) {
      await win.webContents.executeJavaScript(`(async () => {
        document.querySelector('.workspace-rail-toggle').click();
        await new Promise((r) => setTimeout(r, 300));
      })()`, true);
      const image = await win.webContents.capturePage();
      fs.writeFileSync(process.argv[shotAt + 1], image.toPNG());
    }
    // Its own storage, like an older install that never had workspaces.
    const fresh = new BrowserWindow({ show: false, width: 1600, height: 1000, webPreferences: { offscreen: true, backgroundThrottling: false, partition: 'migrate' } });
    await fresh.loadFile(path.join(dir, 'migrate.html'));
    const migrated = await fresh.webContents.executeJavaScript('window.runMigrate()', true);
    const errors = [...result.errors, ...migrated.errors];
    finish(errors.length === 0, { steps: [...result.steps, ...migrated.steps], errors });
  } catch (err) {
    finish(false, String(err && err.stack || err));
  }
});
