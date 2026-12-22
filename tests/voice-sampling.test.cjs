const test = require('node:test');
const assert = require('node:assert/strict');
const { buildSync } = require('esbuild');
const vm = require('node:vm');
const path = require('node:path');

function load() {
  const bundled = buildSync({
    entryPoints: [path.join(__dirname, '../src/media/voiceSampling.ts')],
    bundle: true,
    write: false,
    platform: 'node',
    format: 'cjs',
  });
  const mod = { exports: {} };
  vm.runInNewContext(bundled.outputFiles[0].text, {
    module: mod,
    exports: mod.exports,
    require,
  });
  return mod.exports;
}

test('natural read style is the engine default sampling', () => {
  const s = load();
  const natural = s.VOICE_READ_STYLES.natural;
  assert.equal(natural.topK, 40);
  assert.equal(natural.topP, 0.9);
  const sample = s.samplingFromSteadiness(50);
  assert.equal(sample.topK, 40);
  assert.equal(sample.topP, 0.9);
  assert.equal(s.steadinessFromSampling(40, 0.9), 50);
  assert.equal(s.labelForSteadiness(50), 'Natural');
});

test('steady and lively presets sit at the slider ends', () => {
  const s = load();
  const lively = s.samplingFromSteadiness(0);
  const steady = s.samplingFromSteadiness(100);
  assert.equal(lively.topK, 80);
  assert.equal(lively.topP, 1);
  assert.equal(steady.topK, 12);
  assert.equal(steady.topP, 0.7);
  assert.equal(s.readStyleFromSteadiness(0), 'lively');
  assert.equal(s.readStyleFromSteadiness(100), 'steady');
  assert.equal(s.labelForSteadiness(0), 'Lively');
  assert.equal(s.labelForSteadiness(100), 'Steady');
});

test('steadiness round-trips through engine sampling values', () => {
  const s = load();
  for (const n of [0, 25, 50, 75, 100]) {
    const sample = s.samplingFromSteadiness(n);
    assert.equal(s.steadinessFromSampling(sample.topK, sample.topP), n);
  }
});

test('preset buttons only light up near a named style', () => {
  const s = load();
  assert.equal(s.matchingReadStyle(0), 'lively');
  assert.equal(s.matchingReadStyle(50), 'natural');
  assert.equal(s.matchingReadStyle(100), 'steady');
  assert.equal(s.matchingReadStyle(40), null);
});

test('avoid looping maps the default penalty to a light setting', () => {
  const s = load();
  assert.equal(s.penaltyFromAvoidLooping(25), 1.05);
  assert.equal(s.avoidLoopingFromPenalty(1.05), 25);
  assert.equal(s.labelForAvoidLooping(25), 'Light');
  assert.equal(s.penaltyFromAvoidLooping(0), 1);
  assert.equal(s.penaltyFromAvoidLooping(100), 1.5);
});
