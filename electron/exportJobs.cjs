/**
 * Durable timeline export queue.
 *
 * Encode lives in the main process (and a detached worker after quit). The
 * editor can close the notice, keep editing, or quit - ffmpeg keeps going and
 * Windows still gets a finished/failed toast.
 */
const { app, BrowserWindow, Notification, shell } = require('electron');
const { spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const render = require('./render.cjs');
const scratch = require('./renderScratch.cjs');
const { killJobsUnder, killJobsTagged } = require('./childJobs.cjs');
const { markCancelled, clearCancelled } = require('./exportCancel.cjs');
const {
  sanitizeJobId,
  fileName,
  isActive,
  recoverInterrupted,
  publicJob,
  sameProjectPath,
  currentSessionJobs: filterCurrentSessionJobs,
  pruneJobs,
  findActiveOutput,
} = require('./exportJobState.cjs');

const FILE = 'export-jobs.json';
const LOCK = 'export-jobs.lock';
/**
 * Exports run side by side, not one after another. The cap is the GPU
 * encoder: GeForce cards take 8 NVENC sessions and screen recording and other
 * apps need some of them. A job past the cap starts when a slot frees.
 */
const MAX_PARALLEL_EXPORTS = 6;

let jobs = [];
/** Job id -> its runJob promise, for every export encoding in this process. */
const running = new Map();
let idleWaiters = [];
let loaded = false;
let recovered = false;
let lockFd = null;
let watcher = null;
let shuttingDown = false;
let lastPersistAt = 0;
let backgroundNotified = false;
let swept = false;
const sessionStartedAt = Date.now();
let authorizeExport;
function configure(options = {}) {
  authorizeExport = options.authorizeExport;
}

function currentSessionJobs(projectPath = '') {
  return filterCurrentSessionJobs(jobs, sessionStartedAt, projectPath);
}

function userData() {
  try {
    return app.getPath('userData');
  } catch {
    return '';
  }
}

function jobsPath() {
  return path.join(userData(), FILE);
}

function lockPath() {
  return path.join(userData(), LOCK);
}

function renderRoot() {
  return path.join(userData(), 'cuetwin-render');
}

/** Where a job keeps its working files: recorded when it starts (any drive), else the old default. */
function workDirOf(job) {
  return job?.workDir || path.join(renderRoot(), sanitizeJobId(job?.id) || String(job?.id || ''));
}

/** Drop a finished job's working files once ffmpeg has let go of them. */
function removeWorkLater(job) {
  if (!job || job.keepIntermediates) return;
  const folder = workDirOf(job);
  setTimeout(() => {
    try {
      fs.rmSync(folder, { recursive: true, force: true });
      scratch.tidyDriveFolder(folder);
    } catch { /* the sweep gets it next start */ }
  }, 2000).unref?.();
}

/**
 * Remove work folders no running export owns. A failed export used to leave
 * its folder behind - several GB of 4K picture each - and on 2026-10-08
 * 18 GB of them on C: helped the next exports run out of disk. Folders of
 * jobs this queue knows are removed once the job is over; anything else only
 * after a day untouched, so a render started outside the queue is left alone.
 */
async function sweepStaleWork() {
  const roots = await scratch.workRoots(userData());
  const known = new Map(jobs.map((job) => [sanitizeJobId(job.id) || job.id, job]));
  const dayAgo = Date.now() - 24 * 60 * 60 * 1000;
  for (const root of roots) {
    let entries;
    try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const dir = path.join(root, entry.name);
      const job = known.get(entry.name);
      if (job && (isActive(job) || running.has(job.id) || job.keepIntermediates)) continue;
      if (!job) {
        try { if (fs.statSync(dir).mtimeMs > dayAgo) continue; } catch { continue; }
      }
      try {
        await fs.promises.rm(dir, { recursive: true, force: true });
        scratch.tidyDriveFolder(dir);
        logLine(`swept leftover work folder ${dir}`);
      } catch (err) {
        logLine(`could not sweep ${dir}: ${err.message}`);
      }
    }
    // An emptied drive-root folder goes too; one still in use stays (rmdir).
    scratch.tidyDriveFolder(path.join(root, 'swept'));
  }
}

function logLine(message) {
  try {
    fs.appendFileSync(path.join(userData(), 'export-jobs.log'), `${new Date().toISOString()} ${message}\n`);
  } catch {
    /* logging must never break encode */
  }
}

function iconPath() {
  const ico = path.join(__dirname, '..', 'assets', 'icon.ico');
  const png = path.join(__dirname, '..', 'assets', 'icon.png');
  if (fs.existsSync(ico)) return ico;
  if (fs.existsSync(png)) return png;
  return undefined;
}

function pidAlive(pid) {
  const n = Number(pid);
  if (!Number.isFinite(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch {
    return false;
  }
}

function holdsLock() {
  return lockFd != null;
}

function acquireLock() {
  if (holdsLock()) return true;
  const file = lockPath();
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    lockFd = fs.openSync(file, 'wx');
    fs.writeSync(lockFd, String(process.pid));
    return true;
  } catch {
    try {
      const other = Number(String(fs.readFileSync(file, 'utf8') || '').trim());
      if (!pidAlive(other)) {
        try { fs.unlinkSync(file); } catch { /* ignore */ }
        return acquireLock();
      }
    } catch {
      /* keep follower */
    }
    return false;
  }
}

function releaseLock() {
  if (!holdsLock()) return;
  try { fs.closeSync(lockFd); } catch { /* ignore */ }
  lockFd = null;
  try { fs.unlinkSync(lockPath()); } catch { /* ignore */ }
}

function mergeFromDisk() {
  try {
    const raw = JSON.parse(fs.readFileSync(jobsPath(), 'utf8'));
    const disk = Array.isArray(raw?.jobs) ? raw.jobs : [];
    const mine = new Map(jobs.map((job) => [job.id, job]));
    for (const incoming of disk) {
      if (!incoming?.id) continue;
      const existing = mine.get(incoming.id);
      if (!existing) {
        jobs.push(incoming);
        mine.set(incoming.id, incoming);
        continue;
      }
      if (incoming.dismissed) existing.dismissed = true;
      // Exports also run in a detached worker after CueTwin quits. When the
      // window cancels one, the flag arrives here through the jobs file - so
      // stop this process's encode too, rather than letting it finish a job
      // the user has already stopped.
      if (incoming.cancelled && !existing.cancelled) {
        existing.cancelled = true;
        const jobId = sanitizeJobId(existing.id) || existing.id;
        markCancelled(jobId);
        try { killJobsTagged(jobId); } catch { /* nothing of ours was running */ }
      }
    }
  } catch {
    /* first write or missing file */
  }
}

function persist() {
  mergeFromDisk();
  jobs = pruneJobs(jobs);
  const file = jobsPath();
  const tmp = `${file}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(tmp, `${JSON.stringify({ version: 1, jobs }, null, 2)}\n`);
    try {
      fs.renameSync(tmp, file);
    } catch {
      fs.copyFileSync(tmp, file);
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    }
    lastPersistAt = Date.now();
  } catch (err) {
    logLine(`persist failed: ${err.message}`);
  }
}

function readJobsFromDisk() {
  try {
    const raw = JSON.parse(fs.readFileSync(jobsPath(), 'utf8'));
    return Array.isArray(raw?.jobs) ? raw.jobs : [];
  } catch {
    return null;
  }
}

function load() {
  if (loaded) return;
  loaded = true;
  const disk = readJobsFromDisk();
  jobs = disk || [];
  if (!recovered) {
    jobs = recoverInterrupted(jobs);
    recovered = true;
  }
}

function reloadFromDisk() {
  loaded = false;
  const disk = readJobsFromDisk();
  loaded = true;
  if (disk) jobs = disk;
}

function broadcast(job) {
  const one = job ? publicJob(job) : null;
  const list = currentSessionJobs();
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue;
    if (one) win.webContents.send('export:job', one);
    win.webContents.send('export:jobs', list);
  }
}

function broadcastAll() {
  const list = currentSessionJobs();
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send('export:jobs', list);
  }
}

/**
 * Follow the jobs file. A follower mirrors it for its tray; the process
 * encoding picks up exports another process queued (the editor reopened
 * while the after-quit worker runs) without waiting for its own to finish.
 */
function watchJobsFile() {
  if (watcher) return;
  const file = jobsPath();
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (!fs.existsSync(file)) fs.writeFileSync(file, `${JSON.stringify({ version: 1, jobs: [] }, null, 2)}\n`);
    let debounce = null;
    watcher = fs.watch(file, () => {
      clearTimeout(debounce);
      debounce = setTimeout(() => {
        if (holdsLock()) {
          pump();
          return;
        }
        reloadFromDisk();
        broadcastAll();
      }, 200);
    });
  } catch (err) {
    logLine(`watch failed: ${err.message}`);
  }
}

function notify(job, kind) {
  if (!Notification.isSupported()) return;
  const name = job.fileName || fileName(job.outputPath) || 'your video';
  let title = 'CueTwin';
  let body = '';
  if (kind === 'background') {
    title = 'Exporting';
    body = 'CueTwin is still exporting in the background.';
  } else if (kind === 'done' || job.status === 'done') {
    title = 'Export successful';
    // e.g. "saved to L:\CueTwin\Exports\... because G: was full"
    const note = String(job.message || '').replace(/^Export successful\.?\s*/, '');
    body = note ? `${name} - ${note}` : name;
  } else if (kind === 'error' || job.status === 'error') {
    title = 'Export failed';
    body = job.message || job.error || 'The export did not finish.';
  } else {
    return;
  }
  try {
    const toast = new Notification({
      title,
      body,
      icon: iconPath(),
      silent: true,
    });
    toast.on('click', () => {
      if (job.outputPath && (kind === 'done' || job.status === 'done')) {
        try { shell.showItemInFolder(job.outputPath); } catch { /* ignore */ }
      }
    });
    toast.show();
  } catch (err) {
    logLine(`notify failed: ${err.message}`);
  }
}

function patch(job, fields, { persistNow = false } = {}) {
  Object.assign(job, fields);
  const force = persistNow || ['done', 'error', 'cancelled', 'queued', 'preparing'].includes(job.status);
  if (force || Date.now() - lastPersistAt > 2000) persist();
  broadcast(job);
}

async function runJob(job) {
  if (job.cancelled || shuttingDown) return;
  const payload = job.payload && typeof job.payload === 'object' ? job.payload : null;
  if (!payload || !payload.outputPath) {
    patch(job, {
      status: 'error',
      error: 'Export is missing its output path.',
      message: 'Export is missing its output path.',
      finishedAt: Date.now(),
    }, { persistNow: true });
    notify(job, 'error');
    return;
  }
  const jobId = sanitizeJobId(job.id) || job.id;
  payload.jobId = jobId;
  payload.outputPath = job.outputPath;
  patch(job, {
    status: 'preparing',
    progress: 0.5,
    message: 'Starting export...',
    startedAt: Date.now(),
    error: null,
  }, { persistNow: true });

  try {
    if (typeof authorizeExport !== 'function') throw new Error('Export access checks are unavailable. Restart CueTwin and retry.');
    await authorizeExport(payload);
    const result = await render.renderTimeline(payload, {
      baseDir: userData(),
      // Usually a drive other than userData's when C: is short (renderScratch.cjs).
      onWorkDir: (dir) => patch(job, { workDir: dir }, { persistNow: true }),
      onProgress: (message, percent) => {
        if (job.cancelled || shuttingDown) return;
        const incoming = typeof percent === 'number' && Number.isFinite(percent) ? percent : job.progress;
        patch(job, {
          status: 'rendering',
          progress: Math.max(Number(job.progress) || 0, incoming),
          message: message || job.message,
        });
      },
    });
    if (job.cancelled || shuttingDown) return;
    if (!result?.ok) {
      patch(job, {
        status: 'error',
        progress: 0,
        error: result?.error || 'Export failed.',
        message: result?.error || 'Export failed.',
        finishedAt: Date.now(),
        payload: undefined,
      }, { persistNow: true });
      notify(job, 'error');
      logLine(`job ${job.id} failed: ${result?.error || 'Export failed.'}`);
      removeWorkLater(job);
      return;
    }
    patch(job, {
      status: 'done',
      progress: 100,
      // Saved somewhere other than the chosen folder when that drive was full.
      message: result.note ? `Export successful. ${result.note}` : 'Export successful',
      outputPath: result.outputPath || job.outputPath,
      fileName: fileName(result.outputPath || job.outputPath),
      error: null,
      finishedAt: Date.now(),
      payload: undefined,
    }, { persistNow: true });
    notify(job, 'done');
  } catch (err) {
    if (job.cancelled || shuttingDown) return;
    const message = err instanceof Error ? err.message : String(err);
    patch(job, {
      status: 'error',
      progress: 0,
      error: message,
      message,
      finishedAt: Date.now(),
      payload: undefined,
    }, { persistNow: true });
    notify(job, 'error');
    logLine(`job ${job.id} failed: ${message}`);
    removeWorkLater(job);
  }
}

function settleIdle() {
  if (running.size) return;
  const waiters = idleWaiters;
  idleWaiters = [];
  for (const resolve of waiters) resolve();
}

/**
 * Start every queued export that has a free slot. Each one runs on its own
 * (own work folder, own process tag) and calls back in here when it ends, so
 * a waiting job starts the moment a slot frees.
 */
function pump() {
  if (shuttingDown) {
    settleIdle();
    return;
  }
  if (!acquireLock()) {
    watchJobsFile();
    settleIdle();
    return;
  }
  watchJobsFile();
  load();
  // Replacing the list while encodes run would orphan the job objects they
  // update, so only merge in what other processes added or cancelled.
  if (running.size) mergeFromDisk();
  else reloadFromDisk();
  if (!swept) {
    swept = true;
    sweepStaleWork().catch((err) => logLine(`sweep failed: ${err.message}`));
  }
  for (const job of jobs) {
    if (running.size >= MAX_PARALLEL_EXPORTS) break;
    if (!isActive(job) || running.has(job.id)) continue;
    if (!job.payload) {
      patch(job, {
        status: 'error',
        progress: 0,
        error: 'This export could not resume because its encode data is gone.',
        message: 'This export could not resume because its encode data is gone.',
        finishedAt: Date.now(),
      }, { persistNow: true });
      continue;
    }
    const task = runJob(job)
      .catch((err) => logLine(`job ${job.id} crashed: ${err && err.message ? err.message : err}`))
      .finally(() => {
        running.delete(job.id);
        pump();
      });
    running.set(job.id, task);
  }
  const waiting = `Waiting for a free slot (${MAX_PARALLEL_EXPORTS} exports are running)...`;
  for (const job of jobs) {
    if (isActive(job) && !running.has(job.id) && job.status === 'queued' && job.message !== waiting) {
      patch(job, { message: waiting });
    }
  }
  if (!running.size) {
    if (!shuttingDown) releaseLock();
    settleIdle();
  }
}

/** Resolves once nothing is encoding and nothing startable is queued. */
function whenIdle() {
  return new Promise((resolve) => {
    idleWaiters.push(resolve);
    settleIdle();
  });
}

function enqueue(input) {
  load();
  if (!holdsLock()) reloadFromDisk();
  const outputPath = String(input?.outputPath || input?.payload?.outputPath || '').trim();
  if (!outputPath) return { ok: false, error: 'Choose where to save the export.' };
  const clips = Array.isArray(input?.clips) ? input.clips : (input?.payload?.clips || []);
  if (!clips.length) return { ok: false, error: 'Timeline has no video or audio clips.' };
  const clash = findActiveOutput(jobs, outputPath);
  if (clash) {
    return { ok: false, error: 'That file is already being exported. Choose another path or wait.' };
  }
  const id = sanitizeJobId(input?.id) || `export-${crypto.randomUUID()}`;
  const payload = {
    jobId: id,
    outputPath,
    clips,
    transitions: Array.isArray(input.transitions) ? input.transitions : undefined,
    width: input.width,
    height: input.height,
    fps: input.fps,
    // Timeline rate the clip frames were counted at; lets the renderer map
    // them onto a different export rate without drifting cuts.
    timelineFps: input.timelineFps,
    quality: input.quality,
    format: input.format,
    encoder: input.encoder,
    videoCodec: input.videoCodec,
    videoBitrateMbps: input.videoBitrateMbps,
    audioCodec: input.audioCodec,
    audioBitrateK: input.audioBitrateK,
    sampleRate: input.sampleRate,
    keepIntermediates: input.keepIntermediates,
    overlays: Array.isArray(input.overlays) ? input.overlays : undefined,
    imageOverlays: Array.isArray(input.imageOverlays) ? input.imageOverlays : undefined,
    canvasWidth: input.canvasWidth,
  };
  const job = {
    id,
    status: 'queued',
    progress: 0,
    message: running.size >= MAX_PARALLEL_EXPORTS
      ? `Waiting for a free slot (${MAX_PARALLEL_EXPORTS} exports are running)...`
      : 'Starting export...',
    outputPath,
    fileName: input.fileName || fileName(outputPath),
    createdAt: Date.now(),
    startedAt: null,
    finishedAt: null,
    dismissed: false,
    cancelled: false,
    error: null,
    projectPath: input.projectPath || '',
    // Kept on the job: the payload is dropped when it ends, the sweep still asks.
    keepIntermediates: !!input.keepIntermediates || undefined,
    payload,
  };
  clearCancelled(id);
  jobs.push(job);
  persist();
  broadcast(job);
  pump();
  return { ok: true, job: publicJob(job) };
}

function dismiss(id) {
  load();
  if (!holdsLock()) reloadFromDisk();
  const want = String(id || '');
  const job = jobs.find((item) => item.id === want);
  if (!job) return { ok: false, error: 'That export notice is gone.' };
  job.dismissed = true;
  persist();
  broadcast(job);
  broadcastAll();
  return { ok: true, job: publicJob(job) };
}

/**
 * Stop an export and clear its notice.
 *
 * Closing the notice on a running export used to hide it and leave ffmpeg
 * encoding, so the next export sat behind one the user believed they had
 * stopped. The cross now means stop: the encode is killed, the queue moves on,
 * and the leftovers are swept.
 */
function cancel(id) {
  load();
  if (!holdsLock()) reloadFromDisk();
  const want = String(id || '');
  const job = jobs.find((item) => item.id === want);
  if (!job) return { ok: false, error: 'That export is gone.' };
  if (!isActive(job)) return dismiss(job.id);

  job.cancelled = true;
  const jobId = sanitizeJobId(job.id) || job.id;
  const folder = workDirOf(job);
  // Tell the render to stop before its next pass, then kill what is running
  // now: by job first (a probe writing to NUL has no path to match), then by
  // the work folder for anything an older build started.
  markCancelled(jobId);
  let killed = 0;
  try { killed = killJobsTagged(jobId); } catch { /* nothing of ours was running */ }
  try { killed += killJobsUnder(folder); } catch { /* already gone */ }
  patch(job, {
    status: 'cancelled',
    progress: 0,
    message: 'Export cancelled.',
    error: null,
    finishedAt: Date.now(),
    payload: undefined,
    dismissed: true,
  }, { persistNow: true });
  broadcastAll();
  logLine(`job ${job.id} cancelled by the user (killed ${killed} process${killed === 1 ? '' : 'es'})`);
  // ffmpeg keeps its handles for a moment after the kill, so sweep late.
  setTimeout(() => {
    try {
      fs.rmSync(folder, { recursive: true, force: true });
      scratch.tidyDriveFolder(folder);
    } catch { /* it will age out */ }
  }, 2000).unref?.();
  // A job waiting for a slot can take this one's.
  pump();
  return { ok: true, job: publicJob(job), killed };
}

function dismissFinishedForProject(projectPath) {
  load();
  if (!holdsLock()) reloadFromDisk();
  let changed = false;
  for (const job of jobs) {
    if (!isActive(job) && !job.dismissed && sameProjectPath(job.projectPath, projectPath)) {
      job.dismissed = true;
      changed = true;
    }
  }
  if (changed) {
    persist();
    broadcastAll();
  }
  return { ok: true };
}

function listJobs(projectPath = '') {
  load();
  if (!holdsLock()) reloadFromDisk();
  return currentSessionJobs(projectPath);
}

function hasUnfinished() {
  load();
  return jobs.some(isActive);
}

function handoff() {
  shuttingDown = true;
  load();
  for (const id of running.keys()) {
    try { killJobsTagged(sanitizeJobId(id) || id); } catch { /* ignore */ }
  }
  for (const job of jobs) {
    if (job.workDir && isActive(job)) {
      try { killJobsUnder(job.workDir); } catch { /* ignore */ }
    }
  }
  try { killJobsUnder(renderRoot()); } catch { /* ignore */ }
  for (const job of jobs) {
    if (job.status === 'preparing' || job.status === 'rendering') {
      job.status = 'queued';
      job.progress = 0;
      job.message = 'Resuming after CueTwin closed...';
    }
  }
  persist();
  broadcastAll();
  releaseLock();
}

function spawnWorker() {
  load();
  if (!hasUnfinished()) return false;
  persist();
  const exe = process.execPath;
  const args = app.isPackaged ? ['--cuetwin-export-worker'] : ['.', '--cuetwin-export-worker'];
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(exe, args, {
    cwd: app.isPackaged ? path.dirname(exe) : path.join(__dirname, '..'),
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env,
  });
  child.unref();
  logLine(`spawned worker pid=${child.pid}`);
  return true;
}

async function runUntilIdle({ background = false } = {}) {
  load();
  if (background && hasUnfinished() && !backgroundNotified) {
    backgroundNotified = true;
    const first = jobs.find(isActive);
    if (first) notify(first, 'background');
  }
  pump();
  await whenIdle();
}

module.exports = {
  configure,
  enqueue,
  dismiss,
  cancel,
  dismissFinishedForProject,
  listJobs,
  hasUnfinished,
  handoff,
  spawnWorker,
  runUntilIdle,
  publicJob,
};
