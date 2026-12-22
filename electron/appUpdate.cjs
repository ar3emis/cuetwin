const fs = require('fs');
const path = require('path');
// Electron treats paths ending in .asar as archives. Staged updates live as
// real files named app.asar under pending-update / resources - read/write
// them through original-fs so copy/stat never go through the asar fs.
const ofs = (() => { try { return require('original-fs'); } catch { return fs; } })();
const { spawn, execFile } = require('child_process');

const MANIFEST = 'manifest.json';
const ASAR_NAME = 'app.asar';
const NEW_NAME = 'app.asar.new';

function pendingDir(userData) {
  return path.join(userData, 'pending-update');
}

function readJson(file) {
  try {
    // PowerShell Set-Content -Encoding utf8 writes a BOM; strip it so applied.json
    // still parses and we do not treat an already-installed update as pending.
    const raw = String(fs.readFileSync(file, 'utf8') || '').replace(/^\uFEFF/, '');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/**
 * Newest staged asar wins.
 *
 * Two or more staged builds must never stack: the pending manifest already
 * points at the newest one, but `resources/app.asar.new` and a leftover
 * `app.asar.incoming` can still hold an older payload from a previous stage.
 * Picking by write time keeps exactly one - the latest - installable.
 */
function newestPayload(candidates) {
  let best = '';
  let bestAt = -1;
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      const at = ofs.statSync(candidate).mtimeMs;
      if (at > bestAt) {
        bestAt = at;
        best = candidate;
      }
    } catch {
      /* missing payload */
    }
  }
  return best;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function otherCueTwinPids() {
  return new Promise((resolve) => {
    const child = execFile('tasklist', ['/FI', 'IMAGENAME eq CueTwin.exe', '/FO', 'CSV', '/NH'], {
      windowsHide: true,
      timeout: 2500,
    }, (err, stdout) => {
      if (err) return resolve([]);
      const pids = [];
      for (const line of String(stdout || '').split(/\r?\n/)) {
        const match = line.match(/^"CueTwin\.exe","(\d+)"/i);
        if (match) pids.push(Number(match[1]));
      }
      resolve(pids.filter((pid) => pid && pid !== process.pid));
    });
    child.on('error', () => resolve([]));
  });
}

/** Do not call PowerShell Get-Process here - it hangs when WMI is wedged and
 *  the Install bar sits at "Closing CueTwin 8%" forever. */
function closeCueTwinWindows() {
  return Promise.resolve();
}

function copyFileProgress(src, dest, onRatio) {
  return new Promise((resolve, reject) => {
    const total = Math.max(1, ofs.statSync(src).size);
    let done = 0;
    const rs = ofs.createReadStream(src);
    const ws = ofs.createWriteStream(dest);
    rs.on('data', (buf) => {
      done += buf.length;
      if (onRatio) onRatio(Math.min(1, done / total));
    });
    ws.on('finish', resolve);
    rs.on('error', reject);
    ws.on('error', reject);
    rs.pipe(ws);
  });
}

/** Anything smaller than this cannot be a CueTwin app bundle. */
const MIN_PAYLOAD_BYTES = 8 * 1024 * 1024;

function dropIncoming(dest) {
  try {
    if (fs.existsSync(dest)) fs.rmSync(dest, { force: true });
  } catch {
    /* best effort */
  }
}

/**
 * Stage a build into `app.asar.incoming` without ever leaving a partial file.
 *
 * A truncated `.incoming` used to survive an interrupted copy, and the apply
 * script then copied that empty file over `app.asar` - Electron had no bundle
 * to load and CueTwin would not start at all. Write to `.part`, verify the
 * size, and only then publish it as `.incoming`.
 */
async function stageIncoming(source, target, onRatio) {
  const dest = `${target}.incoming`;
  const part = `${dest}.part`;
  dropIncoming(part);
  await copyFileProgress(source, part, onRatio);
  const size = ofs.existsSync(part) ? ofs.statSync(part).size : 0;
  if (size < MIN_PAYLOAD_BYTES) {
    dropIncoming(part);
    dropIncoming(dest);
    throw new Error(`Update payload is incomplete (${size} bytes).`);
  }
  dropIncoming(dest);
  fs.renameSync(part, dest);
  return dest;
}

function forceStopPids(pids) {
  return new Promise((resolve) => {
    if (!pids.length) return resolve();
    const args = [];
    for (const pid of pids) args.push('/PID', String(pid), '/T', '/F');
    execFile('taskkill', args, { windowsHide: true }, () => resolve());
  });
}

async function waitForCueTwinExit(onWait) {
  await closeCueTwinWindows();
  const started = Date.now();
  while (Date.now() - started < 8000) {
    const pids = await otherCueTwinPids();
    if (!pids.length) return;
    if (onWait) onWait(pids);
    await sleep(400);
  }
  // A frozen editor ignores CloseMainWindow. The updater has to stop it or
  // the asar swap never happens and Install looks like it did nothing.
  const leftover = await otherCueTwinPids();
  if (leftover.length) {
    if (onWait) onWait(leftover);
    await forceStopPids(leftover);
    await sleep(400);
  }
  const still = await otherCueTwinPids();
  if (still.length) throw new Error('CueTwin is still open. Save your work and close it to finish installing.');
}

function applyScriptTemplate() {
  return path.join(__dirname, 'applyPendingUpdate.ps1');
}

function applyScriptIn(dir) {
  return path.join(dir, 'apply-update.ps1');
}

function stageApplyScript(dir) {
  fs.mkdirSync(dir, { recursive: true });
  fs.copyFileSync(applyScriptTemplate(), applyScriptIn(dir));
  return applyScriptIn(dir);
}

function requestInstall(dir) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'go.json'), JSON.stringify({ at: new Date().toISOString() }));
}

function stopWatchHelper(dir) {
  const pidFile = path.join(dir, 'watch.pid');
  try {
    const pid = Number(fs.readFileSync(pidFile, 'utf8'));
    if (pid) {
      spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      }).unref();
    }
  } catch { /* no previous watcher */ }
  try { fs.unlinkSync(pidFile); } catch { /* */ }
}

function vbsQuote(value) {
  return `"${String(value).replace(/"/g, '""')}"`;
}

function spawnApplyHelper({ exe, pending, target, stagedNew, manifest, mode }) {
  const dir = path.dirname(pending || target);
  const script = stageApplyScript(dir);
  const applyMode = ['Watch', 'OnExit', 'Restart'].includes(mode) ? mode : 'Apply';
  const ps = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const parts = [
    ps, '-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden',
    '-File', script,
    '-Mode', applyMode,
    '-Exe', exe,
    '-PendingAsar', pending,
    '-TargetAsar', target,
  ];
  if (stagedNew) parts.push('-StagedNew', stagedNew);
  parts.push('-Manifest', manifest || path.join(dir, MANIFEST));
  const command = parts.map((part) => `"${String(part).replace(/"/g, '\\"')}"`).join(' ');
  const vbs = path.join(dir, `launch-${applyMode.toLowerCase()}.vbs`);
  fs.writeFileSync(
    vbs,
    `Set sh = CreateObject("WScript.Shell")\r\nsh.Run ${vbsQuote(command)}, 0, False\r\n`,
  );
  const child = spawn('wscript.exe', ['//nologo', vbs], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    cwd: dir,
  });
  child.unref();
  if (mode === 'Watch') {
    fs.writeFileSync(path.join(dir, 'watch.pid'), String(child.pid));
  }
  return { ok: true, pid: child.pid };
}

async function applyPendingUpdate({ exe, pending, target, stagedNew, onProgress }) {
  const progress = (pct, label) => {
    if (onProgress) onProgress({ pct: Math.max(0, Math.min(100, Math.round(pct))), label });
  };
  const dir = path.dirname(pending || target);
  // Signal first so the watch helper can swap as soon as this process exits.
  // Never wait on PowerShell/WMI to "close CueTwin" - that is the 8% hang.
  progress(15, 'Preparing update...');
  requestInstall(dir);
  progress(30, 'Preparing files...');
  // Newest staged build only - never an older leftover pre-copy.
  const source = newestPayload([stagedNew, pending]);
  if (!source || !fs.existsSync(source)) throw new Error('Update files are missing.');
  try {
    await stageIncoming(source, target, (ratio) => {
      progress(30 + ratio * 45, 'Preparing files...');
    });
  } catch (err) {
    console.warn('[update] could not pre-copy incoming asar', err && err.message);
  }
  progress(78, 'Queued for the next close...');
  spawnApplyHelper({
    exe,
    pending,
    target,
    stagedNew,
    manifest: path.join(dir, MANIFEST),
    mode: 'Apply',
  });
  progress(100, 'Done');
}

function installerEnv({ exe, pending, target, stagedNew, manifest, mode }) {
  return {
    ...process.env,
    ELECTRON_NO_ATTACH_CONSOLE: '1',
    CUETWIN_UPDATE_EXE: exe,
    CUETWIN_UPDATE_ASAR: pending,
    CUETWIN_UPDATE_TARGET: target,
    CUETWIN_UPDATE_NEW: stagedNew || '',
    CUETWIN_UPDATE_MANIFEST: manifest || '',
    CUETWIN_UPDATE_MODE: mode || 'install',
  };
}

function spawnInstallerProcess({ exe, pending, target, stagedNew, manifest, mode }) {
  const dir = path.dirname(pending || target);
  if (mode === 'Watch') {
    stopWatchHelper(dir);
    return spawnApplyHelper({ exe, pending, target, stagedNew, manifest, mode: 'Watch' });
  }
  requestInstall(dir);
  void closeCueTwinWindows();
  return spawnApplyHelper({ exe, pending, target, stagedNew, manifest, mode: 'Apply' });
}

function promptPidFile(dir) {
  return path.join(dir, 'prompt.pid');
}

function stopUpdatePrompt(dir) {
  const file = promptPidFile(dir);
  try {
    const pid = Number(fs.readFileSync(file, 'utf8'));
    if (pid) {
      spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      }).unref();
    }
  } catch { /* no previous prompt */ }
  try { fs.unlinkSync(file); } catch { /* */ }
}

/**
 * Tiny Install window in a second CueTwin process. The editor renderer can be
 * fully frozen (4K preview + GPU voice load) and this bar still takes clicks.
 */
function spawnElectronUpdatePrompt({ exe, pending, target, stagedNew, manifest }) {
  const dir = path.dirname(pending || target);
  stopUpdatePrompt(dir);
  const child = spawn(exe, ['--cuetwin-update-apply'], {
    detached: true,
    stdio: 'ignore',
    windowsHide: false,
    cwd: path.dirname(exe),
    env: installerEnv({
      exe,
      pending,
      target,
      stagedNew,
      manifest: manifest || path.join(dir, MANIFEST),
      mode: 'prompt',
    }),
  });
  child.unref();
  try { fs.writeFileSync(promptPidFile(dir), String(child.pid)); } catch { /* */ }
  return { ok: true, pid: child.pid };
}

function readStatus(userData, packaged) {
  const dir = pendingDir(userData);
  const manifest = readJson(path.join(dir, MANIFEST));
  const asarPath = path.join(dir, ASAR_NAME);
  const applied = readJson(path.join(dir, 'applied.json'));
  if (!manifest || !manifest.id || !manifest.title) {
    return { ready: false, packaged: !!packaged, update: null };
  }
  if (applied && applied.id === manifest.id) {
    return { ready: false, packaged: !!packaged, update: null };
  }
  const resourcesNew = packaged
    ? path.join(path.dirname(process.execPath), 'resources', NEW_NAME)
    : '';
  if (!fs.existsSync(asarPath) && !(resourcesNew && fs.existsSync(resourcesNew))) {
    return { ready: false, packaged: !!packaged, update: null };
  }
  return {
    ready: true,
    packaged: !!packaged,
    // Installed CueTwin uses the corner Install bar only.
    externalPrompt: !!packaged,
    update: {
      id: String(manifest.id),
      title: String(manifest.title),
      notes: String(manifest.notes || ''),
      createdAt: manifest.createdAt,
    },
  };
}

function createAppUpdate({ app, BrowserWindow, isDev, releaseFeed = null }) {
  const userData = () => app.getPath('userData');
  let lastReadyId = '';
  let promptedId = '';
  let restartRequested = false;
  /** 'asar' = locally staged build (developer flow); 'installer' = GitHub release. */
  let restartKind = '';

  /**
   * A locally staged build always wins (developer machine). Otherwise a
   * downloaded + verified GitHub release installer is offered in the same bell.
   */
  function readCombined() {
    const local = readStatus(userData(), app.isPackaged);
    if (local.ready || !releaseFeed) return local;
    const feed = releaseFeed.status();
    if (!feed.ready) return local;
    return { ready: true, packaged: !!app.isPackaged, externalPrompt: false, update: feed.update };
  }

  function sendStatus(status) {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send('app:update-ready', status);
    }
  }

  function broadcast() {
    const status = readCombined();
    lastReadyId = status.ready && status.update ? status.update.id : '';
    sendStatus(status);
    return status;
  }

  /**
   * Re-scan pending-update. Help  ->  Check for Updates and the auto-watch both
   * tell the editor; the renderer shows a bottom-right notice. Never open a
   * second CueTwin window.
   */
  function spawnPromptIfReady({ force = false } = {}) {
    const status = readCombined();
    const id = status.ready && status.update ? status.update.id : '';
    lastReadyId = id;
    if (!id) {
      promptedId = '';
      sendStatus(status);
      return { ok: true, ready: false, message: 'CueTwin is up to date.' };
    }
    if (force) promptedId = id;
    else if (id !== promptedId) promptedId = id;
    sendStatus(status);
    return {
      ok: true,
      ready: true,
      inApp: true,
      update: status.update,
      message: status.update?.title || 'A CueTwin update is ready.',
    };
  }

  function checkAndPrompt() {
    return spawnPromptIfReady({ force: true });
  }

  /** Help > Check for Updates: also asks the release feed (downloads in the background). */
  async function checkNow() {
    const local = spawnPromptIfReady({ force: true });
    if (local.ready || !releaseFeed?.enabled()) return local;
    const feed = await releaseFeed.check({ force: true });
    const after = spawnPromptIfReady({ force: true });
    if (after.ready) return after;
    if (feed?.downloading) {
      const pct = feed.downloading.total ? Math.round((feed.downloading.received / feed.downloading.total) * 100) : 0;
      return { ok: true, ready: false, message: `Downloading CueTwin ${feed.downloading.version} (${pct}%) - you will be notified when it is ready.` };
    }
    if (feed && feed.ok === false) return { ok: false, ready: false, message: `Could not check for updates: ${feed.error}` };
    return after;
  }

  function watch() {
    const dir = pendingDir(userData());
    fs.mkdirSync(dir, { recursive: true });
    const poke = () => {
      try {
        spawnPromptIfReady({ force: false });
      } catch (err) {
        console.warn('[update] status failed', err && err.message);
      }
    };
    try {
      fs.watch(dir, { persistent: false }, () => poke());
    } catch (err) {
      console.warn('[update] watch failed', err && err.message);
    }
    setInterval(poke, 8000);
    poke();
  }

  function scheduleOnExit(mode = 'OnExit') {
    if (isDev || !app.isPackaged) {
      return { ok: false, error: 'Updates apply to the installed CueTwin app, not the development session.' };
    }
    const dir = pendingDir(userData());
    const status = readStatus(userData(), true);
    if (!status.ready) return { ok: true, alreadyApplied: true };
    const pending = path.join(dir, ASAR_NAME);
    const target = path.join(process.resourcesPath, 'app.asar');
    const stagedNew = path.join(process.resourcesPath, NEW_NAME);
    const source = newestPayload([stagedNew, pending]);
    if (!source || fs.statSync(source).size < MIN_PAYLOAD_BYTES) {
      return { ok: false, error: 'The staged update is missing or incomplete. Keep CueTwin open and stage the update again.' };
    }
    return spawnApplyHelper({
      exe: process.execPath,
      pending,
      target,
      stagedNew: source === stagedNew ? stagedNew : '',
      manifest: path.join(dir, MANIFEST),
      mode,
    });
  }

  function requestRestart() {
    if (isDev || !app.isPackaged) return { ok: false, error: 'Use the installed CueTwin app to install updates.' };
    if (readStatus(userData(), true).ready) restartKind = 'asar';
    else if (releaseFeed?.status().ready) restartKind = 'installer';
    else return { ok: false, error: 'No pending update is available.' };
    if (!restartRequested) {
      restartRequested = true;
      // Let IPC return, then use the normal save/recording close flow.
      setTimeout(() => { if (restartRequested) app.quit(); }, 100);
    }
    return { ok: true };
  }

  function commitRestart() {
    if (!restartRequested) return { ok: true };
    const result = restartKind === 'installer'
      ? releaseFeed.launchInstaller({ relaunch: true })
      : scheduleOnExit('Restart');
    if (result.ok) restartRequested = false;
    return result;
  }

  return {
    pendingDir: () => pendingDir(userData()),
    status: () => readCombined(),
    restartKind: () => restartKind,
    watch,
    broadcast,
    checkAndPrompt,
    checkNow,
    scheduleOnExit,
    requestRestart,
    commitRestart,
    restartRequested: () => restartRequested,
    cancelRestart: () => { restartRequested = false; },
  };
}

module.exports = {
  pendingDir,
  readStatus,
  createAppUpdate,
  copyFileProgress,
  otherCueTwinPids,
  applyPendingUpdate,
  spawnInstallerProcess,
  spawnElectronUpdatePrompt,
  spawnApplyHelper,
  stageApplyScript,
  requestInstall,
  stopWatchHelper,
  stopUpdatePrompt,
  installerEnv,
};
