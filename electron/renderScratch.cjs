/**
 * Where an export does its work, and whether the disks can hold it.
 *
 * Before the final file exists, an export writes the picture two or three
 * times: the clip segments, the joined picture, then the picture with stills
 * and titles laid over it. All of that used to go to userData on C:, the
 * system drive. On 2026-10-08 three 4K exports running side by side filled C:
 * and two of them died in the title pass with "No space left on device",
 * minutes from the end, after the failed folders had already eaten 18 GB.
 *
 * Now the work folder goes to a local drive with room for it - the output's
 * own drive first, then the app's usual folder, then the emptiest drive - and
 * an export that fits nowhere fails before it starts. The final file is
 * checked again when its size is known; if the chosen folder has filled up in
 * the meantime it is saved on a drive with room instead of being lost.
 *
 * Space other running exports still need is reserved in-process, because
 * up to six of them run at once (exportJobs.cjs).
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

const GB = 1024 ** 3;
const MB = 1024 ** 2;
/** Folder the renderer creates under a base directory (render-timed.cjs). */
const RENDER_FOLDER = 'cuetwin-render';
/** App folder created on drives other than the userData one. */
const DRIVE_FOLDER = 'CueTwin';
const FALLBACK_EXPORTS = 'Exports';
/** Never fill an output drive to the last byte; the mux needs headroom too. */
const OUTPUT_MARGIN = 512 * MB;
/** Filesystems that can hold multi-GB files and are not a cloud mount. */
const LOCAL_FORMATS = new Set(['NTFS', 'REFS']);

/** key -> { volume, bytes, dir } */
const reservations = new Map();

function volumeOf(target) {
  const root = path.parse(path.resolve(String(target || '.'))).root;
  return process.platform === 'win32' ? root.toUpperCase() : root;
}

function sameVolume(a, b) {
  return volumeOf(a) === volumeOf(b);
}

function gb(bytes) {
  const n = Math.max(0, Number(bytes) || 0) / GB;
  return `${n >= 10 ? n.toFixed(0) : n.toFixed(1)} GB`;
}

function driveLabel(target) {
  const root = volumeOf(target);
  return process.platform === 'win32' ? root.replace(/\\$/, '') : root;
}

/** Free and total bytes of the volume holding `dir` (or its nearest existing parent). */
function diskSpace(dir) {
  let probe = path.resolve(String(dir || '.'));
  for (;;) {
    try {
      const s = fs.statfsSync(probe);
      return { free: Number(s.bavail) * Number(s.bsize), total: Number(s.blocks) * Number(s.bsize) };
    } catch {
      const parent = path.dirname(probe);
      if (parent === probe) return null;
      probe = parent;
    }
  }
}

/** Bytes under a folder, for "how much of its reservation has a job used". */
function folderBytes(dir) {
  let total = 0;
  const stack = [dir];
  while (stack.length) {
    const next = stack.pop();
    let entries;
    try { entries = fs.readdirSync(next, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      const full = path.join(next, e.name);
      if (e.isDirectory()) stack.push(full);
      else {
        try { total += fs.statSync(full).size; } catch { /* written and removed under us */ }
      }
    }
  }
  return total;
}

function reserve(key, target, bytes, dir) {
  if (!key) return;
  reservations.set(String(key), { volume: volumeOf(target), bytes: Math.max(0, Number(bytes) || 0), dir: dir || '' });
}

function release(key) {
  if (key) reservations.delete(String(key));
}

/** What other jobs on this volume still expect to write. */
function reservedOn(volume, exceptKey) {
  let total = 0;
  for (const [key, r] of reservations) {
    if (key === String(exceptKey || '') || r.volume !== volume) continue;
    const used = r.dir ? folderBytes(r.dir) : 0;
    total += Math.max(0, r.bytes - used);
  }
  return total;
}

function effectiveFree(dir, exceptKey, space = diskSpace(dir)) {
  if (!space) return null;
  return Math.max(0, space.free - reservedOn(volumeOf(dir), exceptKey));
}

/** Programme length in seconds, from the same fields render-timed reads. */
function programmeSeconds(payload) {
  const fps = Number(payload?.fps) > 0 ? Number(payload.fps) : 30;
  let end = 0;
  for (const c of Array.isArray(payload?.clips) ? payload.clips : []) {
    const rate = Math.max(0.01, Number(c.playbackRate) || 1);
    const at = (Number(c.timelineStartSeconds) || 0) + (Number(c.durationSeconds) || 0) / rate;
    if (at > end) end = at;
  }
  for (const o of Array.isArray(payload?.overlays) ? payload.overlays : []) {
    const at = ((Number(o.startFrame) || 0) + (Number(o.durationFrames) || 0)) / fps;
    if (at > end) end = at;
  }
  for (const o of Array.isArray(payload?.imageOverlays) ? payload.imageOverlays : []) {
    const at = (Number(o.startSeconds) || 0) + (Number(o.durationSeconds) || 0);
    if (at > end) end = at;
  }
  return end;
}

/**
 * A generous guess at the encoded picture rate. A fixed bitrate averages its
 * target; constant quality is guessed from bits per pixel (screen recordings
 * land well under this, camera footage near it). ProRes 422 HQ is ~2.8 bpp.
 */
function videoBitsPerSecond(payload) {
  const width = Number(payload?.width) || 1920;
  const height = Number(payload?.height) || 1080;
  const fps = Number(payload?.fps) || 30;
  const codec = String(payload?.videoCodec || '').toLowerCase();
  const encoder = String(payload?.encoder || '').toLowerCase();
  if (codec === 'prores' || encoder.startsWith('prores')) return width * height * fps * 2.9;
  const mbps = Number(payload?.videoBitrateMbps);
  if (Number.isFinite(mbps) && mbps > 0) return Math.min(400, mbps) * 1e6 * 1.1;
  const q = Math.max(0, Math.min(100, Number(payload?.quality ?? 70)));
  const hevc = codec === 'hevc' || /hevc|265/.test(encoder) ? 0.7 : 1;
  return width * height * fps * 0.03 * 2 ** ((q - 50) / 12) * hevc;
}

function audioBitsPerSecond(payload) {
  const codec = String(payload?.audioCodec || '').toLowerCase();
  if (codec === 'pcm24') return 48000 * 2 * 24;
  if (codec === 'pcm16') return 48000 * 2 * 16;
  const k = Number(payload?.audioBitrateK);
  return (Number.isFinite(k) && k > 0 ? Math.min(512, k) : 192) * 1000;
}

/**
 * Bytes an export needs. Scratch peaks at about three pictures (picture +
 * spliced copy + titled picture, or segments + joined picture) plus the
 * 32-bit float sound bus; the output is one picture plus encoded sound.
 */
function estimateExport(payload) {
  const seconds = programmeSeconds(payload);
  const picture = Math.ceil(seconds * videoBitsPerSecond(payload) / 8);
  const soundBus = Math.ceil(seconds * 48000 * 2 * 4);
  const scratch = picture * 3 + soundBus + 256 * MB;
  const output = picture + Math.ceil(seconds * audioBitsPerSecond(payload) / 8);
  return { seconds, picture, scratch, output };
}

/** How much a drive keeps free for everything else; more on the system drive. */
function keepFree(total, isSystem) {
  const t = Math.max(0, Number(total) || 0);
  return isSystem ? Math.max(10 * GB, Math.min(t * 0.03, 25 * GB)) : Math.max(2 * GB, Math.min(t * 0.02, 20 * GB));
}

function systemVolume() {
  if (process.platform !== 'win32') return volumeOf(os.homedir());
  return volumeOf(process.env.SystemDrive ? `${process.env.SystemDrive}\\` : os.homedir());
}

let driveCache = { at: 0, list: null };

/**
 * Local fixed NTFS/ReFS drives with free space. Windows only; the PowerShell
 * call avoids WMI (slow here) and filters out cloud mounts such as the
 * Google Drive volume, which reports itself as a fixed FAT32 disk.
 */
function listDrives({ maxAgeMs = 30000, runner } = {}) {
  if (process.platform !== 'win32') return Promise.resolve([]);
  if (driveCache.list && Date.now() - driveCache.at < maxAgeMs) return Promise.resolve(driveCache.list);
  const script = "[IO.DriveInfo]::GetDrives() | Where-Object { $_.IsReady -and $_.DriveType -eq 'Fixed' } | ForEach-Object { $_.Name + '|' + $_.DriveFormat + '|' + $_.AvailableFreeSpace + '|' + $_.TotalSize }";
  const exec = runner || ((cb) => execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script],
    { windowsHide: true, timeout: 15000 }, cb));
  return new Promise((resolve) => {
    exec((err, stdout) => {
      if (err) {
        resolve(driveCache.list || []);
        return;
      }
      const list = String(stdout || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean).map((line) => {
        const [root, format, free, total] = line.split('|');
        return { root: root.toUpperCase(), format: String(format || '').toUpperCase(), free: Number(free) || 0, total: Number(total) || 0 };
      }).filter((d) => /^[A-Z]:\\$/.test(d.root) && LOCAL_FORMATS.has(d.format));
      driveCache = { at: Date.now(), list };
      resolve(list);
    });
  });
}

/**
 * Pick the base directory for an export's work folder. `preferred` is where
 * the caller has always rendered (userData); it keeps being used whenever it
 * has room, after the output's own drive.
 *
 * Reserves the estimate under `key` until release(key); `folder` is the job's
 * work folder name, whose growth is counted against that reservation.
 * Returns { ok, baseDir, estimate, note } or { ok: false, error }.
 */
async function chooseWorkBase({ key, folder, payload, preferred, outputPath, drives, space = diskSpace } = {}) {
  const estimate = estimateExport(payload || {});
  const system = systemVolume();
  const list = drives || await listDrives();
  const known = new Map(list.map((d) => [d.root, d]));
  const home = preferred || os.tmpdir();
  // The folder used on each drive: `preferred` on its own drive, the temp
  // folder on the system drive, an app folder at the root of any other.
  // Drive roots are only ours to write on Windows; elsewhere stay at home.
  const baseFor = (volume) => {
    if (volume === volumeOf(home)) return home;
    if (process.platform !== 'win32') return null;
    if (volume === system) return volume === volumeOf(os.tmpdir()) ? os.tmpdir() : null;
    return path.join(volume, DRIVE_FOLDER);
  };
  const candidates = [];
  const seen = new Set();
  const add = (volume) => {
    if (!volume || seen.has(volume)) return;
    seen.add(volume);
    // A drive listed as something other than local NTFS/ReFS (a cloud mount,
    // FAT32 with its 4 GB file limit) is left alone; home always qualifies.
    if (process.platform === 'win32' && list.length && !known.has(volume) && volume !== volumeOf(home)) return;
    const baseDir = baseFor(volume);
    if (baseDir) candidates.push(baseDir);
  };
  if (outputPath) add(volumeOf(outputPath));
  add(volumeOf(home));
  for (const d of [...list].sort((a, b) => b.free - a.free)) add(d.root);
  const scored = candidates.map((baseDir) => {
    const s = space(baseDir);
    const free = s ? Math.max(0, s.free - reservedOn(volumeOf(baseDir), key)) : null;
    const withOutput = outputPath && sameVolume(baseDir, outputPath);
    const need = estimate.scratch + (withOutput ? estimate.output : 0);
    const keep = s ? keepFree(s.total, volumeOf(baseDir) === system) : 0;
    return { baseDir, free, need, keep };
  }).filter((c) => c.free != null);
  const roomy = scored.find((c) => c.free - c.need >= c.keep);
  const tight = roomy ? null : [...scored].sort((a, b) => b.free - a.free).find((c) => c.free - c.need >= GB);
  const pick = roomy || tight;
  if (!pick) {
    const best = [...scored].sort((a, b) => b.free - a.free)[0];
    const where = best ? `The emptiest drive, ${driveLabel(best.baseDir)}, has ${gb(best.free)} free.` : 'No drive could be checked.';
    return {
      ok: false,
      estimate,
      error: `Not enough disk space to export: this ${Math.round(estimate.seconds / 60)}-minute video needs about ${gb(estimate.scratch)} of working space while it renders. ${where} Free some space and export again.`,
    };
  }
  // Claim the space now, before anything awaits, so an export starting a
  // moment later sees it as taken.
  reserve(key, pick.baseDir, estimate.scratch, folder ? path.join(pick.baseDir, RENDER_FOLDER, folder) : '');
  let note = '';
  if (outputPath) {
    const out = space(outputPath);
    const outFree = out ? Math.max(0, out.free - reservedOn(volumeOf(outputPath), key)) - (sameVolume(pick.baseDir, outputPath) ? estimate.scratch : 0) : null;
    if (outFree != null && outFree < estimate.output + OUTPUT_MARGIN) {
      note = `${driveLabel(outputPath)} has ${gb(outFree)} free and this export may need about ${gb(estimate.output)}. If it does not fit, it will be saved to another drive.`;
    }
  }
  return { ok: true, baseDir: pick.baseDir, estimate, note };
}

/** True when `bytes` (plus headroom) fits on the volume of `target`. */
function hasRoom(target, bytes, key, space = diskSpace) {
  const s = space(path.dirname(path.resolve(String(target))));
  if (!s) return { ok: true, free: null };
  // Re-exporting over an earlier file frees its bytes as ffmpeg truncates it.
  let reclaim = 0;
  try { reclaim = fs.statSync(target).size; } catch { /* a new file */ }
  const free = Math.max(0, s.free - reservedOn(volumeOf(target), key));
  return { ok: free + reclaim >= bytes + OUTPUT_MARGIN, free };
}

function uniquePath(dir, name) {
  const ext = path.extname(name);
  const stem = name.slice(0, name.length - ext.length);
  let candidate = path.join(dir, name);
  for (let i = 2; fs.existsSync(candidate); i++) candidate = path.join(dir, `${stem}-${i}${ext}`);
  return candidate;
}

/**
 * Somewhere else to save a finished export whose own drive filled up: the
 * work folder's drive when it has room, else the emptiest local drive.
 */
async function fallbackOutputPath(outputPath, bytes, {
  key, workDir, drives, space = diskSpace, mkdir = (dir) => fs.mkdirSync(dir, { recursive: true }),
} = {}) {
  const list = drives || await listDrives();
  const roots = [];
  if (workDir) roots.push(volumeOf(workDir));
  for (const d of [...list].sort((a, b) => b.free - a.free)) roots.push(d.root);
  for (const root of roots) {
    if (sameVolume(root, outputPath)) continue;
    const s = space(root);
    if (!s) continue;
    if (Math.max(0, s.free - reservedOn(volumeOf(root), key)) < bytes + OUTPUT_MARGIN) continue;
    // Not the system drive's root: there the user's Videos folder is the place.
    const dir = root === systemVolume() && sameVolume(root, os.homedir())
      ? path.join(os.homedir(), 'Videos', 'CueTwin Exports')
      : path.join(root, DRIVE_FOLDER, FALLBACK_EXPORTS);
    try { mkdir(dir); } catch { continue; }
    return uniquePath(dir, path.basename(String(outputPath)) || 'export.mp4');
  }
  return null;
}

/** ffmpeg / Node wording for a full disk. */
function isDiskFull(text) {
  return /No space left on device|ENOSPC|error code: -28\b|There is not enough space on the disk/i.test(String(text || ''));
}

/** A readable sentence for a pass that ran out of disk, or null. */
function diskFullMessage(stderr, writingTo, label = 'The export') {
  if (!isDiskFull(stderr)) return null;
  const s = writingTo ? diskSpace(path.dirname(path.resolve(String(writingTo)))) : null;
  const drive = writingTo ? driveLabel(writingTo) : 'the disk';
  return `${label} ran out of disk space on ${drive}${s ? ` (${gb(s.free)} free)` : ''}. Free some space and export again.`;
}

/** Every folder exports may have used for work, for sweeping and killing. */
async function workRoots(preferred, { drives } = {}) {
  const roots = new Set();
  if (preferred) roots.add(path.join(preferred, RENDER_FOLDER));
  roots.add(path.join(os.tmpdir(), RENDER_FOLDER));
  for (const d of drives || await listDrives()) {
    const dir = path.join(d.root, DRIVE_FOLDER, RENDER_FOLDER);
    if (fs.existsSync(dir)) roots.add(dir);
  }
  return [...roots];
}

/**
 * After a job folder is gone, take away the empty `<drive>\CueTwin\cuetwin-render`
 * and `<drive>\CueTwin` this module created at a drive root. rmdir only removes
 * an empty folder, so another export's work or saved Exports keep them alive.
 */
function tidyDriveFolder(workDir) {
  const renderDir = path.dirname(path.resolve(String(workDir || '')));
  const appDir = path.dirname(renderDir);
  if (path.basename(renderDir) !== RENDER_FOLDER || path.basename(appDir) !== DRIVE_FOLDER) return;
  if (path.dirname(appDir) !== volumeOf(appDir)) return;
  for (const dir of [renderDir, appDir]) {
    try { fs.rmdirSync(dir); } catch { return; }
  }
}

module.exports = {
  GB,
  RENDER_FOLDER,
  DRIVE_FOLDER,
  volumeOf,
  sameVolume,
  driveLabel,
  gb,
  diskSpace,
  folderBytes,
  reserve,
  release,
  reservedOn,
  effectiveFree,
  programmeSeconds,
  audioBitsPerSecond,
  estimateExport,
  keepFree,
  listDrives,
  chooseWorkBase,
  hasRoom,
  fallbackOutputPath,
  isDiskFull,
  diskFullMessage,
  workRoots,
  tidyDriveFolder,
};
