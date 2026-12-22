const test = require('node:test');
const assert = require('node:assert/strict');
const {
  isUsableLufs,
  compensationGainDb,
  volumeTowardLufs,
  canUseLinearLoudnorm,
} = require('../electron/loudnessMath.cjs');

test('unusable loudness readings do not drive a gain', () => {
  assert.equal(isUsableLufs(-16), true);
  assert.equal(isUsableLufs(-70), false);
  assert.equal(isUsableLufs(-Infinity), false);
  assert.equal(isUsableLufs(Number.NaN), false);
  assert.equal(compensationGainDb(-Infinity, -16), 0);
  assert.equal(compensationGainDb(-16.2, -16), 0);
});

test('loudnorm leftovers may be cut, never boosted', () => {
  assert.equal(compensationGainDb(-22, -16), 0);
  assert.ok(compensationGainDb(-10, -16) < -5);
  assert.equal(compensationGainDb(-16, -16), 0);
});

test('linear loudnorm is skipped when the offset would slam peaks', () => {
  assert.equal(canUseLinearLoudnorm({ input_i: -16.2, target_offset: 1.1 }), true);
  assert.equal(canUseLinearLoudnorm({ input_i: -28, target_offset: 12 }), false);
  assert.equal(canUseLinearLoudnorm({ input_i: -70, target_offset: 2 }), false);
});

test('clip volume can boost a quiet take instead of leaving it at 1', () => {
  const quiet = volumeTowardLufs(-28, -16);
  const loud = volumeTowardLufs(-10, -16);
  assert.ok(quiet > 1);
  assert.ok(loud < 1);
  assert.equal(volumeTowardLufs(-16, -16), 1);
});
