const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const vm = require('node:vm');
const { pathToFileURL } = require('node:url');
const projects = require('../electron/projects.cjs');

test('rapid recording saves in the same second preserve both takes', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cuetwin-recording-collision-'));
  const source = fs.readFileSync(path.join(__dirname, '../electron/main.cjs'), 'utf8');
  const handler = source.match(/ipcMain\.handle\('media:saveRecording',[\s\S]*?\n\}\);/)[0];
  let save;
  class FixedDate extends Date { toISOString() { return '2026-09-22T10:11:12.123Z'; } }
  vm.runInNewContext(handler, { ipcMain: { handle(_name, callback) { save = callback; } }, fs, path, Buffer, Date: FixedDate,
    pathToFileURL, app: { getPath: () => dir }, projects, media: { probe: async () => ({ ok: true, durationSeconds: 1 }) } });
  try {
    const first = await save({}, { data: Buffer.from('first take'), extension: 'webm', skipProbe: true });
    const second = await save({}, { data: Buffer.from('second take'), extension: 'webm', skipProbe: true });
    assert(first.ok && second.ok);
    assert.notEqual(first.path, second.path);
    assert.equal(fs.readFileSync(first.path, 'utf8'), 'first take');
    assert.equal(fs.readFileSync(second.path, 'utf8'), 'second take');
  } finally {
    for (const entry of fs.readdirSync(path.join(dir, 'recordings'))) fs.unlinkSync(path.join(dir, 'recordings', entry));
    fs.rmdirSync(path.join(dir, 'recordings')); fs.rmdirSync(dir);
  }
});
