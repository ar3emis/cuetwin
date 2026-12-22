const fs = require('fs');

function isBusyRenameError(err) {
  const code = err && err.code;
  return code === 'EPERM' || code === 'EACCES' || code === 'EBUSY' || code === 'ENOTEMPTY';
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function renameWithRetry(from, to, { tries = 16, baseMs = 80, renameFn = fs.renameSync } = {}) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      renameFn(from, to);
      return;
    } catch (err) {
      last = err;
      if (!isBusyRenameError(err) || i === tries - 1) throw err;
      await sleep(baseMs + i * 40);
    }
  }
  throw last;
}

function busyRenameMessage(err, folderName) {
  const raw = err && err.message ? err.message : String(err);
  if (!isBusyRenameError(err)) return `Could not rename the project: ${raw}`;
  const label = folderName ? `"${folderName}"` : 'this folder';
  return `Could not rename ${label} because Windows still has files open in it. Pause playback, close the folder in Explorer, then try again.`;
}

module.exports = { isBusyRenameError, renameWithRetry, busyRenameMessage };
