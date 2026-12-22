/**
 * Which exports the user has stopped.
 *
 * Killing the ffmpeg that happens to be running is not enough on its own: a
 * render is a run of separate ffmpeg passes, so the next one would start
 * straight after the kill and the export would carry on for minutes after the
 * user closed its notice. Every stage checks here before it begins.
 */
const stopped = new Set();

function markCancelled(jobId) {
  const id = String(jobId || '');
  if (id) stopped.add(id);
}

function isCancelled(jobId) {
  const id = String(jobId || '');
  return !!id && stopped.has(id);
}

/** A new export may reuse an id; it starts with a clean slate. */
function clearCancelled(jobId) {
  stopped.delete(String(jobId || ''));
}

module.exports = { markCancelled, isCancelled, clearCancelled };
