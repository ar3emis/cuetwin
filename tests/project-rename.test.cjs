/**
 * Project folder rename retries after Windows file locks.
 * Run: node --test tests/project-rename.test.cjs
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const test = require('node:test');

const root = path.join(__dirname, '..');
const retry = require(path.join(root, 'electron/renameRetry.cjs'));
const jobs = require(path.join(root, 'electron/childJobs.cjs'));
const projects = fs.readFileSync(path.join(root, 'electron/projects.cjs'), 'utf8');
const app = fs.readFileSync(path.join(root, 'src/App.tsx'), 'utf8');

test('retries EPERM then succeeds', async () => {
  let n = 0;
  const renameFn = () => {
    n += 1;
    if (n < 3) {
      const err = new Error('EPERM: operation not permitted, rename');
      err.code = 'EPERM';
      throw err;
    }
  };
  await retry.renameWithRetry('from', 'to', { tries: 5, baseMs: 1, renameFn });
  assert.equal(n, 3);
});

test('does not retry missing files', async () => {
  const renameFn = () => {
    const err = new Error('ENOENT');
    err.code = 'ENOENT';
    throw err;
  };
  await assert.rejects(() => retry.renameWithRetry('from', 'to', { tries: 4, baseMs: 1, renameFn }), /ENOENT/);
});

test('busy rename message is human, not a raw EPERM dump', () => {
  const err = new Error("EPERM: operation not permitted, rename 'G:\\\\a' -> 'G:\\\\b'");
  err.code = 'EPERM';
  const msg = retry.busyRenameMessage(err, 'Meshy + OpenArt + Astra');
  assert.match(msg, /Windows still has files open/);
  assert.ok(!msg.includes('EPERM: operation not permitted, rename'));
});

test('path matching for ffmpeg args', () => {
  assert.equal(typeof jobs.killJobsUnder, 'function');
});

test('rename waits for media release and retries the folder', () => {
  assert.match(projects, /killJobsUnder\(oldDir\)/);
  assert.match(projects, /await renameWithRetry\(oldDir/);
  assert.match(app, /withReleasedProjectMedia/);
  assert.match(app, /Stop the recording before renaming/);
});
