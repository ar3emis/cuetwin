// A section's holder on its parent is as long as the section: leaving the
// section resizes it (switchSequence -> syncSectionHolders). An undo step on
// the parent records the parent's clips as they were, holder included, so
// undoing or redoing an older step there put the holder back at the length its
// section had back then, although the section had been edited since on its
// own stack (holder 60, section 30). It stayed wrong until the section was
// entered and left again, and with magnet on the parent's packing was off.
// Undo and redo now bring the open timeline's holders in step with the
// sections as they are, without a step of their own.
// Run: node --test tests/undo-section-holders.test.cjs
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
const { useProjectStore: store } = loadSrc(
  `export { useProjectStore } from './src/store/projectStore';`,
  'undo-section-holders-lib.cjs',
);

const TRACKS = [
  { id: 'track-v1', name: 'V1', kind: 'video', locked: false, muted: false },
  { id: 'track-a1', name: 'A1', kind: 'audio', locked: false, muted: false },
];
const clip = (id, startFrame, durationFrames = 30) => ({
  id, name: id, kind: 'video', trackId: 'track-v1',
  startFrame, durationFrames, trimBefore: 0, volume: 1, src: `file:///C:/media/${id}.mp4`,
});
const holder = (id, sequenceId, startFrame, durationFrames) => ({
  id, name: sequenceId, kind: 'compound', sequenceId, trackId: 'track-v1', startFrame, durationFrames, trimBefore: 0, volume: 1,
});

/**
 * Main A: a-0..a-2 (0-90), holder hS of section S (90-150), tail clip t (150-180).
 * S: s-0, s-1 (60 frames). With `nested`, S also holds section T (n-0, n-1) at 60-120.
 */
function openProject({ magnet = false, nested = false } = {}) {
  const sClips = [clip('s-0', 0), clip('s-1', 30)];
  const sequences = [
    { id: 'A', name: 'Main', role: 'timeline', tracks: TRACKS, transitions: [], dividers: [] },
    { id: 'S', name: 'Section S', role: 'section', parentSequenceId: 'A', tracks: TRACKS, clips: sClips, transitions: [], dividers: [] },
  ];
  if (nested) {
    sClips.push(holder('hT', 'T', 60, 60));
    sequences.push({ id: 'T', name: 'Section T', role: 'section', parentSequenceId: 'S', tracks: TRACKS, clips: [clip('n-0', 0), clip('n-1', 30)], transitions: [], dividers: [] });
  }
  const sSpan = nested ? 120 : 60;
  sequences[0].clips = [clip('a-0', 0), clip('a-1', 30), clip('a-2', 60), holder('hS', 'S', 90, sSpan), clip('t', 90 + sSpan)];
  store.getState().hydrate({
    version: 1, savedAt: Date.now(), name: 'Holder scratch',
    settings: { fps: 30, width: 1920, height: 1080 },
    assets: [], mediaFolders: [], tracks: TRACKS, clips: sequences[0].clips, transitions: [], dividers: [],
    sequences, activeSequenceId: 'A', playhead: 0, zoom: 1, magnet, relink: false,
    aiMessages: [], dismissedMediaPaths: [], dismissedCaptureIds: [],
  });
}

/** Select one clip on the open timeline and delete it: an ordinary undo step. */
function deleteClip(id) {
  store.setState({ selectedClipId: id, selectedClipIds: [id], selectedTransitionId: null });
  store.getState().deleteSelected();
  assert.ok(!store.getState().clips.some((c) => c.id === id), `${id} was deleted`);
}

/** Add a 30-frame clip to the end of the open timeline: another undo step. */
function appendClip(id) {
  const st = store.getState();
  st.commit('Add clip');
  const end = Math.max(0, ...st.clips.map((c) => c.startFrame + c.durationFrames));
  store.setState({ clips: [...store.getState().clips, clip(id, end)] });
}

/** A timeline's clips as the store holds them now (live arrays for the open one). */
function clipsOf(id) {
  const st = store.getState();
  return id === st.activeSequenceId ? st.clips : st.sequences.find((seq) => seq.id === id).clips;
}
const spanOf = (id) => Math.max(1, ...clipsOf(id).map((c) => c.startFrame + c.durationFrames));
const holderOf = (parentId, sectionId) => clipsOf(parentId).find((c) => c.kind === 'compound' && c.sequenceId === sectionId);
const at = (parentId, id) => clipsOf(parentId).find((c) => c.id === id);
const undo = () => store.getState().undo();
const redo = () => store.getState().redo();
const switchSequence = (id) => store.getState().switchSequence(id);

/** The open timeline as the step on top of `stack` left it: what the next undo/redo of it diffs against. */
function stepLeft(stack) {
  const st = store.getState();
  const entry = stack === 'future' ? st.future[0] : st.past[st.past.length - 1];
  return entry.sequencesAfter.find((seq) => seq.id === st.activeSequenceId).clips;
}

/** The holder of S on A must be as long as S, untrimmed, in the live arrays and in the opposite step. */
function assertHolderMatches(stack, message) {
  const h = holderOf('A', 'S');
  assert.equal(h.durationFrames, spanOf('S'), message);
  assert.equal(h.trimBefore || 0, 0);
  const recorded = stepLeft(stack).find((c) => c.id === 'hS');
  assert.equal(recorded.durationFrames, h.durationFrames, 'the opposite step records the holder as undo left it');
  assert.deepEqual(stepLeft(stack), clipsOf('A'), 'and the open timeline exactly as it is now');
}

test('undo on the parent keeps the holder as long as a section shortened since', () => {
  openProject();
  deleteClip('a-0');
  switchSequence('S');
  deleteClip('s-1');
  switchSequence('A');
  assert.equal(holderOf('A', 'S').durationFrames, 30, 'leaving S resized its holder');

  undo();
  assert.ok(at('A', 'a-0'), 'the step is undone');
  assertHolderMatches('future', 'the holder is not put back at 60');
  assert.equal(store.getState().past.length, 0, 'no step of its own');

  redo();
  assert.ok(!at('A', 'a-0'));
  assertHolderMatches('past', 'redo keeps it too');
});

test('undo on the parent keeps the holder as long as a section lengthened since', () => {
  openProject();
  deleteClip('a-2');
  switchSequence('S');
  appendClip('s-2');
  switchSequence('A');
  assert.equal(holderOf('A', 'S').durationFrames, 90);

  undo();
  assert.ok(at('A', 'a-2'));
  assertHolderMatches('future', 'the holder is not put back at 60');
});

test('redo on the parent follows a section edited after the undo', () => {
  openProject();
  deleteClip('a-1');
  undo();
  switchSequence('S');
  deleteClip('s-0');
  switchSequence('A');
  assert.equal(holderOf('A', 'S').durationFrames, 60, 's-1 still ends at 60');
  switchSequence('S');
  deleteClip('s-1');
  switchSequence('A');
  assert.equal(holderOf('A', 'S').durationFrames, 1, 'an empty section is one frame long');

  redo();
  assert.ok(!at('A', 'a-1'), 'the step is redone');
  assertHolderMatches('past', 'the holder is not put back at 60');
  undo();
  assertHolderMatches('future', 'and an undo after that keeps it as well');
});

test('with magnet on, the parent is packed around the resized holder', () => {
  openProject({ magnet: true });
  deleteClip('a-0');
  switchSequence('S');
  deleteClip('s-1');
  switchSequence('A');
  assert.equal(holderOf('A', 'S').durationFrames, 30);

  undo();
  assert.ok(at('A', 'a-0'));
  assertHolderMatches('future', 'the holder is 30 frames');
  const h = holderOf('A', 'S');
  assert.equal(at('A', 't').startFrame, h.startFrame + h.durationFrames, 'the tail clip closes up to the shorter holder');
  const v1 = clipsOf('A').filter((c) => c.trackId === 'track-v1').sort((x, y) => x.startFrame - y.startFrame);
  v1.forEach((c, i) => {
    if (i) assert.equal(c.startFrame, v1[i - 1].startFrame + v1[i - 1].durationFrames, `no gap before ${c.id}`);
  });

  redo();
  assertHolderMatches('past', 'redo too');
  assert.equal(at('A', 't').startFrame, holderOf('A', 'S').startFrame + 30);
});

test('with magnet off, nothing else on the parent moves', () => {
  openProject();
  deleteClip('a-0');
  switchSequence('S');
  deleteClip('s-1');
  switchSequence('A');

  undo();
  assertHolderMatches('future', 'the holder is 30 frames');
  assert.equal(at('A', 't').startFrame, 150, 'the tail clip stays where the step had it');
});

test('undo on a section re-syncs the nested section it holds, and Main follows', () => {
  openProject({ nested: true });
  switchSequence('S');
  deleteClip('s-0');
  switchSequence('T');
  deleteClip('n-1');
  switchSequence('S');
  assert.equal(holderOf('S', 'T').durationFrames, 30, 'leaving T resized its holder on S');

  undo();
  assert.ok(at('S', 's-0'), 'the step on S is undone');
  assert.equal(holderOf('S', 'T').durationFrames, 30, 'the holder of T is not put back at 60');
  assert.equal(holderOf('A', 'S').durationFrames, spanOf('S'), 'and the holder of S on Main follows S');
});

test('a step whose holder already matches leaves the timeline untouched', () => {
  openProject();
  deleteClip('a-0');
  const before = store.getState().past[0].clips;
  undo();
  assert.equal(store.getState().clips, before, 'the step\'s own clip array comes back as is');
});
