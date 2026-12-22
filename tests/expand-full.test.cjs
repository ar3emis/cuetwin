/**
 * Expand Full (clip right-click menu, 2026-09-25): a trimmed video clip gets
 * its whole recording back, keeping its timeline start, so it can be re-cut.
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
const helpers = buildSync({ entryPoints: [path.join(__dirname, '../src/edit/expandFull.ts')], bundle: true, platform: 'node', format: 'cjs', write: false, logLevel: 'silent' });
const hm = new Module(path.join(__dirname, 'expand-full.cjs'), module);
hm._compile(helpers.outputFiles[0].text, path.join(__dirname, 'expand-full.cjs'));
const { expandFullBlock, companionExpandedStart } = hm.exports;

const clip = (id, kind, start, duration, extra = {}) => ({ id, kind, startFrame: start, durationFrames: duration, trackId: kind === 'audio' ? 'a1' : 'v1', trimBefore: 0, volume: 1, name: id, ...extra });
const asset = (id, frames, extra = {}) => ({ id, name: id, kind: 'video', path: `C:/m/${id}.mp4`, url: '', durationFrames: frames, probed: true, thumbColor: '#000', ...extra });
function setup(clips, extra = {}) {
  if (typeof resetSequenceHistoryForTests === 'function') resetSequenceHistoryForTests();
  store.setState({
    clips, tracks: [{ id: 'v1', kind: 'video' }, { id: 'a1', kind: 'audio' }],
    selectedClipId: null, selectedClipIds: [], transitions: [], dividers: [], relink: true, magnet: true, zoom: 1, playhead: 0,
    past: [], future: [],
    assets: [asset('mA', 100), asset('mB', 300), asset('mC', 100), asset('mD', 200)],
    sequences: [{ id: 'sequence-root', name: 'Timeline 1', role: 'timeline', tracks: [], clips: [], transitions: [], dividers: [] }],
    ...extra,
  });
}
const get = (id) => store.getState().clips.find((c) => c.id === id);
function assertNoSameTrackOverlap() {
  const clips = store.getState().clips;
  for (const a of clips) for (const b of clips) {
    if (a.id >= b.id || a.trackId !== b.trackId) continue;
    const overlap = Math.min(a.startFrame + a.durationFrames, b.startFrame + b.durationFrames) - Math.max(a.startFrame, b.startFrame);
    assert.ok(overlap <= 0, `${a.id} and ${b.id} overlap on ${a.trackId}`);
  }
}
// B shows source 50-150 of a 300-frame recording, with its own soundtrack
// linked under it and narration under the next shot.
const edit = () => [
  clip('A', 'video', 0, 100, { assetId: 'mA' }),
  clip('B', 'video', 100, 100, { assetId: 'mB', trimBefore: 50, linkId: 'lB' }),
  clip('C', 'video', 200, 100, { assetId: 'mC' }),
  clip('Bsnd', 'audio', 100, 100, { assetId: 'mB', trimBefore: 50, linkId: 'lB' }),
  clip('voC', 'audio', 210, 80, { assetId: 'mD' }),
];

test('magnet on + relink on: full recording from the same start, later shots and narration ripple, audio stays in sync', () => {
  setup(edit());
  const pastBefore = store.getState().past.length;
  const r = store.getState().expandClipsFull(['B']);
  assert.deepEqual(r, { expanded: 1, droppedTransitions: 0 });
  assert.deepEqual([get('B').startFrame, get('B').trimBefore, get('B').durationFrames], [100, 0, 300]);
  assert.equal(get('C').startFrame, 400, 'the next shot ripples by the 200 restored frames');
  assert.deepEqual([get('Bsnd').startFrame, get('Bsnd').trimBefore, get('Bsnd').durationFrames, get('Bsnd').trackId], [100, 0, 300, 'a1']);
  assert.equal(get('voC').startFrame, 410, 'narration keeps its place under the shot it belongs to');
  assert.equal(get('A').startFrame, 0);
  assertNoSameTrackOverlap();
  assert.equal(store.getState().past.length, pastBefore + 1, 'one undo step');
  store.getState().undo();
  assert.deepEqual([get('B').trimBefore, get('B').durationFrames, get('C').startFrame, get('Bsnd').durationFrames], [50, 100, 200, 100]);
});

test('magnet on + relink off: only the picture expands; audio is left where it is', () => {
  setup(edit(), { relink: false });
  store.getState().expandClipsFull(['B']);
  assert.equal(get('B').durationFrames, 300);
  assert.equal(get('C').startFrame, 400);
  assert.deepEqual([get('Bsnd').startFrame, get('Bsnd').trimBefore, get('Bsnd').durationFrames], [100, 50, 100]);
  assert.equal(get('voC').startFrame, 210);
  assertNoSameTrackOverlap();
});

test('magnet off: never overwrites the next shot - the grown clip keeps its start on a free V layer', () => {
  setup(edit(), { magnet: false });
  store.getState().expandClipsFull(['B']);
  const b = get('B');
  assert.deepEqual([b.startFrame, b.durationFrames, b.trimBefore], [100, 300, 0]);
  assert.notEqual(b.trackId, 'v1', 'spilled off V1');
  assert.equal(store.getState().tracks.find((t) => t.id === b.trackId).kind, 'video');
  assert.equal(get('C').startFrame, 200, 'neighbours do not move with magnet off');
  assert.equal(get('C').trackId, 'v1');
  assert.equal(get('voC').startFrame, 210);
  assert.equal(get('Bsnd').durationFrames, 300, 'relink on: its soundtrack expands too');
  assert.equal(get('Bsnd').startFrame, 100);
  assertNoSameTrackOverlap();
});

test('magnet off with room after the clip: it just grows in place', () => {
  setup([clip('B', 'video', 100, 100, { assetId: 'mB', trimBefore: 50 }), clip('C', 'video', 600, 100, { assetId: 'mC' })], { magnet: false });
  store.getState().expandClipsFull(['B']);
  assert.deepEqual([get('B').trackId, get('B').startFrame, get('B').durationFrames], ['v1', 100, 300]);
  assert.equal(get('C').startFrame, 600);
});

test('speed 2x: full length is source / speed and keys stay on the same source frames', () => {
  setup([
    clip('B', 'video', 100, 50, { assetId: 'mB', trimBefore: 50, playbackRate: 2, keyframes: [{ at: 0, scale: 1 }, { at: 40, scale: 2 }] }),
    clip('C', 'video', 150, 100, { assetId: 'mC' }),
  ]);
  store.getState().expandClipsFull(['B']);
  const b = get('B');
  assert.deepEqual([b.startFrame, b.trimBefore, b.durationFrames, b.playbackRate], [100, 0, 150, 2]);
  assert.deepEqual(b.keyframes.map((k) => k.at), [25, 65], 'restored head = 50 source frames = 25 timeline frames');
  assert.equal(get('C').startFrame, 250);
  assertNoSameTrackOverlap();
});

test('already-full, non-video, freeze and offline clips are refused (menu item greyed)', () => {
  const assets = [asset('mB', 300), asset('mR', 300, { recordingStatus: 'saving' }), asset('mP', 300, { probed: false }), asset('mI', 1, { kind: 'image' })];
  assert.equal(expandFullBlock(clip('f', 'video', 0, 300, { assetId: 'mB' }), assets), 'already-full');
  assert.equal(expandFullBlock(clip('t', 'text', 0, 30), assets), 'not-video');
  assert.equal(expandFullBlock(clip('a', 'audio', 0, 30, { assetId: 'mB', trimBefore: 5 }), assets), 'not-video');
  assert.equal(expandFullBlock(clip('i', 'image', 0, 30, { assetId: 'mI' }), assets), 'not-video');
  assert.equal(expandFullBlock(clip('fr', 'video', 0, 30, { assetId: 'mB', trimBefore: 5, freeze: true }), assets), 'freeze');
  assert.equal(expandFullBlock(clip('gone', 'video', 0, 30, { assetId: 'missing', trimBefore: 5 }), assets), 'offline');
  assert.equal(expandFullBlock(clip('rec', 'video', 0, 30, { assetId: 'mR', trimBefore: 5 }), assets), 'offline');
  assert.equal(expandFullBlock(clip('unprobed', 'video', 0, 30, { assetId: 'mP', trimBefore: 5 }), assets), 'offline');
  assert.equal(expandFullBlock(clip('tail', 'video', 0, 100, { assetId: 'mB' }), assets), null, 'an out-point trim alone is expandable');
  setup([clip('f', 'video', 0, 300, { assetId: 'mB' })]);
  assert.deepEqual(store.getState().expandClipsFull(['f']), { expanded: 0, droppedTransitions: 0 });
  assert.equal(store.getState().past.length, 0, 'no empty undo step');
});

test('multi-selection: every selected clip expands in one step, ripples add up', () => {
  setup([
    clip('B', 'video', 0, 100, { assetId: 'mB', trimBefore: 50 }),
    clip('C', 'video', 100, 50, { assetId: 'mC', trimBefore: 20 }),
    clip('D', 'video', 150, 100, { assetId: 'mD' }),
  ]);
  const pastBefore = store.getState().past.length;
  const r = store.getState().expandClipsFull(['B', 'C', 'D']);
  assert.equal(r.expanded, 3);
  assert.deepEqual(['B', 'C', 'D'].map((id) => [get(id).startFrame, get(id).durationFrames]), [[0, 300], [300, 100], [400, 200]]);
  assert.equal(store.getState().past.length, pastBefore + 1);
  assertNoSameTrackOverlap();
});

test('transitions on the expanded edges: dropped when no source handle is left, others kept', () => {
  setup([
    clip('A', 'video', 0, 100, { assetId: 'mD', trimBefore: 0 }),
    clip('B', 'video', 100, 100, { assetId: 'mB', trimBefore: 50 }),
    clip('C', 'video', 200, 100, { assetId: 'mD', trimBefore: 50 }),
    clip('E', 'video', 300, 50, { assetId: 'mD', trimBefore: 100 }),
  ], { transitions: [
    { id: 'tAB', kind: 'dissolve', fromClipId: 'A', toClipId: 'B', durationFrames: 20 },
    { id: 'tCE', kind: 'dissolve', fromClipId: 'C', toClipId: 'E', durationFrames: 20 },
  ] });
  const r = store.getState().expandClipsFull(['B']);
  assert.equal(r.droppedTransitions, 1, 'B now starts on its first frame, so A->B has nothing to blend');
  assert.deepEqual(store.getState().transitions.map((t) => t.id), ['tCE']);
});

test('a companion with its own offset keeps the same source alignment', () => {
  // Picture source zero at 100-50=50; companion zero at 110-40=70 -> +20.
  assert.equal(companionExpandedStart({ startFrame: 100, trimBefore: 50 }, 100, { startFrame: 110, trimBefore: 40 }), 120);
  assert.equal(companionExpandedStart({ startFrame: 100, trimBefore: 50, playbackRate: 2 }, 100, { startFrame: 100, trimBefore: 50, playbackRate: 2 }), 100);
});
