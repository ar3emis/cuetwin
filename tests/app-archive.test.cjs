const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const asar = require('@electron/asar');
const { verifyAppArchive } = require('../scripts/verify-app-archive.cjs');

test('staged archives reject a damaged launch manifest before installation', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cuetwin-archive-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const tree = path.join(dir, 'tree');
  fs.mkdirSync(path.join(tree, 'electron'), { recursive: true });
  fs.writeFileSync(path.join(tree, 'electron/main.cjs'), 'module.exports = {};');
  fs.writeFileSync(path.join(tree, 'package.json'), 'l(state) : partial;');
  const bad = path.join(dir, 'bad.asar');
  await asar.createPackage(tree, bad);
  assert.throws(() => verifyAppArchive(bad), SyntaxError);
  fs.writeFileSync(path.join(tree, 'package.json'), JSON.stringify({ name: 'cuetwin', main: 'electron/main.cjs' }));
  const good = path.join(dir, 'good.asar');
  await asar.createPackage(tree, good);
  assert.equal(verifyAppArchive(good).main, 'electron/main.cjs');
  const info = asar.statFile(good, 'electron/main.cjs');
  const fd = fs.openSync(good, 'r+');
  fs.writeSync(fd, Buffer.from('x'), 0, 1, 8 + asar.getRawHeader(good).headerSize + Number(info.offset));
  fs.closeSync(fd);
  assert.throws(() => verifyAppArchive(good), /Damaged archive entry/);
});
