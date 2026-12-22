'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRecordingWriter } = require('../electron/captureWriter.cjs');

test('Stop drains every queued chunk and closes once; bytes stay ordered on disk', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ct-capture-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'take.part.webm');
  const entry = { fd: fs.openSync(file, 'a'), bytes: 0, lastFsync: Date.now() };
  const writer = createRecordingWriter();
  const chunks = [Buffer.alloc(128 * 1024, 1), Buffer.alloc(128 * 1024, 2), Buffer.from('last chunk')];
  const appends = chunks.map(chunk => writer.append(entry, chunk));
  const closing = writer.close(entry);
  assert.equal(writer.close(entry), closing);
  await Promise.all([...appends, closing]);
  assert.equal(entry.fd, null);
  assert.equal(entry.pendingBytes, 0);
  assert.deepEqual(fs.readFileSync(file), Buffer.concat(chunks));
});

test('a slow disk flush leaves the event loop free, and Stop waits for it', async () => {
  let release;
  const calls = [];
  const writer = createRecordingWriter({ now: () => 5000, io: {
    write(fd, buffer, offset, length, position, callback) { calls.push('write'); setImmediate(() => callback(null, length)); },
    fsync(fd, callback) { calls.push('fsync'); if (!release) release = () => callback(null); else setImmediate(() => callback(null)); },
    close(fd, callback) { calls.push('close'); setImmediate(() => callback(null)); },
  } });
  const entry = { fd: 1, bytes: 0, lastFsync: 0 };
  const first = writer.append(entry, Buffer.from('a'));
  const second = writer.append(entry, Buffer.from('b'));
  let stopped = false;
  const closing = writer.close(entry).then(() => { stopped = true; });
  for (let i = 0; i < 10 && !release; i++) await new Promise(setImmediate);
  assert.equal(typeof release, 'function');
  assert.equal(stopped, false);
  assert.deepEqual(calls, ['write', 'fsync']);
  // This callback runs while the disk's fsync remains blocked.
  let ticked = false;
  await new Promise(resolve => setTimeout(() => { ticked = true; resolve(); }, 5));
  assert.equal(ticked, true);
  release();
  await Promise.all([first, second, closing]);
  assert.deepEqual(calls, ['write', 'fsync', 'write', 'fsync', 'close']);
  assert.equal(entry.bytes, 2);
});

test('short writes are completed before the next recording chunk', async () => {
  const bytes = [];
  const writer = createRecordingWriter({ now: () => 1000, io: {
    write(fd, buffer, offset, length, position, callback) { bytes.push(buffer[offset]); setImmediate(() => callback(null, 1)); },
    fsync(fd, callback) { setImmediate(() => callback(null)); },
    close(fd, callback) { setImmediate(() => callback(null)); },
  } });
  const entry = { fd: 1, bytes: 0, lastFsync: 1000 };
  await Promise.all([writer.append(entry, Buffer.from('abc')), writer.append(entry, Buffer.from('de'))]);
  await writer.close(entry);
  assert.equal(Buffer.from(bytes).toString(), 'abcde');
});

test('bounded backlog keeps accepted footage; a failed take cannot report success', async () => {
  const bytes = [];
  const writer = createRecordingWriter({ maxQueuedBytes: 4, now: () => 1000, io: {
    write(fd, buffer, offset, length, position, callback) { bytes.push(buffer.subarray(offset, offset + length)); setImmediate(() => callback(null, length)); },
    fsync(fd, callback) { setImmediate(() => callback(null)); },
    close(fd, callback) { setImmediate(() => callback(null)); },
  } });
  const entry = { fd: 1, bytes: 0, lastFsync: 1000 };
  const accepted = writer.append(entry, Buffer.from('keep'));
  await assert.rejects(writer.append(entry, Buffer.from('overflow')), /disk is too slow/);
  await accepted;
  await assert.rejects(writer.close(entry), /disk is too slow/);
  assert.equal(Buffer.concat(bytes).toString(), 'keep');
  assert.equal(entry.fd, null);
});

test('a write failure reaches flush and Stop; the fd is still closed', async () => {
  const writer = createRecordingWriter({ io: {
    write(fd, buffer, offset, length, position, callback) { setImmediate(() => callback(new Error('disk full'))); },
    fsync(fd, callback) { setImmediate(() => callback(null)); },
    close(fd, callback) { setImmediate(() => callback(null)); },
  } });
  const entry = { fd: 1, bytes: 0 };
  await assert.rejects(writer.append(entry, Buffer.from('take')), /disk full/);
  await assert.rejects(writer.drain(entry), /disk full/);
  await assert.rejects(writer.close(entry), /disk full/);
  assert.equal(entry.fd, null);
});
