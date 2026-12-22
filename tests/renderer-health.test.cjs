'use strict';
// Regression for the 2026-09-25 hang: a briefly stalled editor was force-
// reloaded 8 s after 'unresponsive', the reload never finished booting on the
// starved PC, and the staged update could not be announced or installed
// because both depended on that renderer.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  createRendererHealth, stuckDialogButtons, stuckDialogMessage, appendHealthLog, healthLogPath,
  UNRESPONSIVE_PROMPT_MS, BOOT_STUCK_MS,
} = require('../electron/rendererHealth.cjs');

function clock() {
  let t = 1_000_000;
  return { now: () => t, advance: ms => { t += ms; } };
}

test('a short stall is only a stall: no prompt before the threshold, none after it clears', () => {
  const c = clock();
  const h = createRendererHealth({ now: c.now });
  h.startLoading(); h.ready();
  h.unresponsive();
  c.advance(8000); // the old code force-reloaded here
  assert.equal(h.evaluate().shouldPrompt, false);
  assert.equal(h.isStuck(), false);
  c.advance(5000);
  h.responsive();
  c.advance(60000);
  assert.deepEqual(h.evaluate(), { stuck: false, reason: '', forMs: 0, shouldPrompt: false });
});

test('a sustained stall prompts exactly once per episode; Keep waiting re-arms after a full interval', () => {
  const c = clock();
  const h = createRendererHealth({ now: c.now });
  h.startLoading(); h.ready();
  h.unresponsive();
  c.advance(UNRESPONSIVE_PROMPT_MS);
  const first = h.evaluate();
  assert.equal(first.stuck, true);
  assert.equal(first.reason, 'unresponsive');
  assert.equal(first.shouldPrompt, true);
  assert.equal(h.isStuck(), true);
  c.advance(5000);
  assert.equal(h.evaluate().shouldPrompt, false, 'no dialog spam while the same stall continues');
  h.snooze();
  c.advance(UNRESPONSIVE_PROMPT_MS - 1000);
  assert.equal(h.evaluate().shouldPrompt, false);
  c.advance(1000);
  assert.equal(h.evaluate().shouldPrompt, true);
  // Recovery then a new stall is a new episode.
  h.responsive();
  h.unresponsive();
  c.advance(UNRESPONSIVE_PROMPT_MS);
  assert.equal(h.evaluate().shouldPrompt, true);
});

test('a page load that never reaches editor-ready is detected (the state the app was left in)', () => {
  const c = clock();
  const h = createRendererHealth({ now: c.now });
  h.startLoading();
  c.advance(BOOT_STUCK_MS - 1);
  assert.equal(h.evaluate().stuck, false);
  c.advance(1);
  const s = h.evaluate();
  assert.equal(s.reason, 'boot');
  assert.equal(s.shouldPrompt, true);
  h.ready();
  assert.equal(h.isStuck(), false);
  assert.equal(h.isReady(), true);
});

test('a renderer crash counts as not ready until the editor reports ready again', () => {
  const c = clock();
  const h = createRendererHealth({ now: c.now });
  h.startLoading(); h.ready();
  h.gone();
  c.advance(BOOT_STUCK_MS);
  assert.equal(h.evaluate().reason, 'boot');
});

test('the native dialog offers Install update & restart only when an update is staged', () => {
  assert.deepEqual(stuckDialogButtons({ updateReady: false }), ['Keep waiting', 'Reload editor']);
  assert.deepEqual(stuckDialogButtons({ updateReady: true }), ['Keep waiting', 'Reload editor', 'Install update & restart']);
  const m = stuckDialogMessage({ reason: 'boot', forMs: 91000, updateTitle: 'Magnet fix' });
  assert.match(m.message, /not finished loading after 91 s/);
  assert.match(m.detail, /update is ready: Magnet fix/);
  assert.match(stuckDialogMessage({ reason: 'unresponsive', forMs: 20000 }).message, /not responded for 20 s/);
});

test('health events are appended to logs/app-health.log and rotated', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ct-health-'));
  assert.equal(appendHealthLog(dir, 'renderer unresponsive\nsecond line'), true);
  const file = healthLogPath(dir);
  assert.match(fs.readFileSync(file, 'utf8'), /^\S+Z renderer unresponsive second line\n$/);
  fs.writeFileSync(file, 'x'.repeat(2048));
  appendHealthLog(dir, 'after rotate', { maxBytes: 1024 });
  assert.ok(fs.existsSync(`${file}.1`));
  assert.match(fs.readFileSync(file, 'utf8'), /after rotate/);
});

test('main.cjs: no automatic reload on unresponsive; stuck editor cannot block Install & restart', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'electron', 'main.cjs'), 'utf8');
  const start = src.indexOf("wc.on('unresponsive'");
  assert.ok(start > 0, 'unresponsive handler present');
  const handler = src.slice(start, src.indexOf("wc.on('responsive'", start));
  assert.doesNotMatch(handler, /reload/i, 'the unresponsive handler must not reload the editor');
  assert.doesNotMatch(src, /soft-reloading after unresponsive hang/);
  // Both close-request timeouts: an explicit restart waits for the editor only while it is healthy.
  assert.equal(src.match(/updates\.restartRequested\(\) && !rendererHealth\.isStuck\(\)\) return;/g)?.length, 2);
  assert.doesNotMatch(src, /appQuitting \|\| updates\.restartRequested\(\)\) return;/);
  // Readiness comes from the editor itself, and events go to the health log.
  assert.match(src, /ipcMain\.on\('automation:ready'[\s\S]{0,200}rendererHealth\.ready\(\)/);
  assert.match(src, /logHealth\('renderer responsive again'\)/);
  // Reload from the dialog ends a hung renderer first instead of waiting on it.
  assert.match(src, /forcefullyCrashRenderer\(\)[\s\S]{0,120}reloadIgnoringCache\(\)/);
});
