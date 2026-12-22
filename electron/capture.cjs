/**
 * Screen and window capture, the OBS-shaped part of the app.
 *
 * Why the recording itself happens in the renderer: system audio. ffmpeg on
 * Windows grabs the screen well (gdigrab, and ddagrab on this machine) but it
 * cannot record what the speakers are playing without a virtual loopback device
 * installed - this machine has none, only microphones. Chromium can, through
 * `chromeMediaSource: 'desktop'`, which also gives one code path for "a whole
 * monitor" and "one window" instead of two grabbers with different quirks. So
 * the renderer captures and this module does the jobs a browser cannot:
 * enumerating the sources, holding the bytes on disk as they arrive, and
 * renaming the spill file when Stop is pressed.
 *
 * A window source is what OBS calls game capture: a game running windowed or
 * borderless appears in the window list. A game in exclusive fullscreen is
 * captured by picking its monitor instead.
 *
 * Chunks use a bounded, ordered disk-write queue rather than buffering a take.
 * Each chunk is appended to a `.part.webm`, next to a `.part.json` describing what
 * it belongs to. If the app is killed mid-recording, both survive, and
 * `pending()` finds them on the next launch so the footage up to the crash can
 * be renamed into a normal take instead of being lost. That is the whole reason
 * the writing lives here rather than accumulating Blob parts in the renderer.
 *
 * Stop is OBS-fast: the take is already encoded. Never remux, never decode the
 * whole file for duration - that is what made Saving feel like a second encode.
 */
const fs = require('fs');
const path = require('path');
const { desktopCapturer, screen } = require('electron');

const projects = require('./projects.cjs');
const { chunkToBuffer } = require('./captureChunk.cjs');
const cursorTrack = require('./cursorTrack.cjs');
const writer = require('./captureWriter.cjs').createRecordingWriter();

/** desktopCapturer screen source id -> display id, from the last listSources(). */
const sourceDisplays = new Map();

const PART_VIDEO = '.part.webm';
const PART_META = '.part.json';

/** Open recordings, keyed by id: { file, meta, fd, bytes }. */
const live = new Map();

/**
 * Screens and windows the user can record, with a still of each so the picker
 * shows what a source actually is rather than a list of window titles.
 */
async function listSources() {
  const sources = await desktopCapturer.getSources({
    types: ['screen', 'window'],
    thumbnailSize: { width: 320, height: 180 },
    fetchWindowIcons: true,
  });
  const displays = screen.getAllDisplays();
  return sources
    .filter((s) => s.name && s.name !== 'CueTwin')
    .map((s) => {
      const isScreen = s.id.startsWith('screen:');
      // display_id ties a screen source to its monitor, so the picker can say
      // "2560 x 1440" instead of leaving the user to guess which one is which.
      const display = isScreen
        ? displays.find((d) => String(d.id) === String(s.display_id)) || null
        : null;
      if (isScreen && s.display_id) sourceDisplays.set(s.id, s.display_id);
      return {
        id: s.id,
        name: s.name,
        kind: isScreen ? 'screen' : 'window',
        thumbnail: s.thumbnail && !s.thumbnail.isEmpty() ? s.thumbnail.toDataURL() : null,
        icon: s.appIcon && !s.appIcon.isEmpty() ? s.appIcon.toDataURL() : null,
        width: display ? Math.round(display.size.width * display.scaleFactor) : null,
        height: display ? Math.round(display.size.height * display.scaleFactor) : null,
        primary: display ? display.id === screen.getPrimaryDisplay().id : false,
      };
    })
    .sort((a, b) => (a.kind === b.kind ? 0 : a.kind === 'screen' ? -1 : 1));
}

async function writeMeta(entry) {
  try {
    await fs.promises.writeFile(entry.metaFile, JSON.stringify(entry.meta, null, 1), 'utf8');
  } catch {
    /* sidecar is best-effort */
  }
}

async function stampElapsed(entry) {
  if (!entry?.meta) return;
  const started = Number(entry.meta.startedAt) || 0;
  if (started > 0) {
    entry.meta.elapsedSeconds = Math.max(0.05, (Date.now() - started) / 1000);
  }
  await writeMeta(entry);
  entry.lastMetaWrite = Date.now();
}

/** Start a recording: open the part file and drop its sidecar beside it. */
function begin(payload) {
  const { projectPath, name, container, fps, quality, folderId } = payload || {};
  const dir = projects.ensureFolder(projectPath, 'recordings');
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const base = projects.safeName(name || 'recording').replace(/\s+/g, '-').toLowerCase();
  const id = `${base}-${stamp}`;
  const file = path.join(dir, `${id}${PART_VIDEO}`);
  const metaFile = path.join(dir, `${id}${PART_META}`);
  const meta = {
    id,
    projectPath: projectPath || '',
    name: name || 'recording',
    container: (container || 'webm').replace(/^\./, ''),
    fps: Number(fps) || 60,
    quality: quality || 'high',
    folderId: folderId || null,
    startedAt: Date.now(),
    elapsedSeconds: 0,
    finished: false,
  };
  try {
    fs.writeFileSync(metaFile, JSON.stringify(meta, null, 1), 'utf8');
    // Write each chunk directly to this fd, with ordered asynchronous flushes.
    const fd = fs.openSync(file, 'a');
    // Whole-monitor takes also record where the cursor was (Auto zoom from cursor).
    let cursor = null;
    try {
      const bounds = cursorTrack.boundsForSource(payload?.sourceId, sourceDisplays, screen.getAllDisplays(), screen.getPrimaryDisplay());
      if (bounds) cursor = cursorTrack.createCursorSampler({ getPoint: () => screen.getCursorScreenPoint(), bounds });
    } catch { cursor = null; }
    live.set(id, { file, metaFile, meta, fd, bytes: 0, lastMetaWrite: Date.now(), lastFsync: Date.now(), cursor });
    return { ok: true, id, file };
  } catch (err) {
    return { ok: false, error: `Could not start writing the recording: ${err.message}` };
  }
}

/**
 * Append one chunk. Written straight through rather than buffered - the point
 * of writing here at all is that a crash leaves the footage on disk.
 */
async function append(id, payload) {
  const entry = live.get(id);
  if (!entry) return { ok: false, error: 'That recording is not open.' };
  try {
    const buf = Buffer.isBuffer(payload) || typeof payload === 'string'
      ? (Buffer.isBuffer(payload) ? payload : Buffer.from(payload, 'base64'))
      : chunkToBuffer(payload);
    if (!buf || !buf.length) return { ok: false, error: 'Empty chunk.' };
    if (entry.fd == null) return { ok: false, error: 'That recording file is closed.' };
    await writer.append(entry, buf, async () => {
      if (!entry.lastMetaWrite || Date.now() - entry.lastMetaWrite > 2000) await stampElapsed(entry);
    });
    return { ok: true, bytes: entry.bytes };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

async function closeStream(entry) {
  try { await writer.close(entry); }
  finally { await stampElapsed(entry); }
  if (entry.stream && !entry.stream.destroyed) {
    await new Promise(resolve => entry.stream.end(resolve));
  }
}

async function flushPending() {
  await Promise.all([...live.values()].map(entry => writer.drain(entry)));
  return { ok: true };
}

/**
 * OBS-fast stop: the take is already encoded on disk (MediaRecorder wrote it
 * as it ran). Close the file, rename the spill, return. Never remux, never
 * decode the whole take for duration - that is what made Stop feel like a
 * second encode.
 */
function finalize(meta, partFile, metaFile, extras = {}) {
  if (!fs.existsSync(partFile) || fs.statSync(partFile).size < 1024) {
    try {
      fs.unlinkSync(partFile);
      fs.unlinkSync(metaFile);
    } catch { /* nothing worth keeping */ }
    return { ok: false, error: 'The recording was empty.' };
  }

  const dir = path.dirname(partFile);
  const ext = String(meta.container || 'webm').replace(/^\./, '') || 'webm';
  let final = path.join(dir, `${meta.id}.${ext}`);
  try {
    fs.renameSync(partFile, final);
  } catch {
    final = partFile;
  }

  try { fs.unlinkSync(metaFile); } catch { /* sidecar has done its job */ }

  const fromRecorder = Number(extras.durationSeconds) > 0 ? Number(extras.durationSeconds) : 0;
  const fromSidecar = Number(meta.elapsedSeconds) > 0 ? Number(meta.elapsedSeconds) : 0;
  const durationSeconds = fromRecorder || fromSidecar || undefined;
  const width = Number(extras.width) > 0 ? Math.round(Number(extras.width)) : undefined;
  const height = Number(extras.height) > 0 ? Math.round(Number(extras.height)) : undefined;

  return {
    ok: true,
    path: final,
    name: path.basename(final),
    durationSeconds,
    width,
    height,
    convertedToMp4: /\.mp4$/i.test(final),
    recovered: !!meta.recovered,
    startedAt: meta.startedAt,
    projectPath: meta.projectPath || '',
  };
}

/** Stop a recording and hand back the finished file. */
async function finish(id, onProgress, extras = {}) {
  const entry = live.get(id);
  if (!entry) return { ok: false, error: 'That recording is not open.' };
  live.delete(id);
  const track = entry.cursor ? entry.cursor.stop() : null;
  await closeStream(entry);
  onProgress?.('Ready');
  const result = finalize(entry.meta, entry.file, entry.metaFile, extras);
  if (result.ok && track) result.cursorTrack = cursorTrack.writeTrack(result.path, track);
  return result;
}

function setCursorPaused(id, paused) {
  const entry = live.get(id);
  if (entry && entry.cursor) entry.cursor.setPaused(paused);
}

function readCursorTrack(mediaPath) {
  return cursorTrack.readTrack(mediaPath);
}

/** Give up on a recording and remove its files. */
async function discard(id) {
  const entry = live.get(id);
  if (!entry) return { ok: false };
  live.delete(id);
  if (entry.cursor) entry.cursor.stop();
  await closeStream(entry);
  for (const f of [entry.file, entry.metaFile]) {
    try { fs.unlinkSync(f); } catch { /* already gone */ }
  }
  return { ok: true };
}

function recordingsDirs(projectPath) {
  const dirs = new Set();
  if (projectPath) dirs.add(projects.folders(projectPath).recordings);
  // Also sweep every project under the root, so a recording that crashed in a
  // project the user has not reopened yet is still found and offered.
  try {
    const root = projects.getRoot();
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const d = path.join(root, entry.name, 'recordings');
      if (fs.existsSync(d)) dirs.add(d);
    }
  } catch { /* the root may not exist yet */ }
  return [...dirs];
}

/**
 * Recordings that were cut off by a crash.
 *
 * A sidecar with `finished: false` and no open stream means the app went away
 * mid-recording. Anything still being written by this process is skipped, so
 * this is safe to call while recording.
 */
function pending(projectPath) {
  const openFiles = new Set([...live.values()].map((e) => e.metaFile));
  const out = [];
  for (const dir of recordingsDirs(projectPath)) {
    let names = [];
    try {
      names = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const n of names) {
      if (!n.endsWith(PART_META)) continue;
      const metaFile = path.join(dir, n);
      if (openFiles.has(metaFile)) continue;
      const partFile = path.join(dir, n.replace(PART_META, PART_VIDEO));
      if (!fs.existsSync(partFile)) {
        try { fs.unlinkSync(metaFile); } catch { /* orphan sidecar */ }
        continue;
      }
      try {
        const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
        if (meta.finished) continue;
        out.push({
          id: meta.id,
          name: meta.name,
          projectPath: meta.projectPath,
          startedAt: meta.startedAt,
          bytes: fs.statSync(partFile).size,
          folderId: meta.folderId || null,
          metaFile,
          partFile,
        });
      } catch { /* unreadable sidecar; leave it alone rather than delete data */ }
    }
  }
  return out.sort((a, b) => (a.startedAt || 0) - (b.startedAt || 0));
}

/** Finish a crashed recording: rename the spill file. Same instant path as Stop. */
async function recover(id, projectPath, onProgress) {
  const hit = pending(projectPath).find((p) => p.id === id);
  if (!hit) return { ok: false, error: 'That recording is no longer there.' };
  let meta;
  try {
    meta = JSON.parse(fs.readFileSync(hit.metaFile, 'utf8'));
  } catch (err) {
    return { ok: false, error: `Could not read the recording's details: ${err.message}` };
  }
  onProgress?.('Ready');
  return finalize({ ...meta, recovered: true }, hit.partFile, hit.metaFile, {
    durationSeconds: Number(meta.elapsedSeconds) > 0 ? Number(meta.elapsedSeconds) : undefined,
  });
}

/** Close every open stream so a quit does not lose the last seconds. */
async function flushAll() {
  const entries = [...live.values()];
  live.clear();
  for (const e of entries) { try { if (e.cursor) e.cursor.stop(); } catch { /* ignore */ } }
  await Promise.all(entries.map(closeStream));
  return entries.length;
}

/** How many recordings are open in this process (for quit / crash hooks). */
function liveCount() {
  return live.size;
}

module.exports = { listSources, begin, append, finish, discard, pending, recover, flushAll, flushPending, liveCount, setCursorPaused, readCursorTrack };
