/**
 * Daily, automatic clean-up of everything CueTwin makes that is not user data.
 *
 * What it removes (all of it rebuilds on demand, none of it is a project,
 * recording, export or voice):
 *   - preview-cache files nobody has used for `maxAgeDays` (proxies, resampled
 *     audio, scrub JPEGs, thumbs, waveforms)
 *   - the oldest-used preview-cache files beyond `budgetGB` (least recently
 *     used first), tighter when the drive is nearly full
 *   - partial / zero-byte / `.tmp` / `.span-*` leftovers from interrupted work
 *   - stale export work folders (`cuetwin-render`) and Remotion's temp bundles
 *     and asset folders, once nothing has touched them for a day
 *
 * What protects a file: use. `touch()` is called whenever a cached proxy is
 * served, and anything modified in the last `GRACE_MS` is never deleted, so an
 * in-flight encode or the clip you are playing right now survives.
 *
 * Runs off the main thread's critical path: async fs calls, yielding between
 * directories.
 */
const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');

const DAY = 24 * 60 * 60 * 1000;
const GB = 1024 ** 3;
const GRACE_MS = 15 * 60 * 1000;
const PARTIAL_MS = 60 * 60 * 1000;
const TEMP_STALE_MS = DAY;

const DEFAULTS = Object.freeze({
  autoClean: true,
  maxAgeDays: 7,
  budgetGB: 25,
});

const TEMP_PATTERNS = [
  /^remotion-v[\d.]+-assets/i,
  /^remotion-webpack-bundle/i,
  /^cuetwin-(?!update-ui)/i,
];

const tick = () => new Promise((resolve) => setImmediate(resolve));

/** Best-effort "this file is in use": bump its timestamps so LRU keeps it. */
function touch(file) {
  try {
    const now = new Date();
    fs.utimesSync(file, now, now);
  } catch {
    /* read-only or gone; nothing to protect */
  }
}

function normalise(prefs = {}) {
  const num = (v, d, min) => (Number.isFinite(Number(v)) && Number(v) >= min ? Number(v) : d);
  return {
    autoClean: prefs.autoClean !== false,
    maxAgeDays: num(prefs.maxAgeDays, DEFAULTS.maxAgeDays, 1),
    budgetGB: num(prefs.budgetGB, DEFAULTS.budgetGB, 2),
  };
}

function freeBytes(dir) {
  try {
    const s = fs.statfsSync(dir);
    return { free: Number(s.bavail) * Number(s.bsize), total: Number(s.blocks) * Number(s.bsize) };
  } catch {
    return null;
  }
}

function isPartial(name) {
  return /\.(tmp|part|partial|download)$/i.test(name) || /\.invalid-\d+$/.test(name) || name.startsWith('.span-');
}

/** Every file under `dir`, with the last time anything used it. */
async function listFiles(dir, out = []) {
  let entries;
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await listFiles(full, out);
      await tick();
      continue;
    }
    try {
      const st = await fsp.stat(full);
      out.push({ file: full, size: st.size, used: st.mtimeMs, mtime: st.mtimeMs, name: entry.name });
    } catch {
      /* vanished */
    }
  }
  return out;
}

async function removeEmptyDirs(dir, keepRoot = true) {
  let entries;
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.isDirectory()) await removeEmptyDirs(path.join(dir, entry.name), false);
  }
  if (keepRoot) return;
  try {
    await fsp.rmdir(dir);
  } catch {
    /* not empty */
  }
}

async function newestMtime(dir, depth = 0) {
  let newest = 0;
  let entries;
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  try {
    newest = (await fsp.stat(dir)).mtimeMs;
  } catch {
    /* ignore */
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    try {
      if (entry.isDirectory()) {
        if (depth < 3) newest = Math.max(newest, await newestMtime(full, depth + 1));
      } else {
        newest = Math.max(newest, (await fsp.stat(full)).mtimeMs);
      }
    } catch {
      /* ignore */
    }
  }
  return newest;
}

async function dirBytes(dir) {
  let total = 0;
  for (const f of await listFiles(dir)) total += f.size;
  return total;
}

async function removeTree(target) {
  try {
    await fsp.rm(target, { recursive: true, force: true, maxRetries: 2, retryDelay: 50 });
    return true;
  } catch {
    return false;
  }
}

/** Stale temp / work folders left by exports and Remotion. */
async function sweepTemp({ dryRun, extraRoots = [] }) {
  const stats = { removed: 0, bytes: 0 };
  const now = Date.now();
  const candidates = [];

  try {
    for (const name of await fsp.readdir(os.tmpdir())) {
      if (TEMP_PATTERNS.some((re) => re.test(name))) candidates.push(path.join(os.tmpdir(), name));
    }
  } catch {
    /* ignore */
  }
  // Export work folders: <root>/cuetwin-render/<job>
  for (const root of extraRoots) {
    try {
      for (const name of await fsp.readdir(root)) candidates.push(path.join(root, name));
    } catch {
      /* ignore */
    }
  }

  for (const dir of candidates) {
    await tick();
    const newest = await newestMtime(dir);
    if (!newest || now - newest < TEMP_STALE_MS) continue;
    const bytes = (await fsp.stat(dir).then((s) => (s.isDirectory() ? null : s.size)).catch(() => 0)) ?? (await dirBytes(dir));
    if (dryRun || (await removeTree(dir))) {
      stats.removed += 1;
      stats.bytes += bytes;
    }
  }
  return stats;
}

/**
 * One clean-up pass.
 * @param {object} opts
 * @param {string[]} opts.cacheDirs  preview cache directories
 * @param {string[]} [opts.renderRoots] export work roots (…/cuetwin-render)
 * @param {object} [opts.prefs]  { maxAgeDays, budgetGB }
 * @param {boolean} [opts.dryRun]
 * @param {Set<string>} [opts.protect]  lower-cased absolute paths in use by open projects
 */
async function runClean({ cacheDirs = [], renderRoots = [], prefs = {}, dryRun = false, protect = new Set() } = {}) {
  const policy = normalise(prefs);
  const now = Date.now();
  const report = { removedFiles: 0, freedBytes: 0, reasons: { stale: 0, partial: 0, overBudget: 0 }, temp: null, keptBytes: 0, lowDisk: false };

  const files = [];
  for (const dir of cacheDirs) await listFiles(dir, files);

  // Tighten when the cache drive is nearly full.
  let maxAge = policy.maxAgeDays * DAY;
  let budget = policy.budgetGB * GB;
  const space = cacheDirs[0] ? freeBytes(cacheDirs[0]) : null;
  if (space && (space.free < 30 * GB || space.free / space.total < 0.1)) {
    report.lowDisk = true;
    maxAge = Math.min(maxAge, 2 * DAY);
    budget = Math.min(budget, 10 * GB);
  }

  const doomed = new Map();
  const mark = (f, reason) => {
    if (doomed.has(f.file)) return;
    doomed.set(f.file, f);
    report.reasons[reason] += 1;
  };

  const inUse = (f) => protect.has(path.resolve(f.file).toLowerCase());
  for (const f of files) {
    if (now - f.mtime < GRACE_MS || inUse(f)) continue;
    if ((f.size === 0 || isPartial(f.name)) && now - f.mtime > PARTIAL_MS) mark(f, 'partial');
    else if (now - f.used > maxAge) mark(f, 'stale');
  }

  let remaining = files.filter((f) => !doomed.has(f.file)).reduce((n, f) => n + f.size, 0);
  if (remaining > budget) {
    const lru = files
      .filter((f) => !doomed.has(f.file) && now - f.used > GRACE_MS && !inUse(f))
      .sort((a, b) => a.used - b.used);
    for (const f of lru) {
      if (remaining <= budget) break;
      mark(f, 'overBudget');
      remaining -= f.size;
    }
  }

  let i = 0;
  for (const f of doomed.values()) {
    if (++i % 200 === 0) await tick();
    if (dryRun) {
      report.removedFiles += 1;
      report.freedBytes += f.size;
      continue;
    }
    try {
      await fsp.unlink(f.file);
      report.removedFiles += 1;
      report.freedBytes += f.size;
    } catch {
      /* in use by a <video>; next pass */
    }
  }
  report.keptBytes = remaining;

  if (!dryRun) for (const dir of cacheDirs) await removeEmptyDirs(dir);

  report.temp = await sweepTemp({ dryRun, extraRoots: renderRoots });
  report.freedBytes += report.temp.bytes;
  return report;
}

module.exports = { DEFAULTS, DAY, normalise, touch, runClean };
