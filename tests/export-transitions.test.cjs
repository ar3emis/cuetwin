const test = require('node:test');
const assert = require('node:assert/strict');
const { buildSync } = require('esbuild');
const bundle = buildSync({ entryPoints: ['src/edit/exportTransitions.ts'], bundle: true, write: false, platform: 'node', format: 'cjs' });
const mod = { exports: {} };
new Function('module', 'exports', 'require', bundle.outputFiles[0].text)(mod, mod.exports, require);
const { hasVisibleExportTransitions: has, exportTransitionsForRender: prepare } = mod.exports;
const clip = (id, startFrame = 0, extra = {}) => ({ id, kind: 'video', startFrame, durationFrames: 30, trimBefore: 0, ...extra });
const pair = [clip('a'), clip('b', 30)];
const joins = [{ id: 'join', fromClipId: 'a', toClipId: 'b', durationFrames: 10 }];
const nested = { id: 'nested', clips: pair, transitions: joins };

test('active visible transition is retained for file export', () => {
  assert.equal(has(pair, joins, [], pair), true);
  assert.deepEqual(prepare(pair, joins, [], pair), joins);
});
test('unrelated parked sequence does not block the current timeline', () => assert.equal(has(pair, [], [nested], pair), false));
test('referenced compound transition is included', () => {
  const holder = clip('holder', 0, { kind: 'compound', sequenceId: 'nested', durationFrames: 60 });
  assert.equal(has([holder], [], [nested], [clip('holder:a'), clip('holder:b', 30)]), true);
  assert.deepEqual(prepare([holder], [], [nested], [clip('holder:a'), clip('holder:b', 30)]),
    [{ ...joins[0], id: 'holder:join', fromClipId: 'holder:a', toClipId: 'holder:b' }]);
});
test('transition outside a trimmed compound source window does not block export', () => {
  const holder = clip('holder', 0, { kind: 'compound', sequenceId: 'nested', trimBefore: 45, durationFrames: 10 });
  assert.equal(has([holder], [], [nested], [clip('holder:b')]), false);
});
test('transition tail still visible after a trim is not silently dropped', () => {
  const holder = clip('holder', 0, { kind: 'compound', sequenceId: 'nested', trimBefore: 32, durationFrames: 10 });
  assert.equal(has([holder], [], [nested], [clip('holder:b')]), true);
  assert.throws(() => prepare([holder], [], [nested], [clip('holder:b')]), /trim cuts through/);
});
test('hidden clips and missing transition endpoints do not block unrelated visible clips', () => {
  assert.equal(has(pair, joins, [], []), false);
  assert.equal(has([pair[0]], joins, [], [pair[0]]), false);
});

test('a visible join with one hidden endpoint fails instead of silently cutting', () => {
  assert.throws(() => prepare(pair, joins, [], [pair[0]]), /hidden clips/);
});
