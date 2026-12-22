/**
 * Track child processes (ffmpeg, etc.) so a project folder can be renamed
 * after we kill anything still reading files inside it.
 */
const { spawn } = require('child_process');
const path = require('path');

const live = new Set();

/**
 * End a tracked child now.
 *
 * This used to run `taskkill /T /F` synchronously. taskkill finds the process
 * through WMI, which takes about 5 s a call on some PCs (measured 2026-10-10),
 * so cancelling one export - two ffmpegs - froze the whole app for 13 s while
 * the other exports' progress stood still. Everything tracked here is ffmpeg
 * or ffprobe, started directly with no shell and no children of its own, so
 * ending the process itself is the whole job: on Windows kill() is
 * TerminateProcess, immediate, and releases its file handles.
 */
function killTree(child) {
  if (!child || child.killed) return;
  let ended = false;
  try {
    ended = process.platform === 'win32' ? child.kill() : child.kill('SIGTERM');
  } catch {
    /* already gone */
  }
  if (ended || process.platform !== 'win32' || !child.pid || child.exitCode != null) return;
  // Could not signal it directly: fall back to taskkill, without waiting on it.
  try {
    spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', detached: true }).unref();
  } catch {
    /* nothing more to try */
  }
}

function track(child, args, tag) {
  const rec = { child, args: (args || []).map(String), tag: tag ? String(tag) : '' };
  live.add(rec);
  const done = () => live.delete(rec);
  child.once('close', done);
  child.once('exit', done);
  child.once('error', done);
  return child;
}

function spawnTracked(bin, args, opts) {
  // `tag` groups children by the job that started them; it is ours, not spawn's.
  const { tag, ...spawnOpts } = opts || {};
  const child = spawn(bin, args, { ...spawnOpts, windowsHide: true });
  return track(child, args, tag);
}

/** Kill everything one job started, wherever it happens to be writing. */
function killJobsTagged(tag) {
  const needle = String(tag || '');
  if (!needle) return 0;
  let n = 0;
  for (const rec of [...live]) {
    if (rec.tag !== needle) continue;
    killTree(rec.child);
    n += 1;
  }
  return n;
}

function pathHitsDir(value, dir) {
  if (!dir) return false;
  const needle = path.resolve(dir).toLowerCase().replace(/\//g, '\\');
  const raw = String(value || '').toLowerCase().replace(/\//g, '\\');
  return raw.includes(needle);
}

function killJobsUnder(dir) {
  const needle = dir ? path.resolve(dir) : '';
  let n = 0;
  for (const rec of [...live]) {
    const hit = !needle || rec.args.some((a) => pathHitsDir(a, needle));
    if (!hit) continue;
    killTree(rec.child);
    n += 1;
  }
  return n;
}

/** What is running right now, for diagnosing a kill that matched nothing. */
function liveJobArgs() {
  return [...live].map((rec) => rec.args.join(' '));
}

module.exports = { spawnTracked, track, killJobsUnder, killJobsTagged, killTree, liveJobArgs };
