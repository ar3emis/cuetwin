const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { transformSync } = require('esbuild');
const m = { exports: {} };
new Function(
  'module',
  'exports',
  transformSync(fs.readFileSync('src/edit/trackMaintenance.ts', 'utf8'), { loader: 'ts', format: 'cjs' }).code,
)(m, m.exports);
const {
  canDeleteEmptyTrack,
  emptyTrackIdsToDelete,
  clipsOnAnyTimeline,
  deleteTrackBlockMessage,
} = m.exports;

const tracks = [
  { id: 'v1', kind: 'video', name: 'V1' },
  { id: 'v2', kind: 'video', name: 'V2' },
  { id: 'a1', kind: 'audio', name: 'A1' },
];

test('a track with clips cannot be deleted', () => {
  const clips = [{ trackId: 'v2' }];
  assert.deepEqual(canDeleteEmptyTrack('v2', tracks, clips), { ok: false, reason: 'has-clips' });
  assert.equal(deleteTrackBlockMessage('has-clips'), 'This track still has clips.');
  assert.deepEqual(emptyTrackIdsToDelete(tracks, clips), ['v1']);
});

test('the last track of a kind is kept even when empty', () => {
  assert.deepEqual(canDeleteEmptyTrack('a1', tracks, []), { ok: false, reason: 'last-of-kind' });
  assert.deepEqual(canDeleteEmptyTrack('v2', tracks, []), { ok: true });
  assert.deepEqual(emptyTrackIdsToDelete(tracks, []), ['v2']);
});

test('bulk delete keeps one empty track of each kind', () => {
  const all = [
    { id: 'v1', kind: 'video', name: 'V1' },
    { id: 'v2', kind: 'video', name: 'V2' },
    { id: 'v3', kind: 'video', name: 'V3' },
    { id: 'a1', kind: 'audio', name: 'A1' },
    { id: 'a2', kind: 'audio', name: 'A2' },
    { id: 't1', kind: 'text', name: 'T1' },
  ];
  assert.deepEqual(emptyTrackIdsToDelete(all, []).sort(), ['a2', 'v2', 'v3']);
});

test('clips on a nested section still protect their track', () => {
  const live = [{ trackId: 'v1', kind: 'compound', sequenceId: 'sec' }];
  const sequences = [
    { id: 'sequence-root', clips: live },
    { id: 'sec', role: 'section', parentSequenceId: 'sequence-root', clips: [{ trackId: 'v2' }] },
  ];
  const all = clipsOnAnyTimeline(live, sequences, 'sequence-root');
  assert.equal(canDeleteEmptyTrack('v2', tracks, all).ok, false);
});

test('a sibling timeline with the same track id does not block delete', () => {
  const live = [];
  const sequences = [
    { id: 'sequence-root', clips: live },
    { id: 'other', role: 'timeline', clips: [{ trackId: 'v2' }] },
  ];
  const all = clipsOnAnyTimeline(live, sequences, 'sequence-root');
  assert.equal(canDeleteEmptyTrack('v2', tracks, all).ok, true);
});
