// Workspaces: containers of projects (src/workspaces.ts), the workspaces.json
// store in AppData (electron/projects.cjs), and splitting a crowded project
// into a workspace (electron/workspaceSplit.cjs).
// Run: node --test tests/workspaces.test.cjs
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const Module = require('node:module');
const path = require('node:path');
const { buildSync } = require('esbuild');

const bundled = buildSync({
  entryPoints: [path.join(__dirname, '../src/workspaces.ts')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  write: false,
});
const compiled = new Module(path.join(__dirname, 'workspaces-lib.cjs'), module);
compiled.filename = path.join(__dirname, 'workspaces-lib.cjs');
compiled._compile(bundled.outputFiles[0].text, compiled.filename);
const ws = compiled.exports;

const A = 'D:\\CueTwin\\HoloPix\\HoloPix.cuetwin.json';
const B = 'D:\\CueTwin\\Manus\\Manus.cuetwin.json';
const C = 'G:\\Video Files\\Tripo\\Tripo.cuetwin.json';
const D = 'G:\\Video Files\\Hospital\\Hospital.cuetwin.json';

const workspace = (id, paths, extra = {}) => ({ id, name: id, folder: '', paths, activePath: '', expanded: true, ...extra });
const tab = (id, filePath, workspaceId, name = id) => ({ id, path: filePath, name, workspaceId });

test('a missing or empty workspaces.json falls back to the open-tabs session', () => {
  assert.equal(ws.parseWorkspacesFile(null), null);
  assert.equal(ws.parseWorkspacesFile({}), null);
  assert.equal(ws.parseWorkspacesFile({ version: 1, workspaces: [] }), null);
  assert.equal(ws.parseWorkspacesFile({ workspaces: [null, 'x', 3] }), null);
});

test('reading workspaces.json keeps a file in its first workspace and repairs ids, names and the active pick', () => {
  const parsed = ws.parseWorkspacesFile({
    activeId: 'gone',
    workspaces: [
      { id: 'sponsors', name: '  Sponsor   videos ', projects: [{ path: A }, { path: B }, { path: '' }], activePath: B.toLowerCase().replace(/\\/g, '/') },
      { id: 'sponsors', name: '', projects: [{ path: a2(A) }, C], activePath: A, expanded: false },
    ],
  });
  assert.equal(parsed.activeId, 'sponsors');
  assert.deepEqual(parsed.workspaces.map((w) => w.id), ['sponsors', 'workspace-2']);
  assert.equal(parsed.workspaces[0].name, 'Sponsor videos');
  assert.equal(parsed.workspaces[1].name, 'Workspace 2');
  assert.deepEqual(parsed.workspaces[0].paths, [A, B]);
  // The same file spelled differently stays only in the first workspace.
  assert.deepEqual(parsed.workspaces[1].paths, [C]);
  // activePath is the listed spelling; one that is not listed is dropped.
  assert.equal(parsed.workspaces[0].activePath, B);
  assert.equal(parsed.workspaces[1].activePath, '');
  // Workspaces start folded: the tab row already lists the open one's projects.
  assert.equal(parsed.workspaces[0].expanded, false);
  assert.equal(parsed.workspaces[1].expanded, false);
  assert.equal(parsed.workspaces[0].folder, '');
});

test('a project inside a workspace folder belongs to that workspace even when not listed', () => {
  const list = [
    workspace('cuetwin', [A], { folder: 'D:\\CueTwin' }),
    workspace('holopix', [], { folder: 'd:/cuetwin/HoloPix' }),
    workspace('tripo', [C], { folder: 'G:\\Video Files\\Tripo' }),
  ];
  // Listed wins; then the innermost folder that holds the file.
  assert.equal(ws.workspaceForPath(list, A).id, 'cuetwin');
  assert.equal(ws.workspaceForPath(list, 'D:\\CueTwin\\HoloPix\\Teaser\\Teaser.cuetwin.json').id, 'holopix');
  assert.equal(ws.workspaceForPath(list, B).id, 'cuetwin');
  assert.equal(ws.workspaceForPath(list, 'G:\\Video Files\\Tripo2\\x.cuetwin.json'), undefined);
  assert.equal(ws.workspaceForPath(list, ''), undefined);
});

function a2(p) {
  return p.replace(/\\/g, '/').toUpperCase();
}

test('workspaces.json round-trips', () => {
  const list = [
    workspace('one', [A, B], { activePath: B, name: 'One', folder: 'D:\\CueTwin' }),
    workspace('two', [C], { expanded: false, name: 'Two' }),
  ];
  const file = ws.toWorkspacesFile(list, 'two');
  assert.equal(file.version, 1);
  assert.deepEqual(file.workspaces[0].projects, [{ path: A }, { path: B }]);
  const back = ws.parseWorkspacesFile(JSON.parse(JSON.stringify(file)));
  assert.equal(back.activeId, 'two');
  assert.deepEqual(back.workspaces, list);
});

test('sync returns the same list when the tabs already match', () => {
  const list = [workspace('one', [A, B]), workspace('two', [C])];
  const tabs = [tab('t1', A, 'one'), tab('t2', B, 'one'), tab('blank', '', 'two')];
  assert.equal(ws.syncWorkspacePaths(list, tabs), list);
});

test('sync adds a newly opened project and follows tab order without moving unopened files', () => {
  const list = [workspace('one', [A, B, C])];
  // C and A are open (in that tab order), B is listed but not loaded, D was just opened.
  const tabs = [tab('t3', C, 'one'), tab('t1', A, 'one'), tab('t4', D, 'one')];
  const next = ws.syncWorkspacePaths(list, tabs);
  assert.deepEqual(next[0].paths, [C, B, A, D]);
});

test('a project open in one workspace leaves every other workspace list', () => {
  const list = [workspace('one', [A, B], { activePath: B }), workspace('two', [C])];
  const next = ws.syncWorkspacePaths(list, [tab('t2', B, 'two'), tab('t1', A, 'one')]);
  assert.deepEqual(next[0].paths, [A]);
  assert.equal(next[0].activePath, '');
  assert.deepEqual(next[1].paths, [C, B]);
});

test('unsaved tabs are not listed in a workspace', () => {
  const list = [workspace('one', [A])];
  assert.equal(ws.syncWorkspacePaths(list, [tab('t1', A, 'one'), tab('new', '', 'one')]), list);
});

test('closing and moving projects edit the lists', () => {
  const list = [workspace('one', [A, B], { activePath: A }), workspace('two', [C])];
  const removed = ws.removeWorkspacePath(list, a2(A));
  assert.deepEqual(removed[0].paths, [B]);
  assert.equal(removed[0].activePath, '');
  assert.equal(ws.removeWorkspacePath(list, D), list);
  const moved = ws.moveWorkspacePath(list, B, 'two');
  assert.deepEqual(moved.map((w) => w.paths), [[A], [C, B]]);
  assert.equal(ws.moveWorkspacePath(list, B, 'nowhere'), list);
  assert.equal(ws.workspaceOfPath(moved, a2(B)).id, 'two');
});

test('a renamed or saved-as project keeps its workspace and place', () => {
  const list = [workspace('one', [A, B, C], { activePath: B }), workspace('two', [D])];
  const before = [tab('t1', A, 'one'), tab('t2', B, 'one'), tab('new', '', 'one')];
  const renamed = 'D:\\CueTwin\\Manus v2\\Manus v2.cuetwin.json';
  const after = [tab('t1', A, 'one'), tab('t2', renamed, 'one'), tab('new', D, 'one')];
  const followed = ws.followTabPaths(list, before, after);
  assert.deepEqual(followed[0].paths, [A, renamed, C]);
  assert.equal(followed[0].activePath, renamed);
  // An unsaved tab saved over a file listed elsewhere is not a rename.
  assert.deepEqual(followed[1].paths, [D]);
  assert.deepEqual(ws.syncWorkspacePaths(followed, after).map((w) => w.paths), [[A, renamed, C, D], []]);
  assert.equal(ws.followTabPaths(list, before, before), list);
});

test('the active path only changes when it differs', () => {
  const list = [workspace('one', [A, B], { activePath: A })];
  assert.equal(ws.withActivePath(list, 'one', A), list);
  assert.equal(ws.withActivePath(list, 'one', ''), list);
  assert.equal(ws.withActivePath(list, 'one', B)[0].activePath, B);
});

test('the sidebar lists every project, open or not, and marks the one on screen', () => {
  const list = [workspace('one', [A, B]), workspace('two', [C])];
  const tabs = [tab('t1', A, 'one', 'HoloPix'), tab('new', '', 'one', 'Untitled project'), tab('t3', C, 'two', 'Tripo')];
  const tree = ws.workspaceTree(list, tabs, 't1');
  assert.deepEqual(tree.map((n) => [n.id, n.active]), [['one', true], ['two', false]]);
  assert.deepEqual(
    tree[0].projects.map((p) => [p.name, p.tabId, p.active]),
    [['HoloPix', 't1', true], ['Manus', '', false], ['Untitled project', 'new', false]],
  );
  assert.equal(tree[1].projects[0].tabId, 't3');
});

test('new workspace names do not collide', () => {
  const list = [workspace('a', [], { name: 'My Workspace' }), workspace('b', [], { name: 'Workspace 3' })];
  assert.equal(ws.uniqueWorkspaceName(list), 'Workspace 4');
  assert.equal(ws.uniqueWorkspaceName([workspace('a', [], { name: 'My Workspace' })]), 'Workspace 2');
  assert.equal(ws.cleanWorkspaceName('  Client   work  '), 'Client work');
});

test('workspaces.json in AppData survives a bad payload and is written whole', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cuetwin-ws-'));
  const realLoad = Module._load;
  Module._load = function load(request, parent, isMain) {
    if (request === 'electron') return { app: { getPath: () => dir } };
    return realLoad.call(this, request, parent, isMain);
  };
  let projects;
  try {
    projects = require('../electron/projects.cjs');
  } finally {
    Module._load = realLoad;
  }
  try {
    assert.deepEqual(projects.getWorkspacesSession().workspaces, []);
    projects.setWorkspacesSession({
      activeId: 'one',
      workspaces: [
        { id: 'one', name: 'One', folder: ' D:\\CueTwin ', expanded: true, projects: [{ path: ` ${A} ` }, 7, { path: '' }], activePath: A },
        { name: 'no id' },
        null,
      ],
    });
    const stored = JSON.parse(fs.readFileSync(path.join(dir, 'workspaces.json'), 'utf8'));
    assert.equal(stored.activeId, 'one');
    assert.deepEqual(stored.workspaces, [{ id: 'one', name: 'One', folder: 'D:\\CueTwin', expanded: true, activePath: A, projects: [{ path: A }] }]);
    assert.ok(!fs.existsSync(path.join(dir, 'workspaces.json.tmp')));
    assert.deepEqual(projects.getWorkspacesSession().workspaces, stored.workspaces);
    fs.writeFileSync(path.join(dir, 'workspaces.json'), '{not json');
    assert.deepEqual(projects.getWorkspacesSession().workspaces, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const split = require('../electron/workspaceSplit.cjs');

/**
 * Two products in one file: Alpha (with a section, open) and Beta (which
 * nests another timeline), a section whose timeline was deleted, shared and
 * unused media, and a user bin folder.
 */
function mixedProject(root) {
  const at = (...parts) => path.join(root, ...parts);
  const clip = (id, extra) => ({ id, trackId: 'v1', startFrame: 0, durationFrames: 30, ...extra });
  const tracks = [{ id: 'v1', name: 'V1', kind: 'video' }];
  const sectionLive = [clip('c-a2', { assetId: 'a2' }), clip('c-a3', { assetId: 'a3', startFrame: 30 })];
  return {
    version: 1,
    savedAt: 1,
    name: 'Mixed',
    settings: { fps: 30, width: 1920, height: 1080 },
    assets: [
      { id: 'a1', name: 'a1.mp4', path: at('media', 'alpha', 'a1.mp4'), folderId: '11111111-2222-4333-8444-555555555555' },
      { id: 'a2', name: 'a2.mp4', path: at('media', 'alpha', 'a2.mp4') },
      { id: 'a3', name: 'logo.png', path: at('media', 'shared', 'logo.png') },
      { id: 'b1', name: 'b1.mp4', path: at('media', 'b-shots', 'b1.mp4') },
      { id: 's1', name: 'take.wav', path: at('media', 'alpha', 'take.wav') },
      { id: 's2', name: 'x.mp4', path: at('media', 'beta-renders', 'x.mp4') },
      { id: 's3', name: 'junk.wav', path: path.join(os.tmpdir(), 'elsewhere', 'junk.wav') },
    ],
    mediaFolders: [{ id: '11111111-2222-4333-8444-555555555555', name: 'Alpha bin', parentId: null, order: 0 }],
    tracks,
    clips: sectionLive,
    transitions: [],
    dividers: [],
    sequences: [
      { id: 'alpha', name: 'Alpha', role: 'timeline', tracks, clips: [clip('c-a1', { assetId: 'a1' }), clip('c-sec', { kind: 'compound', sequenceId: 'alpha-s1', startFrame: 30 })], transitions: [] },
      // Stale on purpose: the open section's live clips are the top-level ones.
      { id: 'alpha-s1', name: 'Tutorial', role: 'section', parentSequenceId: 'alpha', tracks, clips: [], transitions: [] },
      { id: 'beta', name: 'Beta', role: 'timeline', tracks, clips: [clip('c-b1', { assetId: 'b1' }), clip('c-b3', { assetId: 'a3' }), clip('c-n', { kind: 'compound', sequenceId: 'nested' })], transitions: [], view: { playhead: 12, zoom: 0.5 } },
      { id: 'nested', name: 'Beta insert', role: 'timeline', tracks, clips: [], transitions: [] },
      { id: 'orphan', name: 'Trailer', role: 'section', parentSequenceId: 'deleted-timeline', tracks, clips: [clip('c-o', { assetId: 'b1' })], transitions: [] },
    ],
    activeSequenceId: 'alpha-s1',
    playhead: 40,
    zoom: 2,
    magnet: true,
    relink: true,
    aiMessages: [{ id: 'm1', role: 'assistant', content: 'hi', timestamp: 1 }],
    dismissedMediaPaths: ['d:/x.webm'],
    dismissedCaptureIds: [],
  };
}

test('splitting a project gives each video its own project with only its timelines and media', () => {
  const root = path.join(os.tmpdir(), 'ws-split');
  const parts = split.splitSnapshot(mixedProject(root), [{ name: 'Alpha', timelines: ['alpha'] }], { workspaceFolder: root, sourceName: 'Mixed' });
  assert.deepEqual(parts.map((p) => [p.name, p.home]), [['Alpha', true], ['Beta', false]]);
  const [alpha, beta] = parts.map((p) => p.snapshot);
  assert.deepEqual(alpha.sequences.map((s) => s.id), ['alpha', 'alpha-s1']);
  // The open section keeps its live clips, playhead and the project's chat.
  assert.equal(alpha.activeSequenceId, 'alpha-s1');
  assert.deepEqual(alpha.clips.map((c) => c.id), ['c-a2', 'c-a3']);
  assert.deepEqual(alpha.sequences[1].clips.map((c) => c.id), ['c-a2', 'c-a3']);
  assert.equal(alpha.playhead, 40);
  assert.equal(alpha.aiMessages.length, 1);
  // Beta brings the timeline it nests and the parentless section that uses its media.
  assert.deepEqual(beta.sequences.map((s) => s.id), ['beta', 'nested', 'orphan']);
  assert.equal(beta.activeSequenceId, 'beta');
  assert.deepEqual(beta.clips.map((c) => c.id), ['c-b1', 'c-b3', 'c-n']);
  assert.deepEqual([beta.playhead, beta.zoom], [12, 0.5]);
  assert.deepEqual(beta.aiMessages, []);
  assert.deepEqual(beta.dismissedMediaPaths, ['d:/x.webm']);
  // Shared media goes to both; unused media follows its folder or its name; the rest stays home.
  assert.deepEqual(alpha.assets.map((a) => a.id), ['a1', 'a2', 'a3', 's1', 's3']);
  assert.deepEqual(beta.assets.map((a) => a.id), ['a3', 'b1', 's2']);
  assert.deepEqual(alpha.mediaFolders.map((f) => f.name), ['Alpha bin']);
  assert.deepEqual(beta.mediaFolders, []);
  assert.equal(alpha.assets.find((a) => a.id === 's3').folderId, undefined);
  assert.equal(parts[0].leftovers, 1);
});

test('leftovers of a big old bin get their own folder when the open video used little of it', () => {
  const root = path.join(os.tmpdir(), 'ws-split');
  const snap = mixedProject(root);
  snap.activeSequenceId = 'beta';
  snap.clips = snap.sequences[2].clips;
  // Alpha now uses 3 of the 5 placed media; Beta, the open one, only 2.
  snap.sequences[1].clips = [{ id: 'c-a2', trackId: 'v1', assetId: 'a2' }, { id: 'c-s1', trackId: 'v1', assetId: 's1' }];
  const parts = split.splitSnapshot(snap, [], { workspaceFolder: root, sourceName: 'Mixed' });
  const beta = parts.find((p) => p.home);
  assert.equal(beta.name, 'Beta');
  assert.equal(beta.leftoverFolder, 'From Mixed');
  const folder = beta.snapshot.mediaFolders.find((f) => f.name === 'From Mixed');
  assert.ok(folder);
  assert.equal(beta.snapshot.assets.find((a) => a.id === 's3').folderId, folder.id);
  // A project with one timeline is not split at all.
  const solo = mixedProject(root);
  solo.sequences = solo.sequences.filter((s) => s.id === 'alpha' || s.id === 'alpha-s1');
  assert.equal(split.splitSnapshot(solo, []), null);
});

test('a workspace plan splits the project into folders, keeps the original and the other workspaces', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cuetwin-plan-'));
  const userData = path.join(tmp, 'userData');
  const wsDir = path.join(tmp, 'Mixed');
  const soloDir = path.join(tmp, 'Solo');
  fs.mkdirSync(userData);
  fs.mkdirSync(wsDir);
  fs.mkdirSync(soloDir);
  const source = path.join(wsDir, 'Mixed.cuetwin.json');
  const solo = path.join(soloDir, 'Solo.cuetwin.json');
  const other = path.join(tmp, 'Other', 'Other.cuetwin.json');
  fs.writeFileSync(source, JSON.stringify(mixedProject(wsDir)));
  const soloBody = JSON.stringify({ ...mixedProject(soloDir), sequences: [mixedProject(soloDir).sequences[0]] });
  fs.writeFileSync(solo, soloBody);
  fs.writeFileSync(path.join(userData, 'workspaces.json'), JSON.stringify({
    version: 1,
    activeId: 'workspace-default',
    workspaces: [{ id: 'workspace-default', name: 'My Workspace', expanded: true, activePath: source, projects: [{ path: source }, { path: solo }, { path: other }] }],
  }));
  fs.writeFileSync(path.join(userData, 'workspace-plan.json'), JSON.stringify({
    tag: 't1',
    activeWorkspace: 'Mixed',
    workspaces: [
      { name: 'Mixed', source, projects: [{ name: 'Alpha', timelines: ['alpha'] }, { name: 'Beta', timelines: ['beta'] }] },
      { name: 'Solo', source: solo },
      { name: 'Gone', source: path.join(tmp, 'Gone', 'Gone.cuetwin.json') },
    ],
  }));
  try {
    let n = 0;
    const report = split.applyPendingPlan(userData, { now: Date.UTC(2026, 9, 29), newId: () => `ws-${++n}` });
    assert.equal(report.ok, true);
    const alphaFile = path.join(wsDir, 'Alpha', 'Alpha.cuetwin.json');
    const betaFile = path.join(wsDir, 'Beta', 'Beta.cuetwin.json');
    for (const file of [alphaFile, betaFile]) assert.ok(fs.existsSync(file), file);
    for (const sub of ['recordings', 'voiceover', 'media', 'exports']) assert.ok(fs.existsSync(path.join(wsDir, 'Alpha', sub)));
    const alpha = JSON.parse(fs.readFileSync(alphaFile, 'utf8'));
    assert.equal(alpha.name, 'Alpha');
    assert.deepEqual(alpha.sequences.map((s) => s.id), ['alpha', 'alpha-s1']);
    // The original is renamed beside the new projects, never deleted; one-timeline projects stay put.
    assert.ok(!fs.existsSync(source));
    assert.ok(fs.existsSync(path.join(wsDir, 'Mixed.before-workspaces-t1.cuetwin.json')));
    assert.equal(fs.readFileSync(solo, 'utf8'), soloBody);
    assert.match(report.workspaces[2].error, /not found/);

    const saved = JSON.parse(fs.readFileSync(path.join(userData, 'workspaces.json'), 'utf8'));
    assert.equal(saved.activeId, 'ws-1');
    assert.deepEqual(saved.workspaces.map((w) => [w.name, w.folder || '', w.expanded, w.projects.map((p) => p.path)]), [
      ['Mixed', wsDir, false, [alphaFile, betaFile]],
      ['Solo', soloDir, false, [solo]],
      ['My Workspace', '', true, [other]],
    ]);
    assert.equal(saved.workspaces[0].activePath, alphaFile);
    const tabs = JSON.parse(fs.readFileSync(path.join(userData, 'open-tabs.json'), 'utf8'));
    assert.deepEqual(tabs.tabs, [{ path: alphaFile }, { path: betaFile }]);
    assert.equal(tabs.activePath, alphaFile);
    // The plan is filed away with its report and does not run twice.
    assert.ok(!fs.existsSync(path.join(userData, 'workspace-plan.json')));
    assert.equal(fs.readdirSync(userData).filter((f) => f.startsWith('workspace-plan.applied-')).length, 1);
    assert.equal(split.applyPendingPlan(userData), null);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
