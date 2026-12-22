/**
 * The on-disk preview cache: what it costs, how to empty it, and whether to
 * empty it on the way out.
 *
 * Two kinds of file live here and both exist so playback and scrubbing do not
 * have to decode the original media:
 *   *-p<height>g<gop>.mp4  - a small, dense-keyframe copy of a source
 *   frames/, thumbs/       - the JPEG ladder the timeline and scrub use
 * Neither is user data. Deleting them costs time (they rebuild) and nothing
 * else, which is why "clear when the app closes" is safe to offer.
 */
const fs = require('fs');
const path = require('path');
const dataRoot = require('./dataRoot.cjs');
const janitor = require('./cacheJanitor.cjs');

const PREF_FILE = 'preview-cache.json';

/** Every directory the preview cache writes into, newest layout first. */
function cacheDirs() {
  const dirs = new Set();
  try {
    dirs.add(dataRoot.previewCacheDir(dataRoot.getDataRoot()));
  } catch {
    /* data root may be unavailable on a cold profile */
  }
  try {
    dirs.add(path.join(dataRoot.appDataCueTwin(), 'cuetwin-cache'));
  } catch {
    /* ignore */
  }
  return [...dirs].filter((dir) => {
    try {
      return dir && fs.existsSync(dir) && fs.statSync(dir).isDirectory();
    } catch {
      return false;
    }
  });
}

function prefPath() {
  return path.join(dataRoot.appDataCueTwin(), PREF_FILE);
}

function readPrefs() {
  try {
    const raw = JSON.parse(fs.readFileSync(prefPath(), 'utf8'));
    return { ...janitor.normalise(raw), clearOnExit: raw.clearOnExit === true, lastClean: Number(raw.lastClean) || 0 };
  } catch {
    return { ...janitor.normalise(), clearOnExit: false, lastClean: 0 };
  }
}

function writePrefs(next) {
  const cur = readPrefs();
  const merged = { ...cur, ...(next || {}) };
  const value = { ...janitor.normalise(merged), clearOnExit: merged.clearOnExit === true, lastClean: Number(merged.lastClean) || 0 };
  try {
    fs.mkdirSync(path.dirname(prefPath()), { recursive: true });
    fs.writeFileSync(prefPath(), JSON.stringify(value, null, 2));
  } catch {
    /* a preference that cannot be saved is not worth failing a quit over */
  }
  return value;
}

/**
 * Bytes and file count, walked rather than estimated.
 *
 * Capped: an hour-long 4K project leaves tens of thousands of JPEGs, and a
 * settings dialog must not stall while it counts every one of them.
 */
function cacheSize(maxEntries = 60000) {
  let bytes = 0;
  let files = 0;
  let truncated = false;
  const walk = (dir) => {
    if (truncated) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (truncated) return;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      try {
        bytes += fs.statSync(full).size;
      } catch {
        continue;
      }
      files++;
      if (files >= maxEntries) truncated = true;
    }
  };
  for (const dir of cacheDirs()) walk(dir);
  return { bytes, files, truncated, dirs: cacheDirs() };
}

/**
 * Empty the cache.
 *
 * Contents are removed, not the directory itself: the running app holds the
 * path and a live proxy may be open in a <video> right now. A file Windows
 * refuses to unlink is skipped and reported rather than aborting the sweep.
 */
function clearCache() {
  let removed = 0;
  let bytes = 0;
  const failed = [];
  const sweep = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      try {
        if (entry.isDirectory()) {
          sweep(full);
          try { fs.rmdirSync(full); } catch { /* keep non-empty dirs */ }
          continue;
        }
        const size = fs.statSync(full).size;
        fs.unlinkSync(full);
        removed++;
        bytes += size;
      } catch (err) {
        failed.push(`${entry.name}: ${err && err.code ? err.code : 'failed'}`);
      }
    }
  };
  for (const dir of cacheDirs()) sweep(dir);
  return { ok: true, removed, bytes, failed: failed.slice(0, 10), failedCount: failed.length };
}

/** Called from before-quit. Never throws - a failed sweep must not block exit. */
function clearOnExitIfEnabled() {
  try {
    if (!readPrefs().clearOnExit) return { ok: true, skipped: true };
    return clearCache();
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err) };
  }
}

/**
 * Cache files the projects open in tabs point at (clip and asset URLs), so a
 * session left open for weeks never has its playing proxy deleted under it.
 * Lower-cased absolute paths; unreadable projects just protect nothing.
 */
function openProjectCachePaths() {
  const out = new Set();
  const add = (v) => {
    if (typeof v !== 'string' || !v) return;
    try {
      const p = v.startsWith('file:') ? require('url').fileURLToPath(v) : v;
      out.add(path.resolve(p).toLowerCase());
    } catch {
      /* not a path */
    }
  };
  try {
    const tabs = JSON.parse(fs.readFileSync(path.join(dataRoot.appDataCueTwin(), 'open-tabs.json'), 'utf8'));
    for (const tab of tabs.tabs || []) {
      try {
        const project = JSON.parse(fs.readFileSync(tab.path, 'utf8'));
        const clips = [...(project.clips || []), ...(project.sequences || []).flatMap((q) => q.clips || [])];
        for (const c of clips) add(c.src);
        for (const a of project.assets || []) add(a.url);
      } catch {
        /* project missing or unreadable */
      }
    }
  } catch {
    /* no open-tabs.json yet */
  }
  return out;
}

/**
 * Smart clean now (see cacheJanitor.cjs). `renderRoots` are export work folders.
 * Stamps lastClean so the daily schedule knows it has run.
 */
async function cleanNow({ renderRoots = [], dryRun = false } = {}) {
  const prefs = readPrefs();
  const protect = openProjectCachePaths();
  const report = await janitor.runClean({ cacheDirs: cacheDirs(), renderRoots, prefs, dryRun, protect });
  report.protectedFiles = protect.size;
  if (!dryRun) writePrefs({ lastClean: Date.now() });
  return report;
}

module.exports = { cacheDirs, readPrefs, writePrefs, cacheSize, clearCache, clearOnExitIfEnabled, cleanNow };
