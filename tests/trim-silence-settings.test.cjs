const test = require('node:test');
const assert = require('node:assert/strict');
const { buildSync } = require('esbuild');
const vm = require('node:vm');
const path = require('node:path');

function load() {
  const bundled = buildSync({
    entryPoints: [path.join(__dirname, '../src/media/trimSilenceSettings.ts')],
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

test('trim silence settings clamp and keep a zero pad', () => {
  const trim = load();
  const normalized = trim.normalizeTrimSilenceSettings({
    thresholdDb: -90,
    minSilenceSeconds: 0,
    padSeconds: 0,
    breatherSeconds: 9,
  });
  assert.equal(normalized.thresholdDb, -60);
  assert.equal(normalized.minSilenceSeconds, 0.1);
  assert.equal(normalized.padSeconds, 0);
  assert.equal(normalized.breatherSeconds, 2);
  assert.equal(trim.normalizeTrimSilenceSettings({}).thresholdDb, -40);
  assert.equal(trim.normalizeTrimSilenceSettings({}).minSilenceSeconds, 0.35);
  assert.equal(trim.normalizeTrimSilenceSettings({ minSilenceSeconds: 0.7 }).minSilenceSeconds, 0.35, 'legacy 0.7s min silence migrates so mid-clip flats cut');
  assert.equal(trim.normalizeTrimSilenceSettings({ thresholdDb: -35 }).thresholdDb, -40, 'legacy gate migrates to preserve quiet endings');
  assert.equal(trim.normalizeTrimSilenceSettings({}).speechAware, false, 'old settings use fast silence detection');
  assert.equal(trim.normalizeTrimSilenceSettings({ speechAware: true }).speechAware, true, 'breath detection is opt-in');
  assert.equal(trim.normalizeTrimSilenceSettings({ speechAware: 'false' }).speechAware, false);
});

test('trim silence getter keeps a stable snapshot for React subscriptions', () => {
  const trim = load();
  const a = trim.getTrimSilenceSettings();
  const b = trim.getTrimSilenceSettings();
  assert.equal(a, b);
  const next = trim.setTrimSilenceSettings({ thresholdDb: -40, speechAware: true });
  assert.equal(next.thresholdDb, -40);
  assert.equal(trim.getTrimSilenceSettings(), next);
  assert.notEqual(next, a);
  assert.equal(next.speechAware, true);
  assert.equal(trim.setTrimSilenceSettings({ padSeconds: 0.4 }).speechAware, true, 'other changes preserve the breath preference');
});
