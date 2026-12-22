const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { transformSync } = require('esbuild');

function load(file, requireShim) {
  const m = { exports: {} };
  const code = transformSync(fs.readFileSync(path.join(__dirname, '..', file), 'utf8'), { loader: 'ts', format: 'cjs' }).code;
  new Function('module', 'exports', 'require', code)(m, m.exports, requireShim || (() => ({})));
  return m.exports;
}

const {
  parseToolArgs,
  parseTimeToSeconds,
  coerceToolArgs,
  applyArgAliases,
  validate,
  validateToolArgs,
  describeToolParams,
} = load('src/ai/toolArgs.ts');

const splitSchema = {
  type: 'object',
  properties: {
    seconds: { type: 'number', description: 'Timeline time to split at.' },
    clip_id: { type: 'string' },
  },
  additionalProperties: false,
};

const rangeSchema = {
  type: 'object',
  properties: {
    start_seconds: { type: 'number', description: 'Where the cut begins.' },
    end_seconds: { type: 'number' },
    track_id: { type: 'string' },
    replace_timeline: { type: 'boolean' },
    clip_ids: { type: 'array', items: { type: 'string' } },
    mode: { type: 'string', enum: ['replace', 'add', 'clear'] },
    count: { type: 'integer', minimum: 1, maximum: 24 },
  },
  required: ['start_seconds', 'end_seconds'],
  additionalProperties: false,
};

test('coercion reads the strings small models send', () => {
  const out = coerceToolArgs(rangeSchema, {
    start_seconds: '12.5',
    end_seconds: '1:30',
    replace_timeline: 'true',
    clip_ids: 'c1, c2',
    mode: 'Add',
    count: '3',
    track_id: 7,
  });
  assert.deepEqual(out, {
    start_seconds: 12.5,
    end_seconds: 90,
    replace_timeline: true,
    clip_ids: ['c1', 'c2'],
    mode: 'add',
    count: 3,
    track_id: '7',
  });
});

test('coercion drops nulls and leaves unreadable values for validation', () => {
  const out = coerceToolArgs(rangeSchema, { start_seconds: 'soon', end_seconds: null, replace_timeline: 'maybe' });
  assert.deepEqual(out, { start_seconds: 'soon', replace_timeline: 'maybe' });
  assert.equal(validateToolArgs(rangeSchema, out).ok, false);
});

test('timecodes and unit suffixes become seconds', () => {
  assert.equal(parseTimeToSeconds('12.5'), 12.5);
  assert.equal(parseTimeToSeconds('1:30'), 90);
  assert.equal(parseTimeToSeconds('01:02:03'), 3723);
  assert.equal(parseTimeToSeconds('90s'), 90);
  assert.equal(parseTimeToSeconds('1m30s'), 90);
  assert.equal(parseTimeToSeconds('2 min'), 120);
  assert.equal(parseTimeToSeconds('-1'), -1);
  assert.equal(parseTimeToSeconds('later'), null);
  assert.equal(parseTimeToSeconds(''), null);
  assert.equal(parseTimeToSeconds(NaN), null);
});

test('a required argument that is missing fails with the expected shape', () => {
  const res = validateToolArgs(rangeSchema, { start_seconds: 1 });
  assert.equal(res.ok, false);
  assert.match(res.error, /end_seconds is required/);
  assert.equal(typeof res.expected, 'object');
  assert.match(res.expected.start_seconds, /^number \(required\): Where the cut begins\./);
  assert.match(res.expected.mode, /one of "replace" \| "add" \| "clear"/);
  assert.match(res.expected.clip_ids, /array of string/);
});

test('an unknown argument is an error, not a silent drop', () => {
  const res = validateToolArgs(splitSchema, { seconds: 12, clip: 'c1' });
  assert.equal(res.ok, false);
  assert.match(res.error, /arguments\.clip: unknown argument/);
  assert.deepEqual(Object.keys(res.expected), ['seconds', 'clip_id']);
});

test('a tool with no parameters still describes itself', () => {
  assert.deepEqual(describeToolParams({ type: 'object', properties: {} }), { '(none)': 'this tool takes no arguments' });
});

test('validate throws exactly as the external control path relied on', () => {
  assert.throws(() => validate(rangeSchema, { start_seconds: 0, end_seconds: 5, mode: 'wrong' }), /arguments\.mode: unsupported value\./);
  assert.throws(() => validate(rangeSchema, { start_seconds: 0, end_seconds: 5, count: 2.5 }), /arguments\.count: expected integer\./);
  assert.throws(() => validate(rangeSchema, { start_seconds: 0, end_seconds: 5, count: 99 }), /arguments\.count: invalid number\./);
  assert.throws(() => validate(rangeSchema, { start_seconds: 0, end_seconds: Infinity }), /arguments\.end_seconds: invalid number\./);
  assert.throws(() => validate(rangeSchema, { start_seconds: 0, end_seconds: 5, clip_ids: [1] }), /expected string/);
  assert.doesNotThrow(() => validate(rangeSchema, { start_seconds: 0, end_seconds: 5, count: 3, clip_ids: ['a'] }));
});

test('malformed JSON arguments are refused instead of run as {}', () => {
  const bad = parseToolArgs('{"seconds": 12,');
  assert.equal(bad.ok, false);
  assert.match(bad.error, /Malformed/);
  assert.equal(bad.raw, '{"seconds": 12,');
  const long = parseToolArgs('{' + 'x'.repeat(400));
  assert.equal(long.ok, false);
  assert.equal(long.raw.length, 203);
  const notObject = parseToolArgs('[1, 2]');
  assert.equal(notObject.ok, false);
  assert.match(notObject.error, /JSON object/);
});

test('empty, null and fenced argument payloads still parse', () => {
  assert.deepEqual(parseToolArgs(''), { ok: true, args: {} });
  assert.deepEqual(parseToolArgs(undefined), { ok: true, args: {} });
  assert.deepEqual(parseToolArgs('null'), { ok: true, args: {} });
  assert.deepEqual(parseToolArgs('```json\n{"seconds": 3}\n```'), { ok: true, args: { seconds: 3 } });
  assert.deepEqual(parseToolArgs({ seconds: 4 }), { ok: true, args: { seconds: 4 } });
});

test('aliases are only honoured for keys the tool actually has', () => {
  assert.deepEqual(applyArgAliases(splitSchema, { at: '1:30', id: 'c1' }), { seconds: '1:30', clip_id: 'c1' });
  assert.deepEqual(applyArgAliases(rangeSchema, { start: 1, end: 2 }), { start_seconds: 1, end_seconds: 2 });
  assert.deepEqual(applyArgAliases(rangeSchema, { in_seconds: 1, out_seconds: 2 }), { start_seconds: 1, end_seconds: 2 });
  // The canonical key wins when both are present; the alias is left for validation to reject.
  assert.deepEqual(applyArgAliases(rangeSchema, { start_seconds: 1, start: 9, end_seconds: 2 }), { start_seconds: 1, start: 9, end_seconds: 2 });
  // camelCase is folded onto the schema's snake_case.
  assert.deepEqual(applyArgAliases(rangeSchema, { startSeconds: 1, endSeconds: 2, clipIds: ['a'] }), { start_seconds: 1, end_seconds: 2, clip_ids: ['a'] });
  // A tool whose own parameter is `name` never has it hijacked into name_query.
  const styleSchema = { type: 'object', properties: { name: { type: 'string' }, name_query: { type: 'string' } } };
  assert.deepEqual(applyArgAliases(styleSchema, { name: 'Shorts' }), { name: 'Shorts' });
});

test('the full pipeline turns a sloppy split call into a valid one', () => {
  let args = coerceToolArgs(splitSchema, { at: '1:30', clip: 'c1' });
  args = applyArgAliases(splitSchema, args);
  args = coerceToolArgs(splitSchema, args);
  assert.deepEqual(args, { seconds: 90, clip_id: 'c1' });
  assert.deepEqual(validateToolArgs(splitSchema, args), { ok: true });
});

// timelineDiff reads the zustand store; a shim stands in for it here.
let fakeState = null;
const { snapshotTimeline, diffTimeline } = load('src/ai/timelineDiff.ts', () => ({
  useProjectStore: { getState: () => fakeState },
}));

const clip = (id, startFrame, durationFrames, extra = {}) => ({
  id,
  trackId: 'v1',
  startFrame,
  durationFrames,
  kind: 'video',
  name: id,
  trimBefore: 0,
  volume: 1,
  ...extra,
});

function state(clips, extra = {}) {
  return {
    activeSequenceId: 'seq-1',
    settings: { fps: 30, aspect: '16:9', resolution: '1080p' },
    clips,
    transitions: [],
    playhead: 0,
    totalDuration: () => clips.reduce((m, c) => Math.max(m, c.startFrame + c.durationFrames), 0),
    ...extra,
  };
}

test('snapshot + diff report removed clips and the new length in clock time', () => {
  fakeState = state([clip('a', 0, 30 * 60), clip('b', 30 * 60, 30 * 44), clip('c', 30 * 104, 30 * 30)]);
  const before = snapshotTimeline();
  assert.equal(before.durationFrames, 30 * 134);
  fakeState = state([clip('a', 0, 30 * 60), clip('c', 30 * 60, 30 * 30)]);
  const diff = diffTimeline(before, snapshotTimeline());
  assert.equal(diff.changed, true);
  assert.equal(diff.removed, 1);
  assert.equal(diff.moved, 1);
  assert.equal(diff.summary, 'removed 1 clip, moved 1 clip, 2:14 → 1:30');
  assert.equal(diff.durationBefore, 134);
  assert.equal(diff.durationAfter, 90);
});

test('an identical timeline is unchanged even if the playhead moved', () => {
  fakeState = state([clip('a', 0, 300)]);
  const before = snapshotTimeline();
  fakeState = state([clip('a', 0, 300)], { playhead: 150 });
  const diff = diffTimeline(before, snapshotTimeline());
  assert.equal(diff.changed, false);
  assert.equal(diff.summary, 'no change');
});

test('trims, volume changes, transitions and canvas all count as changes', () => {
  fakeState = state([clip('a', 0, 300), clip('b', 300, 300)]);
  const before = snapshotTimeline();
  fakeState = state([clip('a', 0, 200, { trimBefore: 100 }), clip('b', 300, 300, { volume: 0 })], {
    transitions: [{ id: 't1' }],
    settings: { fps: 30, aspect: '9:16', resolution: '1080p' },
  });
  const diff = diffTimeline(before, snapshotTimeline());
  assert.equal(diff.trimmed, 1);
  assert.equal(diff.adjusted, 1);
  assert.equal(diff.summary, 'trimmed 1 clip, changed 1 clip, transitions 0 → 1, canvas 16:9 1080p → 9:16 1080p');
});

test('added clips show up with the longer runtime', () => {
  fakeState = state([]);
  const before = snapshotTimeline();
  fakeState = state([clip('a', 0, 30 * 5), clip('b', 30 * 5, 30 * 5)]);
  const diff = diffTimeline(before, snapshotTimeline());
  assert.equal(diff.added, 2);
  assert.equal(diff.summary, 'added 2 clips, 0:00 → 0:10');
});
