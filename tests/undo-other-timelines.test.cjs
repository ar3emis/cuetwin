// Undo stacks are per timeline, but every step used to carry the whole list of
// timelines and undo/redo put that list back wholesale. A step made on A before
// you edited B, or before you made C, still held B's old contents and no C:
// Ctrl+Z on A later took B's edit back and removed C. An undo/redo now restores
// the timeline whose stack it is on, plus what the step itself did to the
// others (a section or timeline it created, deleted or duplicated, an order it
// changed, a holder it moved), and leaves every later edit elsewhere alone.
// These tests drive the real store.
// Run: node --test tests/undo-other-timelines.test.cjs
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');
const { buildSync } = require('esbuild');

function loadSrc(contents, name) {
  const out = buildSync({ stdin: { contents, resolveDir: path.join(__dirname, '..') }, bundle: true, platform: 'node', format: 'cjs', write: false, logLevel: 'silent' });
  const mod = new Module(path.join(__dirname, name), module);
  mod.filename = path.join(__dirname, name);
  mod._compile(out.outputFiles[0].text, mod.filename);
  return mod.exports;
}
const { useProjectStore: store, removedSequences } = loadSrc(
  `export { useProjectStore, removedSequences } from './src/store/projectStore';`,
  'undo-other-timelines-lib.cjs',
);

const TRACKS = [
  { id: 'track-v1', name: 'V1', kind: 'video', locked: false, muted: false },
  { id: 'track-a1', name: 'A1', kind: 'audio', locked: false, muted: false },
];
const clips = (prefix, n) => Array.from({ length: n }, (_, i) => ({
  id: `${prefix}-${i}`, name: `${prefix} ${i}`, kind: 'video', trackId: 'track-v1',
  startFrame: i * 30, durationFrames: 30, trimBefore: 0, volume: 1, src: `file:///C:/media/${prefix}-${i}.mp4`,
}));
const holder = (id, sequenceId, startFrame, durationFrames) => ({
  id, name: sequenceId, kind: 'compound', sequenceId, trackId: 'track-v1', startFrame, durationFrames, trimBefore: 0, volume: 1,
});

/** Timelines A (3 clips, open) and B (3 clips); with `section`, A also holds section S (2 clips) after its clips. */
function openProject({ section = false } = {}) {
  const a = clips('a', 3);
  const sequences = [
    { id: 'A', name: 'Timeline A', role: 'timeline', tracks: TRACKS, clips: a, transitions: [], dividers: [] },
    { id: 'B', name: 'Timeline B', role: 'timeline', tracks: TRACKS, clips: clips('b', 3), transitions: [], dividers: [] },
  ];
  if (section) {
    sequences[0].clips = [...a, holder('hS', 'S', 90, 60)];
    sequences.push({ id: 'S', name: 'Section S', role: 'section', parentSequenceId: 'A', tracks: TRACKS, clips: clips('s', 2), transitions: [], dividers: [] });
  }
  store.getState().hydrate({
    version: 1, savedAt: Date.now(), name: 'Undo scratch',
    settings: { fps: 30, width: 1920, height: 1080 },
    assets: [], mediaFolders: [], tracks: TRACKS, clips: sequences[0].clips, transitions: [], dividers: [],
    sequences, activeSequenceId: 'A', playhead: 0, zoom: 1, magnet: false, relink: false,
    aiMessages: [], dismissedMediaPaths: [], dismissedCaptureIds: [],
  });
}

/** Select one clip on the open timeline and delete it: an ordinary undo step. */
function deleteClip(id) {
  store.setState({ selectedClipId: id, selectedClipIds: [id], selectedTransitionId: null });
  store.getState().deleteSelected();
  assert.ok(!store.getState().clips.some((c) => c.id === id), `${id} was deleted`);
}

/** A timeline's clip ids as the store holds them now (live arrays for the open one). */
function clipIds(id) {
  const st = store.getState();
  const list = id === st.activeSequenceId ? st.clips : st.sequences.find((seq) => seq.id === id)?.clips;
  return list ? list.map((c) => c.id) : null;
}
const ids = () => store.getState().sequences.map((seq) => seq.id);
const { undo, redo, switchSequence } = {
  undo: () => store.getState().undo(),
  redo: () => store.getState().redo(),
  switchSequence: (id) => store.getState().switchSequence(id),
};

test('undo on A keeps a later edit on B and a timeline made after the step', () => {
  openProject();
  deleteClip('a-1');
  switchSequence('B');
  deleteClip('b-2');
  const c = store.getState().addSequence('Timeline C');
  switchSequence('A');

  undo();
  assert.deepEqual(clipIds('A'), ['a-0', 'a-1', 'a-2'], 'the step on A is undone');
  assert.deepEqual(clipIds('B'), ['b-0', 'b-1'], 'B keeps the edit made after it');
  assert.deepEqual(ids(), ['A', 'B', c], 'C, made after the step, still exists');
  assert.ok(!removedSequences().has(c) && !removedSequences().has('B'));

  redo();
  assert.deepEqual(clipIds('A'), ['a-0', 'a-2']);
  assert.deepEqual(clipIds('B'), ['b-0', 'b-1']);
  assert.deepEqual(ids(), ['A', 'B', c]);
});

test('redo on A keeps an edit made on B after the undo', () => {
  openProject();
  deleteClip('a-0');
  undo();
  switchSequence('B');
  deleteClip('b-0');
  switchSequence('A');
  redo();
  assert.deepEqual(clipIds('A'), ['a-1', 'a-2']);
  assert.deepEqual(clipIds('B'), ['b-1', 'b-2'], 'the redo does not bring b-0 back');
});

test('undo on B after a section was made on A keeps the section and its holder', () => {
  openProject();
  switchSequence('B');
  deleteClip('b-0');
  switchSequence('A');
  const s = store.getState().createSectionFromSelection(['a-1', 'a-2'], 'New section');
  assert.ok(s);
  const holderId = store.getState().clips.find((cl) => cl.kind === 'compound').id;
  switchSequence('B');

  undo();
  assert.deepEqual(clipIds('B'), ['b-0', 'b-1', 'b-2']);
  assert.ok(ids().includes(s), 'the section made on A after the step survives');
  assert.deepEqual(clipIds('A'), ['a-0', holderId], 'and so does its holder on A');
  assert.deepEqual(clipIds(s), ['a-1', 'a-2']);
  assert.ok(!removedSequences().has(s));
});

test('a create-section step still undoes and redoes the section, and nothing else', () => {
  openProject();
  const s = store.getState().createSectionFromSelection(['a-1', 'a-2'], 'New section');
  switchSequence('B');
  deleteClip('b-1');
  switchSequence('A');

  undo();
  assert.deepEqual(clipIds('A'), ['a-0', 'a-1', 'a-2']);
  assert.ok(!ids().includes(s), 'undoing the step removes the section it made');
  assert.ok(removedSequences().has(s), 'on purpose, as far as a save is concerned');
  assert.deepEqual(clipIds('B'), ['b-0', 'b-2'], 'B keeps its later edit');

  redo();
  assert.ok(ids().includes(s), 'redo brings the section back');
  assert.ok(!removedSequences().has(s));
  assert.deepEqual(clipIds(s), ['a-1', 'a-2']);
  assert.deepEqual(clipIds('B'), ['b-0', 'b-2']);
});

test('a delete-timeline step brings it back where it was, and redo deletes it again', () => {
  openProject();
  const c = store.getState().addSequence('Timeline C');
  switchSequence('A');
  assert.equal(store.getState().removeSequence('B').ok, true);
  switchSequence(c);
  store.getState().addTextClip('Title', 0);
  const cClips = clipIds(c);
  switchSequence('A');

  undo();
  assert.deepEqual(ids(), ['A', 'B', c], 'B is back in its place');
  assert.deepEqual(clipIds('B'), ['b-0', 'b-1', 'b-2']);
  assert.deepEqual(clipIds(c), cClips, 'C keeps the title added after the delete');
  assert.ok(!removedSequences().has('B'));

  redo();
  assert.deepEqual(ids(), ['A', c]);
  assert.ok(removedSequences().has('B'));
  assert.deepEqual(clipIds(c), cClips);
});

test('a reorder step puts the order back without undoing edits made since', () => {
  openProject();
  const c = store.getState().addSequence('Timeline C');
  switchSequence('A');
  store.getState().reorderTimelineTabs(c, 'A', 'before');
  assert.deepEqual(ids(), [c, 'A', 'B']);
  switchSequence('B');
  deleteClip('b-0');
  switchSequence('A');

  undo();
  assert.deepEqual(ids(), ['A', 'B', c]);
  assert.deepEqual(clipIds('B'), ['b-1', 'b-2']);
});

test('undoing a section edit puts its holder back but keeps a later edit on the parent', () => {
  openProject({ section: true });
  switchSequence('S');
  deleteClip('s-1');
  const parent = () => store.getState().sequences.find((seq) => seq.id === 'A').clips;
  assert.equal(parent().find((cl) => cl.id === 'hS').durationFrames, 30, 'the holder followed the shorter section');
  switchSequence('A');
  deleteClip('a-0');
  switchSequence('S');

  undo();
  assert.deepEqual(clipIds('S'), ['s-0', 's-1']);
  assert.deepEqual(parent().map((cl) => cl.id), ['a-1', 'a-2', 'hS'], 'a-0 stays deleted on A');
  assert.equal(parent().find((cl) => cl.id === 'hS').durationFrames, 60, 'the holder matches the section again');
});

test('a section made from inside another section takes its holder on Main with it on undo', () => {
  openProject({ section: true });
  switchSequence('S');
  const fresh = store.getState().createEmptySection('Empty');
  assert.equal(store.getState().activeSequenceId, fresh, 'the new section opens');
  const onA = () => store.getState().sequences.find((seq) => seq.id === 'A').clips;
  const newHolder = onA().find((cl) => cl.sequenceId === fresh);
  assert.ok(newHolder, 'its holder is on A, not on the timeline whose stack has the step');
  switchSequence('A');
  deleteClip('a-0');
  switchSequence('S');

  undo();
  assert.ok(!ids().includes(fresh));
  assert.deepEqual(onA().map((cl) => cl.id), ['a-1', 'a-2', 'hS'], 'holder gone, a-0 still deleted');
  redo();
  assert.ok(ids().includes(fresh));
  assert.deepEqual(onA().map((cl) => cl.id), ['a-1', 'a-2', 'hS', newHolder.id]);
});

test('a step is settled once its edit has run: later media changes elsewhere are not part of it', async () => {
  openProject();
  store.setState({
    assets: [{ id: 'clip-b', name: 'b.mp4', kind: 'video', path: 'C:/media/b.mp4', url: 'file:///C:/media/b.mp4', durationFrames: 300 }],
    sequences: store.getState().sequences.map((seq) => (seq.id === 'B'
      ? { ...seq, clips: seq.clips.map((cl) => ({ ...cl, assetId: 'clip-b' })) }
      : seq)),
  });
  deleteClip('a-1');
  await null;
  // A preview proxy finished: every clip of that media follows the new file.
  store.getState().updateAsset('clip-b', { url: 'file:///C:/media/b-proxy.mp4' });
  undo();
  assert.deepEqual(clipIds('A'), ['a-0', 'a-1', 'a-2']);
  const b = store.getState().sequences.find((seq) => seq.id === 'B');
  assert.ok(b.clips.every((cl) => cl.src === 'file:///C:/media/b-proxy.mp4'), 'B still plays the new file');
});

test('a frame-rate change between the step and the undo keeps B\'s later edit', () => {
  openProject();
  deleteClip('a-2');
  switchSequence('B');
  deleteClip('b-1');
  switchSequence('A');
  store.getState().setFps(60);
  undo();
  assert.deepEqual(clipIds('A'), ['a-0', 'a-1', 'a-2']);
  assert.equal(store.getState().clips.find((cl) => cl.id === 'a-2').startFrame, 120);
  assert.deepEqual(clipIds('B'), ['b-0', 'b-2']);
});

test('a delete-section step still restores the section and the holder it unwrapped', () => {
  openProject({ section: true });
  assert.equal(store.getState().deleteSection('S').ok, true);
  assert.ok(!ids().includes('S'));
  switchSequence('B');
  deleteClip('b-2');
  switchSequence('A');

  undo();
  assert.deepEqual(ids(), ['A', 'B', 'S']);
  assert.deepEqual(clipIds('A'), ['a-0', 'a-1', 'a-2', 'hS']);
  assert.deepEqual(clipIds('S'), ['s-0', 's-1']);
  assert.deepEqual(clipIds('B'), ['b-0', 'b-1'], 'B keeps its later edit');
});
