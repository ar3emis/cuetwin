/**
 * 2026-09-25: Magnet ON + Relink ON, drag a video clip onto another clip's
 * slot. The displaced clip (and everything the magnet pushes after it) moved,
 * but the narration under it stayed still - the displacement was measured
 * against the already-moved layout, where the dragged clip now covered that
 * narration with a zero delta.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');
const { buildSync } = require('esbuild');
const bundled = buildSync({ entryPoints: [path.join(__dirname, '../src/store/projectStore.ts')], bundle: true, platform: 'node', format: 'cjs', write: false, logLevel: 'silent' });
const compiled = new Module(path.join(__dirname, 'timeline-store.cjs'), module);
compiled.filename = path.join(__dirname, 'timeline-store.cjs');
compiled._compile(bundled.outputFiles[0].text, compiled.filename);
const { useProjectStore: store, resetSequenceHistoryForTests } = compiled.exports;

const clip = (id, kind, start, duration, extra = {}) => ({ id, kind, startFrame: start, durationFrames: duration, trackId: kind === 'audio' ? 'a1' : 'v1', trimBefore: 0, volume: 1, name: id, ...extra });
function setup(clips, extra = {}) {
  if (typeof resetSequenceHistoryForTests === 'function') resetSequenceHistoryForTests();
  store.setState({
    clips, tracks: [{ id: 'v1', kind: 'video' }, { id: 'a1', kind: 'audio' }],
    selectedClipId: null, selectedClipIds: [], transitions: [], dividers: [], relink: true, magnet: true, zoom: 1, playhead: 0,
    past: [], future: [], assets: [],
    sequences: [{ id: 'sequence-root', name: 'Timeline 1', role: 'timeline', tracks: [], clips: [], transitions: [], dividers: [] }],
    ...extra,
  });
}
const get = (id) => store.getState().clips.find((c) => c.id === id);
const starts = () => Object.fromEntries(store.getState().clips.map((c) => [c.id, c.startFrame]));
/** The Timeline's gesture: one undo step, live preview, then drop. */
function drag(id, to) {
  const s = store.getState();
  const origin = get(id).startFrame;
  s.commit('Move clip');
  s.beginClipMoveDrag();
  store.getState().moveClip(id, to);
  const live = starts();
  store.getState().finishClipMove(id, origin);
  return live;
}
function assertNoSameTrackOverlap() {
  const clips = store.getState().clips;
  for (const a of clips) for (const b of clips) {
    if (a.id >= b.id || a.trackId !== b.trackId) continue;
    const overlap = Math.min(a.startFrame + a.durationFrames, b.startFrame + b.durationFrames) - Math.max(a.startFrame, b.startFrame);
    assert.ok(overlap <= 0, `${a.id} and ${b.id} overlap on ${a.trackId}`);
  }
}

// "a0" sorts before "P" and is longer than P, so it wins every overlap test
// against P's narration in the moved layout - the reported failure.
const reported = () => [
  clip('intro', 'video', 0, 100), clip('P', 'video', 100, 100), clip('Z', 'video', 200, 100),
  clip('a0', 'video', 300, 150, { linkId: 'l0' }),
  clip('introVo', 'audio', 10, 80), clip('voP', 'audio', 110, 80), clip('voZ', 'audio', 210, 80),
  clip('a0snd', 'audio', 300, 150, { linkId: 'l0' }),
];

test('drag onto a clip: the displaced clip\'s narration moves with it (Relink on)', () => {
  setup(reported());
  const live = drag('a0', 105);
  assert.equal(get('a0').startFrame, 100, 'dragged clip takes P\'s slot');
  assert.equal(get('P').startFrame, 250, 'P is pushed by the dragged clip\'s length');
  assert.equal(get('Z').startFrame, 350);
  assert.equal(get('voP').startFrame, 260, 'P\'s narration keeps its offset under P');
  assert.equal(get('voZ').startFrame, 360, 'later narration cascades with the magnet push');
  assert.equal(get('a0snd').startFrame, 100, 'the dragged clip\'s own linked audio moves with it');
  assert.equal(get('introVo').startFrame, 10, 'audio before the drop point is untouched');
  assert.deepEqual(live, starts(), 'the live preview shows the same landing as the drop');
  assertNoSameTrackOverlap();
});

test('same-length swap does not depend on which clip id sorts first', () => {
  for (const [dragged, displaced] of [['aa', 'zz'], ['zz', 'aa']]) {
    setup([
      clip('x', 'video', 0, 100), clip(displaced, 'video', 100, 100), clip('y', 'video', 200, 100), clip(dragged, 'video', 300, 100),
      clip('vo', 'audio', 120, 60), clip('voY', 'audio', 220, 60),
    ]);
    drag(dragged, 102);
    assert.equal(get(dragged).startFrame, 100);
    assert.equal(get(displaced).startFrame, 200);
    assert.equal(get('vo').startFrame, 220, `narration follows ${displaced} when dragging ${dragged}`);
    assert.equal(get('voY').startFrame, 320);
    assertNoSameTrackOverlap();
  }
});

test('audio linked to the displaced clip follows it too', () => {
  setup([
    clip('B', 'video', 0, 100, { linkId: 'lb' }), clip('A', 'video', 100, 100),
    clip('Bsnd', 'audio', 0, 100, { linkId: 'lb' }),
  ]);
  drag('A', 2);
  assert.equal(get('A').startFrame, 0);
  assert.equal(get('B').startFrame, 100);
  assert.equal(get('Bsnd').startFrame, 100);
});

test('closing the dragged clip\'s old gap ripples audio, spills instead of stacking, one undo', () => {
  const clips = [
    clip('X', 'video', 0, 100), clip('A', 'video', 100, 100, { linkId: 'la' }), clip('B', 'video', 200, 100), clip('C', 'video', 300, 100),
    clip('aA', 'audio', 100, 100, { linkId: 'la' }), clip('voA', 'audio', 120, 60), clip('voB', 'audio', 210, 80), clip('voC', 'audio', 310, 80),
  ];
  setup(clips.map((c) => ({ ...c })));
  const before = starts();
  drag('A', 305);
  assert.equal(get('B').startFrame, 100, 'magnet closes A\'s old gap');
  assert.equal(get('A').startFrame, 200);
  assert.equal(get('C').startFrame, 300);
  assert.equal(get('voB').startFrame, 110, 'B\'s narration ripples left with B');
  assert.equal(get('aA').startFrame, 200, 'A\'s linked audio goes with A');
  assert.equal(get('voC').startFrame, 310, 'C did not move, nor does its narration');
  assert.equal(get('voA').trackId, 'a1', 'an unmoved take keeps its channel');
  assert.notEqual(get('voB').trackId, 'a1', 'the displaced take spills to a free A-track instead of stacking');
  assertNoSameTrackOverlap();
  store.getState().undo();
  assert.deepEqual(starts(), before, 'a single undo restores the whole move');
  assert.equal(get('voB').trackId, 'a1');
});

test('Relink off: audio stays exactly where it was', () => {
  setup(reported(), { relink: false });
  drag('a0', 105);
  assert.equal(get('a0').startFrame, 100);
  assert.equal(get('P').startFrame, 250);
  assert.equal(get('voP').startFrame, 110);
  assert.equal(get('voZ').startFrame, 210);
  assert.equal(get('a0snd').startFrame, 300, 'without Relink the dragged picture leaves its sound behind');
  assert.equal(get('introVo').startFrame, 10);
});
