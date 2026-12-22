const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { transformSync } = require('esbuild');
const m = { exports: {} };
new Function(
  'module',
  'exports',
  transformSync(fs.readFileSync('src/edit/clipSelection.ts', 'utf8'), { loader: 'ts', format: 'cjs' }).code,
)(m, m.exports);
const { selectionAfterContextClick, loudnessMatchClipIds, planPlaybackFromSelection } = m.exports;

test('right-clicking inside a multi-selection keeps every clip', () => {
  const ids = ['a', 'b', 'c'];
  assert.deepEqual(selectionAfterContextClick('b', ids), ['a', 'b', 'c']);
  assert.deepEqual(selectionAfterContextClick('z', ids), ['z']);
  assert.deepEqual(selectionAfterContextClick('a', []), ['a']);
});

test('loudness matching uses the whole selection, not one clip', () => {
  assert.deepEqual(loudnessMatchClipIds(['a', 'b', 'c']), ['a', 'b', 'c']);
  assert.deepEqual(loudnessMatchClipIds(['a']), ['a'], 'one selected clip must not normalize every clip');
  assert.equal(loudnessMatchClipIds([]), undefined);
});

const clip = (id, kind, start, dur, extra = {}) => ({
  id, kind, startFrame: start, durationFrames: dur, ...extra,
});

test('play with no selection leaves the playhead alone', () => {
  assert.deepEqual(
    planPlaybackFromSelection({
      clips: [clip('a', 'video', 90, 30)],
      sequences: [],
      activeSequenceId: 'main',
      selectedClipId: null,
      selectedClipIds: [],
      playhead: 10,
    }),
    { action: 'none' },
  );
});

// Behaviour changed on purpose: Play no longer snaps to the selected clip on the
// open timeline (see planPlaybackFromSelection) - it plays from the playhead.
test('play does not snap to a selected clip on the open timeline', () => {
  assert.deepEqual(
    planPlaybackFromSelection({
      clips: [clip('a', 'video', 0, 30), clip('b', 'video', 90, 30)],
      sequences: [],
      activeSequenceId: 'section',
      selectedClipId: 'b',
      selectedClipIds: ['b'],
      playhead: 5,
    }),
    { action: 'none' },
  );
});

test('play keeps the playhead when it already covers the selected clip', () => {
  assert.deepEqual(
    planPlaybackFromSelection({
      clips: [clip('b', 'video', 90, 30)],
      sequences: [],
      activeSequenceId: 'section',
      selectedClipId: 'b',
      selectedClipIds: ['b'],
      playhead: 100,
    }),
    { action: 'none' },
  );
});

test('play does not snap to a selected section compound on Main', () => {
  assert.deepEqual(
    planPlaybackFromSelection({
      clips: [
        clip('sec-a', 'compound', 0, 60, { sequenceId: 'a' }),
        clip('sec-b', 'compound', 120, 60, { sequenceId: 'b' }),
      ],
      sequences: [],
      activeSequenceId: 'main',
      selectedClipId: 'sec-b',
      selectedClipIds: ['sec-b'],
      playhead: 10,
    }),
    { action: 'none' },
  );
});

test('play switches into the sequence that owns a selected clip', () => {
  assert.deepEqual(
    planPlaybackFromSelection({
      clips: [clip('local', 'video', 0, 30)],
      sequences: [
        { id: 'main', clips: [] },
        { id: 'section', clips: [clip('nested', 'video', 45, 30)] },
      ],
      activeSequenceId: 'main',
      selectedClipId: 'nested',
      selectedClipIds: ['nested'],
      playhead: 0,
    }),
    { action: 'switch', sequenceId: 'section', clipId: 'nested', frame: 45 },
  );
});