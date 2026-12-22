const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { transformSync } = require('esbuild');
const m = { exports: {} };
new Function(
  'module',
  'exports',
  transformSync(fs.readFileSync('src/edit/recordingPlacement.ts', 'utf8'), { loader: 'ts', format: 'cjs' }).code,
)(m, m.exports);
const { sectionUnderPlayhead, recordingAppendFrame } = m.exports;

test('playhead on a section (including its last frame) targets that section', () => {
  const section = { kind: 'compound', trackId: 'v1', startFrame: 100, durationFrames: 40, sequenceId: 'sec-1' };
  const after = { kind: 'video', trackId: 'v1', startFrame: 140, durationFrames: 20 };
  assert.equal(sectionUnderPlayhead([section, after], 100)?.sequenceId, 'sec-1');
  assert.equal(sectionUnderPlayhead([section, after], 139)?.sequenceId, 'sec-1');
  assert.equal(sectionUnderPlayhead([section, after], 140)?.sequenceId, 'sec-1');
  assert.equal(sectionUnderPlayhead([section, after], 141), null);
});

test('a recording parked at the last frame appends after the last clip', () => {
  const clips = [{ kind: 'video', trackId: 'v1', startFrame: 0, durationFrames: 90 }];
  assert.equal(recordingAppendFrame(89, clips, 'v1'), 90);
  assert.equal(recordingAppendFrame(90, clips, 'v1'), 90);
  assert.equal(recordingAppendFrame(40, clips, 'v1'), 40);
  assert.equal(recordingAppendFrame(0, [], 'v1'), 0);
});
