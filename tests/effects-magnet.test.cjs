/**
 * Per-track magnet, filters/VFX on clips, Copy/Paste effects, Text-tab titles
 * and masks, driven through the real store.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');
const { buildSync } = require('esbuild');

const bundled = buildSync({ entryPoints: [path.join(__dirname, '../src/store/projectStore.ts')], bundle: true, platform: 'node', format: 'cjs', write: false });
const compiled = new Module(path.join(__dirname, 'effects-store.cjs'), module);
compiled.filename = path.join(__dirname, 'effects-store.cjs');
compiled._compile(bundled.outputFiles[0].text, compiled.filename);
const { useProjectStore: store, trackMagnet, flattenCompounds, resetSequenceHistoryForTests } = compiled.exports;

const clip = (id, kind, start, duration, trackId, extra = {}) =>
  ({ id, kind, startFrame: start, durationFrames: duration, trackId, trimBefore: 0, volume: 1, name: id, ...extra });

function setup(clips, extra = {}) {
  if (typeof resetSequenceHistoryForTests === 'function') resetSequenceHistoryForTests();
  store.setState({
    clips,
    tracks: [
      { id: 'v1', name: 'V1', kind: 'video' },
      { id: 'v2', name: 'V2', kind: 'video' },
      { id: 'a1', name: 'A1', kind: 'audio' },
      { id: 't1', name: 'T1', kind: 'text' },
    ],
    selectedClipId: null, selectedClipIds: [], transitions: [], dividers: [],
    relink: false, magnet: true, zoom: 1, playhead: 0, past: [], future: [], assets: [],
    effectsClipboard: null,
    settings: { ...store.getState().settings, fps: 30, width: 1920, height: 1080 },
    sequences: [{ id: 'sequence-root', name: 'Timeline 1', role: 'timeline', tracks: [], clips: [], transitions: [], dividers: [] }],
    ...extra,
  });
}
const S = () => store.getState();
const get = (id) => S().clips.find((c) => c.id === id);

// --- per-track magnet ------------------------------------------------------

test('a row follows the global magnet unless it opted out', () => {
  const tracks = [{ id: 'v1', kind: 'video' }, { id: 'v2', kind: 'video', magnet: false }];
  assert.equal(trackMagnet(true, tracks, 'v1'), true);
  assert.equal(trackMagnet(true, tracks, 'v2'), false);
  assert.equal(trackMagnet(false, tracks, 'v1'), false, 'the global switch still turns every row off');
});

test('deleting on an opted-out row leaves its gap; a magnet row still closes', () => {
  setup([
    clip('a', 'video', 0, 100, 'v1'), clip('b', 'video', 100, 100, 'v1'), clip('c', 'video', 200, 100, 'v1'),
    clip('x', 'video', 0, 100, 'v2'), clip('y', 'video', 100, 100, 'v2'), clip('z', 'video', 200, 100, 'v2'),
  ]);
  S().setTrackMagnet('v2', false);
  assert.equal(S().tracks.find((t) => t.id === 'v2').magnet, false);
  S().setSelectedClips(['b', 'y'], 'b');
  S().deleteSelected();
  assert.equal(get('c').startFrame, 100, 'V1 packs');
  assert.equal(get('z').startFrame, 200, 'V2 keeps its hole');
});

test('dragging on an opted-out row does not shove its neighbours', () => {
  setup([clip('x', 'video', 0, 100, 'v2'), clip('y', 'video', 300, 100, 'v2')]);
  S().setTrackMagnet('v2', false);
  S().beginClipMoveDrag();
  S().moveClip('x', 150, 'v2');
  S().finishClipMove('x', 0);
  assert.equal(get('x').startFrame, 150);
  assert.equal(get('y').startFrame, 300, 'no pack, no push');
});

test('turning a row back on packs it, and the switch is undoable', () => {
  setup([clip('x', 'video', 0, 100, 'v2'), clip('y', 'video', 300, 100, 'v2')], { tracks: [
    { id: 'v1', name: 'V1', kind: 'video' }, { id: 'v2', name: 'V2', kind: 'video', magnet: false },
  ] });
  S().setTrackMagnet('v2', true);
  assert.equal(S().tracks.find((t) => t.id === 'v2').magnet, undefined);
  assert.equal(get('y').startFrame, 100, 'the gap closes the moment magnet comes back');
  S().undo();
  assert.equal(S().tracks.find((t) => t.id === 'v2').magnet, false);
  assert.equal(get('y').startFrame, 300);
});

test('trimming a clip on an opted-out row does not ripple the row', () => {
  setup([clip('x', 'video', 0, 100, 'v2'), clip('y', 'video', 100, 100, 'v2')], { tracks: [
    { id: 'v1', name: 'V1', kind: 'video' }, { id: 'v2', name: 'V2', kind: 'video', magnet: false },
  ] });
  S().resizeClip('x', 60);
  S().finishClipResize('x', 'end');
  assert.equal(get('x').durationFrames, 60);
  assert.equal(get('y').startFrame, 100);
});

// --- speed changes with magnet off -----------------------------------------------

test('magnet off: a slowed clip grows into the gap and pushes nothing', () => {
  setup([clip('a', 'video', 0, 100, 'v1'), clip('b', 'video', 300, 100, 'v1')], { magnet: false });
  S().setClipsSpeed(['a'], 0.5);
  assert.equal(get('a').durationFrames, 200);
  assert.equal(get('a').trackId, 'v1', 'it fits the gap, so it stays');
  assert.equal(get('b').startFrame, 300, 'the next clip does not move');
});

test('magnet off: a slowed clip that would overlap steps up to a free video row', () => {
  setup([clip('a', 'video', 0, 100, 'v1'), clip('b', 'video', 120, 100, 'v1')], { magnet: false });
  S().setClipsSpeed(['a'], 0.5);
  assert.equal(get('a').startFrame, 0, 'it keeps its start');
  assert.equal(get('a').durationFrames, 200);
  assert.equal(get('a').trackId, 'v2', 'the free row above takes it');
  assert.equal(get('b').startFrame, 120, 'the neighbour stays where it was');
  assert.equal(get('b').trackId, 'v1');
});

test('magnet off: with every row busy the slowed clip gets a new row', () => {
  setup([
    clip('a', 'video', 0, 100, 'v1'), clip('b', 'video', 120, 100, 'v1'),
    clip('c', 'video', 50, 200, 'v2'),
  ], { magnet: false });
  const before = S().tracks.length;
  S().setClipsSpeed(['a'], 0.5);
  const track = S().tracks.find((t) => t.id === get('a').trackId);
  assert.equal(S().tracks.length, before + 1);
  assert.equal(track.kind, 'video');
  assert.ok(!['v1', 'v2'].includes(track.id));
  assert.equal(get('b').startFrame, 120);
  assert.equal(get('c').startFrame, 50);
});

test('magnet on still ripples the row, and a row with its own magnet off does not', () => {
  setup([clip('a', 'video', 0, 100, 'v1'), clip('b', 'video', 100, 100, 'v1')], { magnet: true });
  S().setClipsSpeed(['a'], 0.5);
  assert.equal(get('b').startFrame, 200, 'magnet on: the row ripples as before');
  setup([clip('a', 'video', 0, 100, 'v1'), clip('b', 'video', 100, 100, 'v1')], {
    magnet: true,
    tracks: [{ id: 'v1', name: 'V1', kind: 'video', magnet: false }, { id: 'v2', name: 'V2', kind: 'video' }],
  });
  S().setClipsSpeed(['a'], 0.5);
  assert.equal(get('b').startFrame, 100, 'this row opted out');
  assert.equal(get('a').trackId, 'v2');
});

test('magnet off: slowed sound spills to another lane instead of shoving the next take', () => {
  setup([clip('s1', 'audio', 0, 100, 'a1'), clip('s2', 'audio', 110, 100, 'a1')], { magnet: false });
  S().setClipsSpeed(['s1'], 0.5);
  assert.equal(get('s2').startFrame, 110);
  assert.equal(get('s2').trackId, 'a1');
  assert.notEqual(get('s1').trackId, 'a1', 'the longer take moved to its own lane');
});

test('a title dropped anywhere goes in at the playhead', () => {
  setup([], { playhead: 240 });
  const t = S().addTextFromLook('title');
  assert.equal(t.startFrame, 240);
});

// --- filters and video effects ----------------------------------------------

test('a filter replaces the filter; video effects stack once each; audio takes none', () => {
  setup([clip('v', 'video', 0, 100, 'v1'), clip('s', 'audio', 0, 100, 'a1')]);
  assert.equal(S().applyEffect(['v', 's'], 'vivid'), 1);
  S().applyEffect(['v'], 'blur', 0.3);
  S().applyEffect(['v'], 'noir');
  S().applyEffect(['v'], 'blur', 0.8);
  assert.deepEqual(get('v').effects, [{ id: 'noir', amount: 1 }, { id: 'blur', amount: 0.8 }]);
  assert.equal(get('s').effects, undefined);
  assert.equal(S().applyEffect(['v'], 'no-such-effect'), 0);
});

test('strength is clamped, removal leaves no empty list, and both undo', () => {
  setup([clip('v', 'video', 0, 100, 'v1')]);
  S().applyEffect(['v'], 'vignette');
  S().setEffectAmount(['v'], 'vignette', 7);
  assert.equal(get('v').effects[0].amount, 1);
  S().removeEffect(['v'], 'vignette');
  assert.equal(get('v').effects, undefined);
  S().undo();
  assert.equal(get('v').effects.length, 1);
});

test('locked rows refuse effects', () => {
  setup([clip('v', 'video', 0, 100, 'v1')], { tracks: [{ id: 'v1', name: 'V1', kind: 'video', locked: true }] });
  assert.equal(S().applyEffect(['v'], 'sepia'), 0);
});

// --- copy / paste effects -------------------------------------------------------

test('Copy effects carries the look but never the speed', () => {
  setup([
    clip('src', 'video', 0, 100, 'v1', {
      scale: 0.8, posX: 0.1, posY: -0.2, playbackRate: 2, volume: 0.4,
      keyframes: [{ at: 0, scale: 0.5 }, { at: 90, scale: 1 }],
      effects: [{ id: 'warm', amount: 0.7 }, { id: 'grain', amount: 0.4 }],
      mask: { shape: 'circle', x: 0, y: 0, width: 0.3, height: 0.5, rotation: 0, radius: 0, feather: 0.01, opacity: 1, invert: false, outside: 'hide', blur: 0.02 },
    }),
    clip('dst', 'video', 100, 50, 'v1', { playbackRate: 1, volume: 1 }),
  ]);
  assert.equal(S().copyEffects('src'), true);
  assert.equal(S().pasteEffects(['dst']), 1);
  const d = get('dst');
  assert.equal(d.scale, 0.8);
  assert.equal(d.posX, 0.1);
  assert.equal(d.posY, -0.2);
  assert.deepEqual(d.effects, [{ id: 'warm', amount: 0.7 }, { id: 'grain', amount: 0.4 }]);
  assert.equal(d.mask.shape, 'circle');
  assert.equal(d.playbackRate, 1, 'speed is not copied');
  assert.equal(d.volume, 1, 'volume is not copied');
  assert.deepEqual(d.keyframes, [{ at: 0, scale: 0.5 }], 'keys past the shorter clip are dropped');
  // A later edit to the source does not reach the pasted copy.
  get('src').effects[0].amount = 0.1;
  assert.equal(get('dst').effects[0].amount, 0.7);
});

test('pasting the effects of an untouched clip resets the target', () => {
  setup([clip('plain', 'video', 0, 100, 'v1'), clip('busy', 'video', 100, 100, 'v1', { scale: 2, effects: [{ id: 'bw', amount: 1 }] })]);
  S().copyEffects('plain');
  S().pasteEffects(['busy']);
  assert.equal(get('busy').scale, undefined);
  assert.equal(get('busy').effects, undefined);
});

test('text clips take the transform but not picture effects', () => {
  setup([clip('src', 'video', 0, 100, 'v1', { scale: 1.5, effects: [{ id: 'sepia', amount: 1 }] }), clip('t', 'text', 0, 100, 't1', { text: 'Hi' })]);
  S().copyEffects('src');
  S().pasteEffects(['t']);
  assert.equal(get('t').scale, 1.5);
  assert.equal(get('t').effects, undefined);
});

// --- text tab -------------------------------------------------------------------------

test('a title style lands on a free text row, and a second one on its own row', () => {
  setup([]);
  const first = S().addTextFromLook('impact', { startFrame: 30 });
  assert.equal(first.trackId, 't1');
  assert.equal(first.textLook, 'impact');
  assert.equal(first.fontSize, Math.round(0.11 * 1080));
  const second = S().addTextFromLook('neon', { startFrame: 40, posX: 0.2, posY: -0.1 });
  assert.notEqual(second.trackId, 't1', 'overlapping titles never share a row');
  assert.equal(S().tracks.find((t) => t.id === second.trackId).kind, 'text');
  assert.equal(second.posX, 0.2);
  assert.equal(second.posY, -0.1);
  const third = S().addTextFromLook('caption', { startFrame: 1000 });
  assert.equal(third.trackId, 't1', 'a free span on the first row is reused');
});

// --- masks -------------------------------------------------------------------------------

test('masks are sanitised, patched, removed and undoable', () => {
  setup([clip('v', 'video', 0, 100, 'v1')]);
  S().setClipMask(['v'], { shape: 'rectangle', x: 9, y: 0, width: 0.5, height: 0.5, rotation: 0, radius: 3, feather: 0, opacity: 2, invert: false, outside: 'hide', blur: 0.02 });
  assert.equal(get('v').mask.x, 2, 'offset clamped');
  assert.equal(get('v').mask.radius, 0.5);
  assert.equal(get('v').mask.opacity, 1);
  S().patchClipMask(['v'], { outside: 'blur', invert: true });
  assert.equal(get('v').mask.outside, 'blur');
  assert.equal(get('v').mask.invert, true);
  S().setClipMask(['v'], undefined);
  assert.equal(get('v').mask, undefined);
  S().undo();
  assert.equal(get('v').mask.shape, 'rectangle');
});

test('a section passes its look and mask to the clips inside it', () => {
  const inner = [clip('i', 'video', 0, 100, 'v1', { effects: [{ id: 'blur', amount: 0.5 }] })];
  const section = clip('sec', 'compound', 0, 100, 'v1', {
    sequenceId: 'inner', effects: [{ id: 'bw', amount: 1 }],
    mask: { shape: 'circle', x: 0, y: 0, width: 0.5, height: 0.5, rotation: 0, radius: 0, feather: 0, opacity: 1, invert: false, outside: 'hide', blur: 0.02 },
  });
  const flat = flattenCompounds([section], [{ id: 'inner', name: 'In', role: 'section', tracks: [], clips: inner, transitions: [], dividers: [] }]);
  const child = flat.find((c) => c.id === 'sec:i');
  assert.deepEqual(child.effects.map((e) => e.id), ['blur', 'bw'], "the clip's own look first, then the section's");
  assert.equal(child.mask.shape, 'circle');
});
