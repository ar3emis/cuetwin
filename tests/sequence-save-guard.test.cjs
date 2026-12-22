// A save must never drop a timeline the project had unless the user deleted it.
//
// 2026-10-19: "Higgsfield Ads Studio" lost its 143-clip root timeline. The
// main-process guard refused the first save without it (one .bak-refused file),
// a save in between passed, and the same drop then went through against that
// smaller file. These tests drive the real store, persist.ts and
// electron/projectWriteGuard.cjs against scratch project files.
// Run: node --test tests/sequence-save-guard.test.cjs
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const { buildSync } = require('esbuild');
const guard = require('../electron/projectWriteGuard.cjs');

const storage = new Map();
global.localStorage = {
  getItem: (k) => (storage.has(k) ? storage.get(k) : null),
  setItem: (k, v) => storage.set(k, String(v)),
  removeItem: (k) => storage.delete(k),
  key: (i) => [...storage.keys()][i] ?? null,
  get length() { return storage.size; },
};
/** Every project write the renderer asks main for: path, options, and what main answered. */
const writes = [];
global.window = {
  setTimeout, clearTimeout, setInterval, clearInterval,
  addEventListener() {}, removeEventListener() {},
  btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
  cuetwin: {
    writeBackup() {},
    async writeFile(filePath, base64, options) {
      const result = await guard.writeGuardedFileAsync(filePath, Buffer.from(base64, 'base64'), options);
      writes.push({ filePath, options, result });
      return result;
    },
  },
};
global.document = { getElementById: () => null };

function loadSrc(contents, name) {
  const out = buildSync({ stdin: { contents, resolveDir: path.join(__dirname, '..') }, bundle: true, platform: 'node', format: 'cjs', write: false, logLevel: 'silent' });
  const mod = new Module(path.join(__dirname, name), module);
  mod.filename = path.join(__dirname, name);
  mod._compile(out.outputFiles[0].text, mod.filename);
  return mod.exports;
}
const { useProjectStore: store, persist } = loadSrc(`export { useProjectStore } from './src/store/projectStore';
  export * as persist from './src/store/persist';`, 'sequence-save-guard-lib.cjs');

const TRACKS = [
  { id: 'track-v1', name: 'V1', kind: 'video', locked: false, muted: false },
  { id: 'track-a1', name: 'A1', kind: 'audio', locked: false, muted: false },
];
const clips = (prefix, n) => Array.from({ length: n }, (_, i) => ({
  id: `${prefix}-${i}`, name: `${prefix} ${i}`, kind: 'video', trackId: 'track-v1',
  startFrame: i * 30, durationFrames: 30, trimBefore: 0, src: `file:///C:/media/${prefix}-${i}.mp4`,
}));
const ROOT = 'sequence-root';
const KATANA = '318cbc47-8e51-4d18-83aa-01ade9485574';

/** A scratch copy shaped like the project that lost its timeline: root (143 clips) open, Katana (90). */
function scratchProject({ active = ROOT, sections = false } = {}) {
  const root = clips('root', 143);
  const katana = clips('katana', 90);
  const sequences = [
    { id: ROOT, name: 'Higgsfield', role: 'timeline', tracks: TRACKS, clips: root, transitions: [], dividers: [] },
    { id: KATANA, name: 'Katana in Claude', role: 'timeline', tracks: TRACKS, clips: katana, transitions: [], dividers: [] },
  ];
  if (sections) {
    sequences[0].clips = [...root, { id: 'holder-s', name: 'Outro', kind: 'compound', sequenceId: 'S', trackId: 'track-v1', startFrame: 143 * 30, durationFrames: 60, trimBefore: 0 }];
    sequences.push({ id: 'S', name: 'Outro', role: 'section', parentSequenceId: ROOT, tracks: TRACKS, clips: clips('outro', 2), transitions: [], dividers: [] });
  }
  const open = sequences.find((seq) => seq.id === active);
  return {
    version: 1, savedAt: Date.now(), name: 'Scratch Two Timelines',
    settings: { fps: 30, width: 1920, height: 1080 },
    assets: [], mediaFolders: [], tracks: TRACKS, clips: open.clips, transitions: [], dividers: [],
    sequences, activeSequenceId: active, playhead: 0, zoom: 1, magnet: false, relink: true,
    aiMessages: [], dismissedMediaPaths: [], dismissedCaptureIds: [],
  };
}

function scratchFile(project) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cuetwin-seqguard-'));
  const file = path.join(dir, 'Scratch Two Timelines.cuetwin.json');
  fs.writeFileSync(file, JSON.stringify(project, null, 2));
  return file;
}

/** Open a scratch project in the editor the way App does: hydrate, then lock autosave to it. */
function openInEditor(file) {
  persist.setAutosavePathGetter(() => file);
  store.getState().hydrate(JSON.parse(fs.readFileSync(file, 'utf8')));
  persist.lockAutosaveToPath(file);
  writes.length = 0;
}

const onDisk = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const ids = (list) => list.map((seq) => seq.id);
const refusals = (file) => fs.readdirSync(path.dirname(file)).filter((name) => name.includes('.bak-refused-')).length;

test('a timeline lost from the editor without a delete is saved anyway, and shown again', async () => {
  const file = scratchFile(scratchProject());
  openInEditor(file);
  store.getState().switchSequence(KATANA);
  // Whatever loses it: the store's list no longer has the root timeline.
  store.setState({ sequences: store.getState().sequences.filter((seq) => seq.id !== ROOT) });

  const res = await persist.saveProjectTo(file);
  assert.equal(res.ok, true);
  const saved = onDisk(file);
  assert.deepEqual(ids(saved.sequences), [ROOT, KATANA]);
  assert.equal(saved.sequences[0].clips.length, 143);
  assert.equal(saved.activeSequenceId, KATANA);
  assert.deepEqual(writes[0].options.dropSequenceIds, [], 'nothing was deleted on purpose');
  assert.deepEqual(ids(store.getState().sequences), [ROOT, KATANA], 'the editor shows it again');
});

test('the incident: deleting the open root timeline is an undo step, and only a delete may drop it', async () => {
  const file = scratchFile(scratchProject());
  openInEditor(file);
  const result = store.getState().removeSequence(ROOT);
  assert.equal(result.ok, true);
  assert.equal(store.getState().activeSequenceId, KATANA);

  // A deliberate delete saves (the old clip-count rule refused this, then let it
  // through a save later), and main is told it was deliberate.
  const res = await persist.saveProjectTo(file);
  assert.equal(res.ok, true);
  assert.deepEqual(writes.at(-1).options.dropSequenceIds, [ROOT]);
  assert.deepEqual(ids(onDisk(file).sequences), [KATANA]);
  assert.equal(refusals(file), 0);

  // Ctrl+Z on the timeline left open brings it back, contents and all.
  assert.equal(store.getState().past.at(-1).label, 'Delete Higgsfield');
  store.getState().undo();
  assert.deepEqual(ids(store.getState().sequences), [ROOT, KATANA]);
  assert.equal(store.getState().sequences[0].clips.length, 143);
  assert.equal(store.getState().activeSequenceId, KATANA);
  assert.equal(store.getState().clips.length, 90, 'the open timeline is untouched by the undo');
  await persist.saveProjectTo(file);
  assert.deepEqual(writes.at(-1).options.dropSequenceIds, []);
  assert.deepEqual(ids(onDisk(file).sequences), [ROOT, KATANA]);

  // And once it is back, losing it again without a delete is caught again.
  store.setState({ sequences: store.getState().sequences.filter((seq) => seq.id !== ROOT) });
  await persist.saveProjectTo(file);
  assert.deepEqual(ids(onDisk(file).sequences), [ROOT, KATANA]);
});

test('deleting a timeline that is not open is undoable too', () => {
  const file = scratchFile(scratchProject());
  openInEditor(file);
  assert.equal(store.getState().removeSequence(KATANA).ok, true);
  assert.deepEqual(ids(store.getState().sequences), [ROOT]);
  store.getState().undo();
  assert.deepEqual(ids(store.getState().sequences), [ROOT, KATANA]);
  assert.equal(store.getState().sequences[1].clips.length, 90);
});

test('Undo in the delete notice restores once and spends the undo step', () => {
  const file = scratchFile(scratchProject());
  openInEditor(file);
  store.getState().removeSequence(ROOT);
  const depth = store.getState().past.length;
  assert.equal(store.getState().restoreLastDeletedSequence(), true);
  assert.deepEqual(ids(store.getState().sequences), [ROOT, KATANA]);
  assert.equal(store.getState().activeSequenceId, ROOT);
  // Back on Katana: its stack no longer holds the delete step, so Ctrl+Z there cannot bring a second copy.
  store.getState().switchSequence(KATANA);
  assert.equal(store.getState().past.length, depth - 1);
  // Ctrl+Z first, then the notice's Undo: no duplicate either.
  store.getState().removeSequence(KATANA);
  store.getState().undo();
  store.getState().restoreLastDeletedSequence();
  assert.deepEqual(ids(store.getState().sequences), [ROOT, KATANA]);
});

test('a deleted section may be dropped; undoing the delete protects it again', async () => {
  const file = scratchFile(scratchProject({ sections: true }));
  openInEditor(file);
  assert.equal(store.getState().deleteSection('S').ok, true);
  await persist.saveProjectTo(file);
  assert.deepEqual(writes.at(-1).options.dropSequenceIds, ['S']);
  assert.equal(writes.at(-1).result.ok, true);
  assert.deepEqual(ids(onDisk(file).sequences), [ROOT, KATANA]);

  store.getState().undo();
  assert.ok(store.getState().sequences.some((seq) => seq.id === 'S'));
  await persist.saveProjectTo(file);
  assert.deepEqual(writes.at(-1).options.dropSequenceIds, []);
  assert.ok(onDisk(file).sequences.some((seq) => seq.id === 'S'));
});

test('a timeline made after loading is protected once it has been saved', async () => {
  const file = scratchFile(scratchProject());
  openInEditor(file);
  const id = store.getState().addSequence('Cutdown');
  store.setState({ clips: clips('cut', 3) });
  await persist.saveProjectTo(file);
  store.getState().switchSequence(ROOT);
  store.setState({ sequences: store.getState().sequences.filter((seq) => seq.id !== id) });
  await persist.saveProjectTo(file);
  assert.ok(onDisk(file).sequences.some((seq) => seq.id === id && seq.clips.length === 3));
});

test('another project\'s parked snapshot carries no deletes from the open one', async () => {
  const open = scratchFile(scratchProject());
  const parked = scratchFile(scratchProject());
  openInEditor(open);
  store.getState().removeSequence(ROOT);
  // Same root id in both projects: a delete in the open one must not excuse dropping it from the other.
  const res = await persist.saveSnapshotTo(parked, { ...scratchProject({ active: KATANA }), sequences: [scratchProject().sequences[1]] });
  assert.equal(res.ok, false);
  assert.match(res.error, /Refused to overwrite the project: this save would have dropped the timeline "Higgsfield" \(143 clips\)/);
  assert.deepEqual(writes.at(-1).options.dropSequenceIds, []);
  assert.deepEqual(ids(onDisk(parked).sequences), [ROOT, KATANA]);
});

// ---- main process ---------------------------------------------------------

test('main: the 2026-10-19 step-down can no longer drop a timeline', async () => {
  const project = scratchProject();
  const file = scratchFile(project);
  const katanaOnly = { ...project, activeSequenceId: KATANA, clips: project.sequences[1].clips, sequences: [project.sequences[1]] };
  const withEmpty = { ...katanaOnly, sequences: [...katanaOnly.sequences, { id: 'new', name: 'Timeline 1', role: 'timeline', tracks: TRACKS, clips: [] }] };
  const steps = [];
  for (const next of [katanaOnly, withEmpty, katanaOnly]) {
    steps.push((await guard.writeGuardedFileAsync(file, Buffer.from(JSON.stringify(next)))).ok);
  }
  assert.deepEqual(steps, [false, false, false]);
  assert.deepEqual(ids(onDisk(file).sequences), [ROOT, KATANA]);
  assert.equal(onDisk(file).sequences[0].clips.length, 143);
});

test('main: the sync writer (voice takes) is held to the same rule', () => {
  const project = scratchProject();
  const file = scratchFile(project);
  const res = guard.writeGuardedFile(file, Buffer.from(JSON.stringify({ ...project, sequences: [project.sequences[0]] })));
  assert.equal(res.ok, false);
  assert.match(res.error, /"Katana in Claude" \(90 clips\)/);
  assert.equal(onDisk(file).sequences.length, 2);
});

test('main: listed deletes, empty timelines, Save As and ordinary saves still go through', async () => {
  const project = scratchProject();
  const katanaOnly = { ...project, activeSequenceId: KATANA, clips: project.sequences[1].clips, sequences: [project.sequences[1]] };

  const deleted = scratchFile(project);
  assert.equal((await guard.writeGuardedFileAsync(deleted, Buffer.from(JSON.stringify(katanaOnly)), { dropSequenceIds: [ROOT] })).ok, true);
  assert.deepEqual(ids(onDisk(deleted).sequences), [KATANA]);

  const withEmpty = scratchFile({ ...project, sequences: [...project.sequences, { id: 'e', name: 'Empty', clips: [] }] });
  assert.equal((await guard.writeGuardedFileAsync(withEmpty, Buffer.from(JSON.stringify(project)))).ok, true);

  const saveAs = scratchFile(project);
  const other = { ...project, sequences: project.sequences.map((seq) => ({ ...seq, id: `${seq.id}-other` })), activeSequenceId: `${ROOT}-other` };
  assert.equal((await guard.writeGuardedFileAsync(saveAs, Buffer.from(JSON.stringify(other)))).ok, false);
  assert.equal((await guard.writeGuardedFileAsync(saveAs, Buffer.from(JSON.stringify(other)), { replace: true })).ok, true);

  const edit = scratchFile(project);
  const moved = { ...project, sequences: project.sequences.map((seq) => ({ ...seq, clips: seq.clips.slice(1) })) };
  assert.equal((await guard.writeGuardedFileAsync(edit, Buffer.from(JSON.stringify(moved)))).ok, true);
});

test('main: a listed delete does not excuse emptying another timeline', async () => {
  const project = scratchProject();
  const file = scratchFile(project);
  const wiped = { ...project, activeSequenceId: KATANA, clips: [], sequences: [{ ...project.sequences[1], clips: [] }] };
  const res = await guard.writeGuardedFileAsync(file, Buffer.from(JSON.stringify(wiped)), { dropSequenceIds: [ROOT] });
  assert.equal(res.ok, false);
  assert.equal(onDisk(file).sequences.length, 2);
});
