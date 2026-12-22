const test = require('node:test');
const assert = require('node:assert/strict');
const { buildSync } = require('esbuild');
const vm = require('node:vm');
const path = require('node:path');

function load() {
  const bundled = buildSync({
    entryPoints: [path.join(__dirname, '../src/media/audioMixSettings.ts')],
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

test('audio mix settings clamp loudness and keep even-start on by default', () => {
  const mix = load();
  const normalized = mix.normalizeAudioMixSettings({
    targetLufs: -40,
    truePeakDb: 2,
    evenDynamics: undefined,
    enhanceWithAi: undefined,
    loudnessPreset: 3,
  });
  assert.equal(normalized.targetLufs, -24);
  assert.equal(normalized.truePeakDb, -0.1);
  assert.equal(normalized.evenDynamics, true);
  assert.equal(normalized.enhanceWithAi, true);
  assert.equal(normalized.applyOnGenerate, true);
  assert.equal(normalized.applyOnRecord, true);
  assert.equal(normalized.matchProject, true, 'new takes match the project by default');
  assert.equal(mix.normalizeAudioMixSettings({ matchProject: false, loudnessPreset: 3 }).matchProject, false);
  assert.equal(mix.normalizeAudioMixSettings({ evenDynamics: false }).evenDynamics, false);
  assert.equal(mix.formatLufs(-16), '-16.0 LUFS');
  assert.equal(mix.AUDIO_MIX_DEFAULTS.targetLufs, -20);
  assert.equal(mix.AUDIO_MIX_DEFAULTS.truePeakDb, -3);
});

test('legacy loudness settings migrate once; current custom settings are preserved', () => {
  const mix = load();
  const migrated = mix.normalizeAudioMixSettings({
    targetLufs: -16,
    truePeakDb: -1.5,
  });
  assert.equal(migrated.targetLufs, -20);
  assert.equal(migrated.truePeakDb, -3);
  const kept = mix.normalizeAudioMixSettings({
    targetLufs: -16,
    truePeakDb: -1.5,
    loudnessPreset: 3,
  });
  assert.equal(kept.targetLufs, -16);
  assert.equal(kept.truePeakDb, -1.5);
  const custom = mix.normalizeAudioMixSettings({ targetLufs: -18, truePeakDb: -2, loudnessPreset: 3 });
  assert.equal(custom.targetLufs, -18);
  assert.equal(custom.truePeakDb, -2);
});

test('audio mix getter keeps a stable snapshot for React subscriptions', () => {
  const mix = load();
  const a = mix.getAudioMixSettings();
  const b = mix.getAudioMixSettings();
  assert.equal(a, b);
  const next = mix.setAudioMixSettings({ targetLufs: -18 });
  assert.equal(next.targetLufs, -18);
  assert.equal(mix.getAudioMixSettings(), next);
  assert.notEqual(next, a);
  const custom = mix.setAudioMixSettings({ targetLufs: -16, truePeakDb: -1.5 });
  assert.equal(custom.targetLufs, -16, 'editing current settings must not rerun storage migration');
  assert.equal(custom.truePeakDb, -1.5);
});
