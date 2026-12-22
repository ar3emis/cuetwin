const { test } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');
const { buildSync } = require('esbuild');

const bundled = buildSync({ entryPoints: [path.join(__dirname, '../src/store/projectStore.ts')],
  bundle: true, platform: 'node', format: 'cjs', write: false });
const compiled = new Module(path.join(__dirname, 'section-actions-store.cjs'), module);
compiled.filename = path.join(__dirname, 'section-actions-store.cjs');
compiled._compile(bundled.outputFiles[0].text, compiled.filename);
const { useProjectStore: store, resetSequenceHistoryForTests } = compiled.exports;
const track = { id: 'v', kind: 'video', name: 'V1', locked: false, muted: false, hidden: false };
const shot = (id, start) => ({ id, kind: 'video', name: id, trackId: 'v', startFrame: start,
  durationFrames: 30, trimBefore: 0, volume: 1 });
const holder = (id, sequenceId, start) => ({ ...shot(id, start), kind: 'compound', sequenceId, durationFrames: 60 });

function setup() {
  resetSequenceHistoryForTests();
  const mainClips = [holder('use', 'section', 0), shot('later', 60)];
  const otherClips = [holder('other-use', 'section', 100)];
  const sectionClips = [shot('a', 0), shot('b', 30)];
  store.setState({ activeSequenceId: 'main', clips: mainClips, tracks: [track],
    transitions: [], dividers: [], selectedClipId: null, selectedClipIds: [],
    past: [], future: [], magnet: false, relink: false, playhead: 0, zoom: 1,
    sequences: [
      { id: 'main', name: 'Main', role: 'timeline', tracks: [track], clips: mainClips, transitions: [] },
      { id: 'section', name: 'Section 1', role: 'section', parentSequenceId: 'main',
        tracks: [track], clips: sectionClips,
        transitions: [{ id: 'join', kind: 'dissolve', fromClipId: 'a', toClipId: 'b', durationFrames: 10 }] },
      { id: 'other', name: 'Other', role: 'timeline', tracks: [track], clips: otherClips, transitions: [] },
    ] });
}

test('duplicate section copies content and transition, inserts a holder, and undoes', () => {
  setup();
  const id = store.getState().duplicateSection('section');
  assert.ok(id);
  const state = store.getState();
  const copy = state.sequences.find((s) => s.id === id);
  assert.equal(copy.name, 'Section 1 Copy');
  assert.deepEqual(copy.clips.map((c) => c.startFrame), [0, 30]);
  assert.ok(copy.clips.every((c) => !['a', 'b'].includes(c.id)));
  assert.equal(copy.transitions[0].fromClipId, copy.clips[0].id);
  assert.equal(copy.transitions[0].toClipId, copy.clips[1].id);
  assert.equal(state.clips.find((c) => c.sequenceId === id).startFrame, 60);
  assert.equal(state.clips.find((c) => c.id === 'later').startFrame, 120);
  state.undo();
  assert.equal(store.getState().sequences.some((s) => s.id === id), false);
  assert.equal(store.getState().clips.find((c) => c.id === 'later').startFrame, 60);
});

test('delete section expands each use and undo restores the section and holders', () => {
  setup();
  assert.equal(store.getState().deleteSection('section').ok, true);
  const state = store.getState();
  assert.equal(state.sequences.some((s) => s.id === 'section'), false);
  assert.equal(state.clips.some((c) => c.kind === 'compound'), false);
  assert.deepEqual(state.clips.filter((c) => c.id !== 'later').map((c) => c.startFrame), [0, 30]);
  assert.equal(state.transitions.length, 1);
  assert.equal(state.clips.find((c) => c.id === state.transitions[0].fromClipId).startFrame, 0);
  const other = state.sequences.find((s) => s.id === 'other');
  assert.deepEqual(other.clips.map((c) => c.startFrame), [100, 130]);
  assert.equal(other.transitions.length, 1);
  state.undo();
  assert.ok(store.getState().sequences.some((s) => s.id === 'section'));
  assert.equal(store.getState().clips.find((c) => c.id === 'use').kind, 'compound');
  assert.equal(store.getState().sequences.find((s) => s.id === 'other').clips[0].id, 'other-use');
});

test('duplicating the open section copies its live edits into the parent and can be undone there', () => {
  setup();
  store.getState().switchSequence('section');
  store.setState({ clips: [shot('a', 0), shot('b', 30), shot('c', 60)] });
  const id = store.getState().duplicateSection('section');
  const state = store.getState();
  assert.equal(state.activeSequenceId, 'section');
  assert.equal(state.sequences.find((s) => s.id === id).clips.length, 3);
  const main = state.sequences.find((s) => s.id === 'main');
  assert.equal(main.clips.find((c) => c.id === 'use').durationFrames, 90);
  assert.equal(main.clips.find((c) => c.sequenceId === id).startFrame, 90);
  assert.equal(main.clips.find((c) => c.id === 'later').startFrame, 180, JSON.stringify(main.clips.map((c) => [c.id, c.startFrame, c.durationFrames])));
  state.undo();
  assert.equal(store.getState().sequences.some((s) => s.id === id), false);
});

test('creating and opening a section does not pull a later section across clips on another track', () => {
  resetSequenceHistoryForTests();
  const upper = { ...track, id: 'v2', name: 'V2' };
  const selected = { ...shot('selected', 0), trackId: 'v2', durationFrames: 40 };
  const between = { ...shot('between', 40), durationFrames: 260 };
  const ending = { ...holder('ending', 'old-section', 300), trackId: 'v2' };
  const mainClips = [selected, between, ending];
  store.setState({
    activeSequenceId: 'main', clips: mainClips, tracks: [upper, track],
    transitions: [], dividers: [], selectedClipId: selected.id, selectedClipIds: [selected.id],
    past: [], future: [], magnet: true, relink: false,
    sequences: [
      { id: 'main', name: 'Main', role: 'timeline', tracks: [upper, track], clips: mainClips, transitions: [] },
      { id: 'old-section', name: 'Ending', role: 'section', parentSequenceId: 'main',
        tracks: [upper], clips: [{ ...shot('inner', 0), trackId: 'v2', durationFrames: 60 }], transitions: [] },
    ],
  });
  const id = store.getState().createSectionFromSelection([selected.id]);
  assert.ok(id);
  assert.equal(store.getState().clips.find(c => c.id === 'ending').startFrame, 300, 'creating section preserves later holder');
  store.getState().switchSequence(id);
  assert.equal(store.getState().sequences.find(s => s.id === 'main').clips.find(c => c.id === 'ending').startFrame, 300, 'opening section preserves later holder');
  store.getState().switchSequence('main');
  const clips = store.getState().clips;
  assert.equal(clips.find(c => c.id === 'ending').startFrame, 300);
  assert.equal(clips.find(c => c.id === 'between').startFrame, 40);
  assert.equal(clips.find(c => c.sequenceId === id).startFrame, 0);
});

function navigationSetup(playhead, overrides = {}) {
  setup();
  const use = { ...holder('use', 'section', 120), ...overrides };
  store.setState({ playhead, clips: [use, shot('later', 300)],
    sequences: store.getState().sequences.map(seq => seq.id === 'section'
      ? { ...seq, view: { playhead: 7, zoom: 2 } } : seq) });
}

test('opening a section at the parent playhead overrides its old position and keeps zoom', () => {
  for (const magnet of [false, true]) {
    for (const fromClipId of [undefined, 'use']) {
      navigationSetup(150);
      store.setState({ magnet });
      store.getState().switchSequence('section', fromClipId);
      assert.equal(store.getState().playhead, 30);
      assert.equal(store.getState().zoom, 2);
      assert.equal(store.getState().sequences.find(s => s.id === 'main').view.playhead, 150);
      store.getState().switchSequence('main');
      assert.equal(store.getState().playhead, 150);
      assert.equal(store.getState().clips.find(c => c.id === 'later').startFrame, 300);
    }
  }
});

test('section entry maps trimmed and sped-up holders into source frames', () => {
  navigationSetup(135, { trimBefore: 10, playbackRate: 2 });
  store.getState().switchSequence('section', 'use');
  assert.equal(store.getState().playhead, 40);
});

test('section tabs use the instance under the playhead; double-click uses the clicked instance', () => {
  for (const fromClipId of [undefined, 'second', 'use']) {
    navigationSetup(230);
    store.setState({ clips: [...store.getState().clips, holder('second', 'section', 200)] });
    store.getState().switchSequence('section', fromClipId);
    assert.equal(store.getState().playhead, fromClipId === 'use' ? 7 : 30);
  }
});

test('section entry respects clip boundaries and otherwise restores its own playhead', () => {
  for (const [parentFrame, expected] of [[119, 7], [120, 0], [179, 59], [180, 7]]) {
    navigationSetup(parentFrame);
    store.getState().switchSequence('section');
    assert.equal(store.getState().playhead, expected);
  }
  navigationSetup(150);
  store.setState({ sequences: store.getState().sequences.map(seq => seq.id === 'other'
    ? { ...seq, view: { playhead: 42, zoom: 3 } } : seq) });
  store.getState().switchSequence('other');
  assert.equal(store.getState().playhead, 42);
});
