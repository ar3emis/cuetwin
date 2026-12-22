const fs = require('fs');
const path = require('path');
const pendingWrites = new Map();

function isProjectFile(filePath) {
  return /\.(cuetwin|doppelcut|luminacut)\.json$/i.test(String(filePath || ''));
}

function clipCount(project) {
  if (!project || typeof project !== 'object') return 0;
  const top = Array.isArray(project.clips) ? project.clips.length : 0;
  const nested = Array.isArray(project.sequences)
    ? project.sequences.reduce((n, seq) => n + (Array.isArray(seq?.clips) ? seq.clips.length : 0), 0)
    : 0;
  return Math.max(top, nested);
}

function sequenceCount(project) {
  return Array.isArray(project?.sequences) ? project.sequences.length : 0;
}

/** Clips one timeline of a saved project holds; the open one's are at the top level. */
function sequenceClipCount(project, seq) {
  const own = Array.isArray(seq?.clips) ? seq.clips.length : 0;
  if (seq?.id && seq.id === project?.activeSequenceId && Array.isArray(project.clips)) return Math.max(own, project.clips.length);
  return own;
}

/**
 * Timelines with clips in `prev` that `next` leaves out, other than those the
 * writer says the user deleted. Counting clips alone was not enough: on
 * 2026-10-19 a save that dropped a 143-clip timeline was refused, a save in
 * between (with a new empty timeline) passed, and the same drop then went
 * through against that smaller file.
 */
function droppedSequences(prev, next, deleted) {
  if (!Array.isArray(prev?.sequences)) return [];
  const kept = new Set((Array.isArray(next?.sequences) ? next.sequences : []).map((seq) => seq?.id));
  return prev.sequences.filter((seq) => seq?.id && !kept.has(seq.id) && !deleted.has(seq.id) && sequenceClipCount(prev, seq) > 0);
}

/** `project` without the timelines the user deleted, for the size checks. */
function withoutDeleted(project, deleted) {
  if (!deleted.size || !Array.isArray(project?.sequences)) return project;
  return {
    ...project,
    clips: deleted.has(project.activeSequenceId) ? [] : project.clips,
    sequences: project.sequences.filter((seq) => !deleted.has(seq?.id)),
  };
}

/**
 * Never replace a real edit with an empty (or near-empty) timeline, and never
 * drop a timeline the file holds unless the user deleted it.
 * Returns an error payload when the write must be blocked; otherwise null.
 *
 * options.dropSequenceIds: timelines the user deleted, which this write may leave out.
 * options.replace: the user chose to overwrite whatever project this file holds (Save As).
 */
function refuseDestructiveProjectWrite(filePath, nextBuffer, options = {}) {
  if (!isProjectFile(filePath) || !fs.existsSync(filePath)) return null;
  let prevRaw;
  try {
    prevRaw = fs.readFileSync(filePath);
  } catch {
    return null;
  }
  if (!prevRaw || !prevRaw.length) return null;

  const refused = projectReplacementRefusal(prevRaw, nextBuffer, options);
  if (!refused) return null;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  try { fs.copyFileSync(filePath, `${filePath}.bak-refused-${stamp}`); }
  catch { /* Refusal still stands if the safety copy cannot be written. */ }
  return refused;
}

function projectReplacementRefusal(prevRaw, nextBuffer, { dropSequenceIds = [], replace = false } = {}) {
  let prev;
  let next;
  try {
    prev = JSON.parse(prevRaw.toString('utf8'));
    next = JSON.parse(Buffer.from(nextBuffer).toString('utf8'));
  } catch {
    return null;
  }

  const nextIds = new Set((Array.isArray(next?.sequences) ? next.sequences : []).map((seq) => seq?.id));
  const deleted = new Set((Array.isArray(dropSequenceIds) ? dropSequenceIds : []).filter((id) => !nextIds.has(id)));
  if (!replace) {
    const dropped = droppedSequences(prev, next, deleted);
    if (dropped.length) {
      const names = dropped.slice(0, 3).map((seq) => `"${seq.name || seq.id}" (${sequenceClipCount(prev, seq)} clips)`).join(', ');
      const more = dropped.length > 3 ? ` and ${dropped.length - 3} more` : '';
      const several = dropped.length > 1;
      return {
        ok: false,
        error:
          `Refused to overwrite the project: this save would have dropped ${several ? 'the timelines' : 'the timeline'} ${names}${more} ` +
          `without ${several ? 'them' : 'it'} being deleted. The file was left unchanged.`,
      };
    }
  }

  // Timelines the user deleted are not a shrinking timeline.
  const before = withoutDeleted(prev, deleted);
  const prevClips = clipCount(before);
  const nextClips = clipCount(next);
  const prevSeqs = sequenceCount(before);
  const nextSeqs = sequenceCount(next);
  const emptiedTimeline = prevClips >= 8 && nextClips <= 1 && nextClips < prevClips * 0.25;
  const droppedSections = prevSeqs >= 2 && nextSeqs <= 1 && nextClips < Math.max(1, prevClips) * 0.5;
  const shrunkBytes =
    !deleted.size &&
    prevRaw.length > 400000 &&
    nextBuffer.length < prevRaw.length * 0.2 &&
    nextClips < prevClips * 0.5;

  if (!emptiedTimeline && !droppedSections && !shrunkBytes) return null;

  return {
    ok: false,
    error:
      `Refused to overwrite a project that has a timeline (${prevClips} clips, ${prevSeqs} sequences) ` +
      `with an empty or near-empty one (${nextClips} clips, ${nextSeqs} sequences). The file was left unchanged.`,
  };
}

function clearReadOnly(filePath) {
  try {
    fs.chmodSync(filePath, 0o666);
  } catch {
    // chmod clears the Windows read-only flag; caller surfaces a write error.
  }
}

function writeBufferAtomic(filePath, buffer) {
  const tmp = `${filePath}.cuetwin-tmp`;
  fs.writeFileSync(tmp, buffer);
  try {
    fs.copyFileSync(tmp, filePath);
  } finally {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // Leftover temp is harmless; the next save replaces it.
    }
  }
}

function writeGuardedFile(filePath, buffer, options = {}) {
  const refused = refuseDestructiveProjectWrite(filePath, buffer, options);
  if (refused) return refused;
  if (isProjectFile(filePath) && fs.existsSync(filePath)) clearReadOnly(filePath);
  writeBufferAtomic(filePath, buffer);
  return { ok: true, path: filePath };
}

// Autosaves can arrive together. Serialize per file so an older save never
// finishes over a newer one, without blocking capture or other project tabs.
// dropSequenceIds / replace: see refuseDestructiveProjectWrite.
function writeGuardedFileAsync(filePath, buffer, { ensureParent = false, dropSequenceIds = [], replace = false } = {}) {
  const key = path.resolve(filePath).toLowerCase();
  const task = (pendingWrites.get(key) || Promise.resolve()).catch(() => {}).then(async () => {
    if (ensureParent) await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
    if (isProjectFile(filePath)) {
      let previous = null;
      try { previous = await fs.promises.readFile(filePath); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
      const refused = previous?.length ? projectReplacementRefusal(previous, buffer, { dropSequenceIds, replace }) : null;
      if (refused) {
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        try { await fs.promises.copyFile(filePath, `${filePath}.bak-refused-${stamp}`); } catch {}
        return refused;
      }
    }
    const tmp = `${filePath}.cuetwin-tmp`;
    try {
      await fs.promises.writeFile(tmp, buffer);
      try { await fs.promises.copyFile(tmp, filePath); }
      catch (error) {
        if (!isProjectFile(filePath) || !['EPERM', 'EACCES'].includes(error.code)) throw error;
        // Node's chmod clears Windows FILE_ATTRIBUTE_READONLY. Do this only
        // after a permission failure; spawning attrib on every save froze UI.
        await fs.promises.chmod(filePath, 0o666);
        await fs.promises.copyFile(tmp, filePath);
      }
      return { ok: true, path: filePath };
    } finally {
      try { await fs.promises.unlink(tmp); } catch { /* next save can replace it */ }
    }
  });
  pendingWrites.set(key, task);
  const cleanup = () => { if (pendingWrites.get(key) === task) pendingWrites.delete(key); };
  task.then(cleanup, cleanup);
  return task;
}

async function flushGuardedWrites() {
  while (pendingWrites.size) await Promise.allSettled([...pendingWrites.values()]);
}

module.exports = {
  isProjectFile,
  clipCount,
  sequenceCount,
  refuseDestructiveProjectWrite,
  writeGuardedFile,
  writeGuardedFileAsync,
  flushGuardedWrites,
};
