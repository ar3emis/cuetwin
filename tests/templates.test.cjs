const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const templates = require('../electron/templates.cjs');

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'cuetwin-templates-'));
}

const sample = {
  name: 'Thanks card',
  fps: 30,
  durationFrames: 90,
  clips: [{ kind: 'text', name: 'Thanks', startFrame: 0, durationFrames: 90, trimBefore: 0, volume: 1, preset: 'endcard', text: 'Watching' }],
};

test('save, list and delete round-trip through the folder', () => {
  const dir = tempDir();
  const saved = templates.saveTemplate(dir, sample);
  assert.ok(saved.id);
  assert.equal(saved.builtin, false);
  assert.ok(Number.isFinite(saved.createdAt));
  const listed = templates.listTemplates(dir);
  assert.equal(listed.length, 1);
  assert.equal(listed[0].name, 'Thanks card');
  assert.equal(listed[0].clips[0].preset, 'endcard');
  assert.equal(templates.deleteTemplate(dir, saved.id), true);
  assert.deepEqual(templates.listTemplates(dir), []);
});

test('ids are filesystem-safe and built-in names are refused', () => {
  const dir = tempDir();
  const saved = templates.saveTemplate(dir, { ...sample, id: '../My Card!!' });
  assert.equal(saved.id, 'my-card');
  assert.throws(() => templates.saveTemplate(dir, { ...sample, id: 'builtin-thanks' }), /reserved/);
  assert.throws(() => templates.deleteTemplate(dir, 'builtin-thanks'), /Built-in/);
});

test('a broken file does not hide the others', () => {
  const dir = tempDir();
  templates.saveTemplate(dir, sample);
  fs.writeFileSync(path.join(dir, 'broken.json'), '{ not json');
  fs.writeFileSync(path.join(dir, 'video.json'), JSON.stringify({ ...sample, clips: [{ kind: 'video', name: 'x' }] }));
  assert.equal(templates.listTemplates(dir).length, 1);
});

test('templates need a name and text clips', () => {
  const dir = tempDir();
  assert.throws(() => templates.saveTemplate(dir, { name: 'x', clips: [], durationFrames: 10 }), /at least one/);
  assert.throws(() => templates.saveTemplate(dir, { clips: sample.clips, durationFrames: 10 }), /needs a name/);
});
