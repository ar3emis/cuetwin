const test = require('node:test');
const assert = require('node:assert/strict');
const { buildSync } = require('esbuild');
const Module = require('node:module');
const path = require('node:path');
const fs = require('node:fs');

const bundle = buildSync({ stdin: { contents: `export { flattenCompounds, applyTrackFlags } from './src/store/projectStore';
  export { exportTransitionsForRender, previewTransitionsForRender } from './src/edit/exportTransitions';`,
  resolveDir: path.resolve(__dirname, '..') }, bundle: true, write: false, platform: 'node', format: 'cjs' });
const compiled = new Module(path.join(__dirname, 'compound-transition-module.cjs'), module);
compiled.filename = path.join(__dirname, 'compound-transition-module.cjs');
compiled._compile(bundle.outputFiles[0].text, compiled.filename);
const { flattenCompounds: flatten, applyTrackFlags: flags, exportTransitionsForRender: prepare, previewTransitionsForRender: preview } = compiled.exports;
const clip = (id, startFrame, durationFrames, extra = {}) => ({ id, kind: 'video', name: id, trackId: 'v1',
  trimBefore: 30, startFrame, durationFrames, ...extra });
const holder = (id, sequenceId, startFrame, durationFrames, extra = {}) => clip(id, startFrame, durationFrames,
  { kind: 'compound', sequenceId, trimBefore: 0, ...extra });
const join = (fromClipId = 'a', toClipId = 'b', durationFrames = 20) => ({ id: 'join', kind: 'dissolve', fromClipId, toClipId, durationFrames });
const sequence = (id, clips, transitions = []) => ({ id, clips, transitions, tracks: [] });

test('muted video rows inside sections and muted parent holders cannot leak soundtrack into export', () => {
  const child = { id: 'child', clips: [clip('picture', 0, 60, { volume: 1 }),
    { ...clip('narration', 0, 60, { volume: 1 }), kind: 'audio', trackId: 'a1' }],
    tracks: [{ id: 'v1', kind: 'video', muted: true }, { id: 'a1', kind: 'audio', muted: false }] };
  const mainTracks = [{ id: 'main-video', kind: 'video', muted: false }];
  const onMain = [holder('use', 'child', 0, 60, { trackId: 'main-video', volume: 1 })];
  const exported = flags(flatten(onMain, [child], 0, mainTracks), mainTracks);
  assert.equal(exported.find(c => c.id === 'use:picture').volume, 0);
  assert.equal(exported.find(c => c.id === 'use:narration').volume, 1);
  const mutedParent = flags(flatten(onMain, [child], 0, [{ ...mainTracks[0], muted: true }]), mainTracks);
  assert.equal(mutedParent.find(c => c.id === 'use:picture').volume, 0);
  assert.equal(mutedParent.find(c => c.id === 'use:narration').volume, 1);
  const silentSection = flags(flatten([{ ...onMain[0], volume: 0 }], [child], 0, mainTracks), mainTracks);
  assert.ok(silentSection.every(c => c.volume === 0));
});
const inner = sequence('inner', [clip('a', 0, 60), clip('b', 60, 60)], [join()]);

test('trimmed compound and repeated occurrences map joins to their own flattened leaves', () => {
  const clips = [holder('first', 'inner', 30, 90, { trimBefore: 15 }), holder('second', 'inner', 150, 120)];
  const flat = flatten(clips, [inner]);
  const output = prepare(clips, [], [inner], flat);
  assert.deepEqual(output, [
    { ...join(), id: 'first:join', fromClipId: 'first:a', toClipId: 'first:b' },
    { ...join(), id: 'second:join', fromClipId: 'second:a', toClipId: 'second:b' },
  ]);
  assert.equal(flat.find(c => c.id === output[0].toClipId).startFrame, 75);
  assert.equal(flat.find(c => c.id === output[1].toClipId).startFrame, 210);
});

test('nested compound rates and trims use the real flattening frame grid', () => {
  const middle = sequence('middle', [holder('nested', 'inner', 0, 120)]);
  const clips = [holder('outer', 'middle', 20, 45, { trimBefore: 15, playbackRate: 2 })];
  const flat = flatten(clips, [inner, middle]);
  const output = prepare(clips, [], [inner, middle], flat);
  assert.deepEqual(output, [{ ...join(), id: 'outer:nested:join', fromClipId: 'outer:nested:a',
    toClipId: 'outer:nested:b', durationFrames: 10 }]);
  assert.equal(flat.find(c => c.id === output[0].toClipId).startFrame, 43);
  assert.equal(flat.find(c => c.id === output[0].fromClipId).playbackRate, 2);
  assert.equal(flat[0].startFrame + flat[0].durationFrames, flat[1].startFrame);
  assert.equal(Math.max(...flat.map(c => c.startFrame + c.durationFrames)), 65);
  assert.equal(flat.reduce((sum, c) => sum + c.durationFrames, 0), 45);
});

test('many accelerated one-frame shots share boundaries and never extend the compound duration', () => {
  const small = sequence('small', Array.from({ length: 100 }, (_, index) => clip(`shot-${index}`, index, 1)));
  const clips = [holder('fast', 'small', 17, 50, { playbackRate: 2 })];
  const flat = flatten(clips, [small]);
  assert.equal(flat.length, 50);
  assert.equal(flat[0].startFrame, 17);
  assert.equal(flat.at(-1).startFrame + flat.at(-1).durationFrames, 67);
  for (let index = 1; index < flat.length; index++) {
    assert.equal(flat[index - 1].startFrame + flat[index - 1].durationFrames, flat[index].startFrame);
  }
});

test('scaled joins use symmetric whole-frame handles without lengthening the programme', () => {
  const sped = sequence('sped', inner.clips, [join('a', 'b', 10)]);
  const clips = [holder('fast', 'sped', 0, 60, { playbackRate: 2 })];
  const flat = flatten(clips, [sped]);
  const output = prepare(clips, [], [sped], flat);
  assert.equal(output[0].durationFrames, 4);
  assert.equal(Math.max(...flat.map(c => c.startFrame + c.durationFrames)), 60);
});

test('compound trim can touch a complete join window but cannot cut through it', () => {
  const whole = [holder('holder', 'inner', 0, 70, { trimBefore: 50 })];
  const wholeFlat = flatten(whole, [inner]);
  assert.equal(prepare(whole, [], [inner], wholeFlat)[0].durationFrames, 20);
  assert.equal(wholeFlat.find(c => c.id === 'holder:a').durationFrames, 10);
  const partial = [holder('holder', 'inner', 0, 60, { trimBefore: 55 })];
  assert.throws(() => prepare(partial, [], [inner], flatten(partial, [inner])), /trim cuts through/);
  assert.deepEqual(preview(partial, [], [inner], flatten(partial, [inner])), []);
  const after = [holder('holder', 'inner', 0, 35, { trimBefore: 85 })];
  assert.deepEqual(prepare(after, [], [inner], flatten(after, [inner])), []);
});

test('preview receives the same nested occurrence IDs as export without crashing on another partial join', () => {
  const clips = [holder('good', 'inner', 0, 120), holder('partial', 'inner', 120, 60, { trimBefore: 55 })];
  const flat = flatten(clips, [inner]);
  const visible = preview(clips, [], [inner], flat);
  assert.deepEqual(visible, [{ ...join(), id: 'good:join', fromClipId: 'good:a', toClipId: 'good:b' }]);
  assert.ok(visible.every(item => flat.some(c => c.id === item.fromClipId) && flat.some(c => c.id === item.toClipId)));
  const panel = fs.readFileSync(path.join(__dirname, '../src/components/PreviewPanel.tsx'), 'utf8');
  assert.match(panel, /previewTransitionsForRender\(clips, transitions, sequences, visibleClips\)/);
  assert.match(panel, /transitions: visibleTransitions/);
});

test('cross-compound join bounds borrowed windows to the boundary shot', () => {
  const left = sequence('left', [clip('a', 0, 120)]), right = sequence('right', [clip('b', 0, 120, { trackId: 'v2' })]);
  const clips = [holder('left', 'left', 0, 60, { trimBefore: 30 }), holder('right', 'right', 60, 60, { trimBefore: 30 })];
  const sequences = [left, right], flat = flatten(clips, sequences);
  assert.deepEqual(prepare(clips, [join('left', 'right')], sequences, flat),
    [{ ...join('left:a', 'right:b'), compoundBoundary: true }]);
  const nearCut = sequence('left', [clip('a', 0, 95), clip('next', 95, 25)]);
  const bounded = prepare(clips, [join('left', 'right')], [nearCut, right], flatten(clips, [nearCut, right]));
  assert.equal(bounded[0].fromHandleFrames, 5);
  assert.equal(bounded[0].durationFrames, 20);
});

test('compound boundary rejects actual layers but holds before titles outside its trim', () => {
  const right = sequence('right', [clip('b', 0, 120)]);
  const clips = [holder('left', 'left', 0, 60, { trimBefore: 30 }), holder('right', 'right', 60, 60, { trimBefore: 30 })];
  for (const overlay of [clip('overlay', 0, 120), clip('title', 92, 18, { kind: 'text' })]) {
    const left = sequence('left', [clip('a', 0, 120), overlay]);
    const sequences = [left, right];
    if (overlay.kind === 'text') {
      assert.equal(prepare(clips, [join('left', 'right')], sequences, flatten(clips, sequences))[0].fromHandleFrames, 2);
    } else assert.throws(() => prepare(clips, [join('left', 'right')], sequences, flatten(clips, sequences)), /Layered|layered/);
  }
});

test('complete sections dissolve at their edges without requiring extra footage outside them', () => {
  const sequences = [sequence('left', [clip('a', 0, 60, { trimBefore: 0 })]),
    sequence('right', [clip('b', 0, 60, { trimBefore: 0 })])];
  const clips = [holder('left', 'left', 0, 60), holder('right', 'right', 60, 60)];
  const flat = flatten(clips, sequences);
  const output = prepare(clips, [join('left', 'right', 4)], sequences, flat);
  assert.deepEqual(output, [{ ...join('left:a', 'right:b', 4), compoundBoundary: true,
    fromHandleFrames: 0, toHandleFrames: 0 }]);
  assert.deepEqual(preview(clips, [join('left', 'right', 4)], sequences, flat), output);
});
