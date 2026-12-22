'use strict';
const fs = require('node:fs');

// Keep each take ordered, but let disk writes and flushes run off the UI thread.
function createRecordingWriter({ io = fs, now = Date.now, maxQueuedBytes = 64 * 1024 * 1024 } = {}) {
  const call = (method, ...args) => new Promise((resolve, reject) => {
    io[method](...args, (error, result) => error ? reject(error) : resolve(result));
  });

  function append(entry, buffer, checkpoint) {
    if (entry.fd == null || entry.closing) return Promise.reject(new Error('That recording file is closed.'));
    if (entry.writeError || entry.queueError) return Promise.reject(entry.writeError || entry.queueError);
    if ((entry.pendingBytes || 0) + buffer.length > maxQueuedBytes) {
      entry.queueError = new Error('Recording disk is too slow. Stop the take to preserve the footage already written.');
      return Promise.reject(entry.queueError);
    }
    entry.pendingBytes = (entry.pendingBytes || 0) + buffer.length;
    const task = (entry.pendingWrites || Promise.resolve()).then(async () => {
      if (entry.writeError) throw entry.writeError;
      let offset = 0;
      while (offset < buffer.length) {
        const written = await call('write', entry.fd, buffer, offset, buffer.length - offset, null);
        if (!written) throw new Error('Recording disk write made no progress.');
        offset += written;
      }
      entry.bytes += buffer.length;
      if (now() - (entry.lastFsync || 0) >= 2000) {
        try { await call('fsync', entry.fd); } catch { /* best-effort durability */ }
        entry.lastFsync = now();
      }
      if (checkpoint) await checkpoint();
    }).finally(() => { entry.pendingBytes -= buffer.length; });
    entry.pendingWrites = task.catch(error => { entry.writeError ||= error; });
    return task;
  }

  async function drain(entry) {
    await entry.pendingWrites;
    if (entry.writeError || entry.queueError) throw entry.writeError || entry.queueError;
  }

  function close(entry) {
    if (entry.closeTask) return entry.closeTask;
    entry.closing = true;
    entry.closeTask = (async () => {
      await entry.pendingWrites;
      const fd = entry.fd;
      if (fd != null) {
        try { await call('fsync', fd); } catch { /* best-effort durability */ }
        try { await call('close', fd); } finally { entry.fd = null; }
      }
      if (entry.writeError || entry.queueError) throw entry.writeError || entry.queueError;
    })();
    return entry.closeTask;
  }

  return { append, drain, close };
}

module.exports = { createRecordingWriter };
