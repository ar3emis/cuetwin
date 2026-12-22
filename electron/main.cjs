const { app, BrowserWindow, ipcMain, dialog, protocol, nativeImage, Menu, shell, safeStorage, globalShortcut, session, crashReporter } = require('electron');
// Personal setup is a separate process: no editor workers or project writes.
if (process.argv.includes('--cuetwin-personal-setup')) {
  require('./personalInstaller.cjs').start();
  return;
}
// Keep minidumps locally (<userData>/Crashpad, never uploaded): the editor
// renderer crashes of 2026-09-26 (0x80000003) left no evidence behind.
try { crashReporter.start({ uploadToServer: false }); } catch { /* ignore */ }
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { pathToFileURL } = require('url');
const { lockRendererNavigation } = require('./rendererSecurity.cjs');
protocol.registerSchemesAsPrivileged([{ scheme: 'media', privileges: {
  secure: true, supportFetchAPI: true, stream: true, corsEnabled: true,
} }]);
const agents = require('./agents.cjs');
const agentAuth = require('./agentAuth.cjs');
const { createBuiltinRuntime } = require('./builtinRuntime.cjs');
let builtinRuntime;
// The bundled engine sizes its tier from the same cached nvidia-smi reading
// the renderer uses, so a chat turn never spawns a second probe.
const getBuiltinRuntime = () => builtinRuntime ||= createBuiltinRuntime({
  app,
  freeVram: async () => (await queryGpuMemory())?.freeMiB ?? null,
});
async function prepareBuiltinForSpeech() {
  // Dictation's Whisper model steps off the card too (its process stays warm):
  // a Whisper load beside the resident voice model pushed it onto the CPU.
  await require('./asrWorker.cjs').releaseSharedGpu().catch(() => {});
  const result = await builtinRuntime?.suspendIdle();
  if (result?.busy) throw new Error('CueTwin AI is still answering another request. Retry speech after that reply finishes so its memory can be released.');
}
ipcMain.handle('builtin:ensure', async () => {
  try {
    const voice = await voiceClone.suspendIdleForBuiltin();
    if (voice.busy) throw new Error('Voice generation is still running. Retry CueTwin AI after the take finishes so its memory can be released.');
    return await getBuiltinRuntime().ensure();
  }
  catch (error) { return { ok: false, error: error.message, code: error.code }; }
});
ipcMain.handle('builtin:status', () => getBuiltinRuntime().status());
ipcMain.handle('builtin:release', () => { getBuiltinRuntime().release(); });
const media = require('./media.cjs');
const dataRoot = require('./dataRoot.cjs');
const previewCacheStore = require('./previewCacheStore.cjs');
const render = require('./render.cjs');
const voiceClone = require('./voiceClone.cjs');
const voiceJobs = require('./voiceJobs.cjs');
const elevenLabs = require('./elevenLabs.cjs');
const exportJobs = require('./exportJobs.cjs');
exportJobs.configure({ authorizeExport: payload => getLicenseService().requireExport(payload) });
const projects = require('./projects.cjs');
require('./projectPackIpc.cjs').registerProjectPackIpc({ ipcMain, dialog, getWindow: () => mainWindow, projects });
const capture = require('./capture.cjs');
const voiceProfile = require('./voiceProfile.cjs');
const { createSmartMusic } = require('./smartMusic.cjs');
const { createAppUpdate } = require('./appUpdate.cjs');
const { writeGuardedFileAsync, flushGuardedWrites } = require('./projectWriteGuard.cjs');
let automationServer;
let automationWorkerPool = null;
ipcMain.handle('automation:mediaFiles', (_event, paths) => {
  if (!Array.isArray(paths) || !paths.length || paths.length > 100) throw new Error('Provide 1-100 media paths.');
  return paths.map(file => {
    if (typeof file !== 'string' || !path.isAbsolute(file) || !fs.statSync(file).isFile()) throw new Error('Media path must be an existing absolute file path.');
    if (!/\.(mp4|mov|mkv|webm|avi|m4v|wav|mp3|m4a|aac|flac|ogg|png|jpg|jpeg|webp|gif)$/i.test(file)) throw new Error('Unsupported media extension.');
    return asMediaEntry(file);
  });
});

const isDev = !app.isPackaged && process.env.CUETWIN_USE_DIST !== '1';
let HEADLESS = process.argv.includes('--cuetwin-headless');
ipcMain.handle('automation:export', async (event, payload) => {
  let reserved = false;
  try {
    await getLicenseService().requireExport(payload);
    const target = payload?.outputPath;
    if (typeof target !== 'string' || !path.isAbsolute(target) || !/\.mp4$/i.test(target)) throw new Error('Use an absolute .mp4 output path.');
    fs.closeSync(fs.openSync(target, 'wx')); reserved = true;
    return await render.renderTimeline(payload, { onProgress: message => sendProgress(event, 'media:progress', payload.jobId, message) });
  } catch (error) { return { ok: false, error: error.message, ...(reserved ? { partialOutputPath: payload.outputPath } : {}) }; }
});
ipcMain.handle('automation:capturePreview', async event => {
  const preview = await event.sender.capturePage(undefined, { stayHidden: true, stayAwake: true });
  const dir = path.join(app.getPath('userData'), 'automation-previews');
  fs.mkdirSync(dir, { recursive: true });
  const target = path.join(dir, `preview-${Date.now()}.png`);
  fs.writeFileSync(target, preview.toPNG());
  return { ok: true, path: target, mimeType: 'image/png' };
});
const INSTALLER_MODE = process.argv.includes('--cuetwin-update-apply');
const VOICE_WORKER = process.argv.includes('--cuetwin-voice-worker');
const EXPORT_WORKER = process.argv.includes('--cuetwin-export-worker');
// Hidden child that draws titles/cards for an export; see overlayRender.cjs.
const OVERLAY_RENDER = process.argv.includes('--cuetwin-overlay-render');
if (OVERLAY_RENDER) {
  app.commandLine.appendSwitch('force-device-scale-factor', '1');
  app.commandLine.appendSwitch('disable-renderer-backgrounding');
}
if (INSTALLER_MODE) {
  const os = require('os');
  const tmp = path.join(os.tmpdir(), 'cuetwin-update-ui');
  fs.mkdirSync(tmp, { recursive: true });
  app.setName('CueTwin Update');
  app.setPath('userData', tmp);
  app.setPath('sessionData', tmp);
  app.disableHardwareAcceleration();
}
const commerceConfig = require('./license.cjs').readCommerceConfig(path.join(__dirname, 'commerce.config.json'));
// Public beta installs update from GitHub Releases (latest.yml); the developer
// install keeps the local stage flow (see releaseFeed.cjs).
const releaseFeed = require('./releaseFeed.cjs').createReleaseFeed({
  app, config: commerceConfig, onChange: () => { try { updates.broadcast(); } catch { /* window not ready */ } },
});
const updates = createAppUpdate({ app, BrowserWindow, isDev, releaseFeed });

let licenseService;
let voiceAccess;
function getVoiceAccess() {
  return voiceAccess ||= require('./voiceAccess.cjs').createVoiceAccessGuard({
    license: getLicenseService(),
    getVoiceRoot: () => require('./voiceRuntime.cjs').getVoiceRoot(),
  });
}
function getLicenseService() {
  if (licenseService) return licenseService;
  const file = path.join(app.getPath('userData'), 'creator-license.dat');
  licenseService = require('./license.cjs').createLicenseService({
    config: commerceConfig,
    read: () => {
      if (!fs.existsSync(file)) return null;
      if (!safeStorage.isEncryptionAvailable()) throw new Error('Secure license storage is unavailable.');
      return JSON.parse(safeStorage.decryptString(fs.readFileSync(file)));
    },
    write: record => {
      if (!record) { fs.rmSync(file, { force: true }); return; }
      if (!safeStorage.isEncryptionAvailable()) throw new Error('Secure license storage is unavailable.');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file + '.tmp', safeStorage.encryptString(JSON.stringify(record)));
      fs.renameSync(file + '.tmp', file);
    },
  });
  return licenseService;
}
const licenseReply = async action => {
  try { return await action(); }
  catch (error) {
    const fallback = await getLicenseService().getStatus().catch(() => ({
      state: 'error', tier: 'free', canExport: true, purchasesAvailable: false,
      entitlements: { maxExportShortEdge: 1080, maxExportLongEdge: 2560,
        instantVoiceCloning: true, professionalVoiceCloning: false },
    }));
    return { ...fallback, message: error.message };
  }
};
ipcMain.handle('cuetwin:licenseStatus', (_event, refresh) => licenseReply(() => getLicenseService().getStatus(refresh === true)));
ipcMain.handle('cuetwin:activateLicense', (_event, key) => licenseReply(() => getLicenseService().activate(key)));
ipcMain.handle('cuetwin:deactivateLicense', () => licenseReply(() => getLicenseService().deactivate()));
// Website / sales / issues / privacy links come from commerce.config.json so
// they can move (e.g. to a custom domain) without a code change. Only https.
const APP_LINK_DEFAULTS = {
  website: 'https://cuetwin.netlify.app',
  sales: 'https://cuetwin.netlify.app',
  issues: 'https://github.com/ar3emis/cuetwin/issues',
  privacy: 'https://cuetwin.netlify.app/privacy/',
  billing: 'https://app.lemonsqueezy.com/my-orders',
};
function appLink(kind) {
  const configured = {
    website: commerceConfig.websiteUrl, sales: commerceConfig.salesUrl, issues: commerceConfig.issuesUrl,
    privacy: commerceConfig.privacyUrl, billing: commerceConfig.portalUrl,
  }[kind];
  for (const candidate of [configured, APP_LINK_DEFAULTS[kind]]) {
    try { if (candidate && new URL(candidate).protocol === 'https:') return String(candidate); } catch { /* next */ }
  }
  return null;
}
function openAppLink(kind) {
  const url = appLink(kind);
  return url ? shell.openExternal(url) : Promise.resolve();
}
ipcMain.handle('cuetwin:openSales', () => openAppLink('sales'));
ipcMain.handle('cuetwin:openBilling', () => openAppLink('billing'));
ipcMain.handle('cuetwin:openAppLink', (_event, kind) => (
  ['website', 'sales', 'issues', 'privacy'].includes(kind) ? openAppLink(kind) : Promise.resolve()
));
// Assistant weights download on first run instead of shipping in the installer.
// Created on first use: userData is re-pointed (profile override / legacy
// migration) further down, after this module-level code has run.
let modelStoreInstance = null;
const getModelStore = () => modelStoreInstance ||= require('./modelStore.cjs').createModelStore({
  app,
  legacyDir: require('./builtinRuntime.cjs').bundleRoot(app),
  emit: (ev) => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send('models:progress', ev);
    }
  },
});
ipcMain.handle('models:status', () => getModelStore().status());
ipcMain.handle('models:download', (_event, id) => getModelStore().download(String(id || '')));
ipcMain.handle('models:pause', (_event, id) => getModelStore().pause(String(id || '')));
ipcMain.handle('models:dismiss', () => getModelStore().dismiss());
ipcMain.handle('models:openFolder', () => {
  fs.mkdirSync(getModelStore().downloadDir, { recursive: true });
  return shell.openPath(getModelStore().downloadDir);
});
app.on('before-quit', () => modelStoreInstance?.stopAll());
require('./bugReport.cjs').registerBugReport({
  ipcMain, app, shell, config: { ...commerceConfig, issuesUrl: appLink('issues') },
  getWindow: () => mainWindow,
});
ipcMain.handle('cuetwin:voiceRuntimeStatus', () => require('./voiceRuntime.cjs').inspectVoiceRoot());
ipcMain.handle('cuetwin:installVoiceRuntime', async (event, opts) => {
  const install = require('./voiceRuntimeInstall.cjs');
  try {
    const result = await install.installVoiceRuntime({
      ...(opts || {}),
      onProgress: (ev) => {
        try { event.sender.send('cuetwin:voiceRuntimeInstallProgress', ev); } catch {}
      },
    });
    return { ok: true, ...result };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
});

ipcMain.handle('cuetwin:chooseVoiceRuntime', async () => {
  const chosen = await dialog.showOpenDialog(mainWindow, { title: 'Locate your CueTwin voice runtime', properties: ['openDirectory'] });
  if (chosen.canceled || !chosen.filePaths[0]) return { cancelled: true };
  try { return require('./voiceRuntime.cjs').saveVoiceRoot(chosen.filePaths[0]); }
  catch (error) { return { error: error.message }; }
});

app.setName('CueTwin');
if (process.platform === 'win32') {
  app.setAppUserModelId('com.cuetwin.app');
}
// Ctrl+wheel / pinch must not zoom the Chromium page - that resizes the
// Remotion player mid-VO and the shared audio tags restart (distortion / echo).
app.commandLine.appendSwitch('disable-pinch');
// The editor renderer was dying with an out-of-memory crash (-536870904) at about
// 4 GB of JS heap on long editing sessions. V8's default heap cap is far below what
// this editor legitimately holds with big projects open, so give it room.
app.commandLine.appendSwitch('js-flags', '--max-old-space-size=12288');

function migrateLegacyUserData() {
  const appData = app.getPath('appData');
  const dest = path.join(appData, 'CueTwin');
  const sources = ['CueTwinAI', 'Doppelcut', 'LuminaCut'].map((name) => path.join(appData, name));
  const keyFiles = ['open-tabs.json', 'projects.json', 'runtime.json', 'creator-license.dat', 'window-state.json'];

  function renameMediaCache(live) {
    const cacheNew = path.join(live, 'cuetwin-cache');
    for (const name of ['doppelcut-cache', 'luminacut-cache']) {
      const cacheLegacy = path.join(live, name);
      if (fs.existsSync(cacheLegacy) && !fs.existsSync(cacheNew)) {
        fs.renameSync(cacheLegacy, cacheNew);
      }
    }
  }

  function mergeLegacy(src) {
    for (const name of keyFiles) {
      const from = path.join(src, name);
      const to = path.join(dest, name);
      if (fs.existsSync(from) && !fs.existsSync(to)) fs.copyFileSync(from, to);
    }
    const destCache = path.join(dest, 'cuetwin-cache');
    for (const name of ['cuetwin-cache', 'doppelcut-cache', 'luminacut-cache']) {
      const from = path.join(src, name);
      if (!fs.existsSync(from) || fs.existsSync(destCache)) continue;
      try { fs.renameSync(from, destCache); } catch { /* cache stays in the old profile if locked */ }
      break;
    }
  }

  try {
    if (!fs.existsSync(dest)) {
      const src = sources.find((p) => fs.existsSync(p));
      if (src) fs.renameSync(src, dest);
    } else {
      for (const src of sources) {
        if (fs.existsSync(src)) mergeLegacy(src);
      }
    }
    const live = fs.existsSync(dest) ? dest : sources.find((p) => fs.existsSync(p));
    if (live) {
      renameMediaCache(live);
      app.setPath('userData', live);
    }
  } catch (err) {
    console.warn('[CueTwin] Could not migrate legacy user data:', err.message);
    const fallback = [dest, ...sources].find((p) => fs.existsSync(p));
    if (fallback) app.setPath('userData', fallback);
  }
}
if (!INSTALLER_MODE && process.env.CUETWIN_USER_DATA) {
  const profile = path.resolve(process.env.CUETWIN_USER_DATA);
  fs.mkdirSync(profile, { recursive: true });
  app.setPath('userData', profile);
  app.setPath('sessionData', profile);
} else if (!INSTALLER_MODE) migrateLegacyUserData();

// One editor per profile. A second launch used to start its own automation
// server and overwrite automation.json (2026-10-02), stranding the running
// editor. The lock is keyed on userData, so CUETWIN_USER_DATA test profiles
// still run side by side. Workers and the installer are spawned on purpose.
const SINGLE_INSTANCE = !INSTALLER_MODE && !VOICE_WORKER && !EXPORT_WORKER && !OVERLAY_RENDER;
if (SINGLE_INSTANCE && !app.requestSingleInstanceLock()) {
  app.exit(0);
  return;
}

// Rotating main-process log (<userData>/logs/main.log) so hangs and crashes on
// a user's PC are diagnosable; the bug reporter attaches a redacted tail.
// Only the editor process: workers/installer report through their parent.
const mainLog = require('./mainLog.cjs');
if (!INSTALLER_MODE && !VOICE_WORKER && !EXPORT_WORKER && !OVERLAY_RENDER) {
  try { mainLog.install({ dir: path.join(app.getPath('userData'), 'logs'), app }); } catch { /* logging is optional */ }
}

/**
 * Keep the drives free of junk without being asked: a smart pass shortly after
 * launch, then again whenever a day has passed (the app can stay open for
 * weeks). See cacheJanitor.cjs for what is and is not removed.
 */
let cacheCleanRunning = false;
async function runSmartCacheClean(reason, opts = {}) {
  if (cacheCleanRunning) return null;
  cacheCleanRunning = true;
  try {
    const renderScratch = require('./renderScratch.cjs');
    const roots = await renderScratch.workRoots(app.getPath('userData')).catch(() => []);
    const report = await previewCacheStore.cleanNow({ renderRoots: roots, ...opts });
    if (report.removedFiles || report.temp?.removed) {
      console.log(`[CueTwin] Auto-clean (${reason}): ${report.removedFiles} cache files + ${report.temp?.removed || 0} temp folders, ${(report.freedBytes / 1e9).toFixed(2)} GB freed${report.lowDisk ? ' (low disk)' : ''}`);
    }
    return report;
  } catch (err) {
    console.warn(`[CueTwin] Auto-clean (${reason}) failed:`, err?.message || err);
    return null;
  } finally {
    cacheCleanRunning = false;
  }
}

function scheduleDailyCacheClean() {
  if (VOICE_WORKER || EXPORT_WORKER || OVERLAY_RENDER) return;
  const DAY = 24 * 60 * 60 * 1000;
  const due = () => {
    const prefs = previewCacheStore.readPrefs();
    return prefs.autoClean && Date.now() - (prefs.lastClean || 0) >= DAY;
  };
  const check = (reason) => {
    try {
      if (due()) void runSmartCacheClean(reason);
    } catch { /* never block the app on housekeeping */ }
  };
  setTimeout(() => check('startup'), 90 * 1000).unref?.();
  setInterval(() => check('daily'), 60 * 60 * 1000).unref?.();
}

function clearPreviewCacheSafe(reason) {
  // Keep live proxies/JPEGs across sessions (now on A:\CueTwin). Only finish
  // deleting folders retired by older builds, so C:/A: do not leak orphans.
  try {
    const userData = app.getPath('userData');
    const result = media.sweepPendingPreviewCacheDeletes(userData);
    if (result?.removed) console.log(`[CueTwin] Preview cache orphan sweep (${reason}):`, result);
  } catch (err) {
    console.warn(`[CueTwin] Preview cache sweep (${reason}) failed:`, err?.message || err);
  }
}


// Single source of truth with vite.config.ts. Loading a hardcoded port means a
// neighbouring dev server on that port gets rendered inside the CueTwin
// window, so this must not drift.
const DEV_PORT = Number(process.env.CUETWIN_DEV_PORT || process.env.DOPPELCUT_DEV_PORT) || 5273;
const DEV_URL = `http://localhost:${DEV_PORT}`;
let mainWindow = null;
let smartMusicService;
function smartMusic() {
  return smartMusicService ||= createSmartMusic({ userData: app.getPath('userData'), media, elevenLabs,
    runtimePaths: [path.join(process.resourcesPath, 'music-runtime', 'ACE-Step-1.5'), path.join(dataRoot.getDataRoot(), 'music-runtime', 'ACE-Step-1.5')] });
}
function musicReply(event, jobId, action) {
  const progress = message => { if (!event.sender.isDestroyed()) event.sender.send('music:progress', { jobId, message }); };
  return Promise.resolve().then(() => action(progress)).then(result => ({ ok: true, ...result })).catch(error => ({ ok: false, error: error.name === 'AbortError' ? 'Music task cancelled.' : error.message }));
}
ipcMain.handle('music:status', event => musicReply(event, '', () => smartMusic().status()));
ipcMain.handle('music:configure', (event, patch) => musicReply(event, '', () => ({ config: smartMusic().saveConfig(patch || {}) })));
ipcMain.handle('music:chooseRuntime', async event => {
  const chosen = await dialog.showOpenDialog(mainWindow, { title: 'Locate ACE-Step 1.5', properties: ['openDirectory'] });
  if (chosen.canceled || !chosen.filePaths[0]) return { cancelled: true };
  return musicReply(event, '', () => ({ config: smartMusic().saveConfig({ runtimePath: chosen.filePaths[0] }) }));
});
ipcMain.handle('music:start', event => musicReply(event, '', progress => smartMusic().start(progress)));
ipcMain.handle('music:analyze', (event, input) => musicReply(event, input?.jobId, async progress => ({ plan: await smartMusic().analyze(input, progress) })));
ipcMain.handle('music:generate', (event, input) => musicReply(event, input?.jobId, progress => smartMusic().generate(input, progress)));
ipcMain.handle('music:cancel', (_event, jobId) => smartMusic().cancel(jobId));
ipcMain.handle('music:stop', () => smartMusic().stop());
let recentProjectsForMenu = [];

function windowStatePath() {
  return path.join(app.getPath('userData'), 'window-state.json');
}

function loadWindowState() {
  try {
    const raw = JSON.parse(fs.readFileSync(windowStatePath(), 'utf8'));
    if (!raw || typeof raw !== 'object') return { maximized: true, width: 1440, height: 900 };
    return {
      maximized: raw.maximized !== false,
      width: Number(raw.width) > 0 ? Number(raw.width) : 1440,
      height: Number(raw.height) > 0 ? Number(raw.height) : 900,
      x: typeof raw.x === 'number' ? raw.x : undefined,
      y: typeof raw.y === 'number' ? raw.y : undefined,
    };
  } catch {
    return { maximized: true, width: 1440, height: 900 };
  }
}

function saveWindowState() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try {
    const prev = loadWindowState();
    const bounds = mainWindow.getBounds();
    const maximized = mainWindow.isMaximized();
    const next = {
      maximized,
      width: maximized ? prev.width || bounds.width : bounds.width,
      height: maximized ? prev.height || bounds.height : bounds.height,
      x: maximized ? prev.x : bounds.x,
      y: maximized ? prev.y : bounds.y,
    };
    fs.writeFileSync(windowStatePath(), JSON.stringify(next));
  } catch (err) {
    console.warn('[CueTwin] Could not save window state:', err && err.message);
  }
}

let appQuitting = false;
let forceQuit = false;
let pendingCloseDecision = false;

function getIconPath() {
  const ico = path.join(__dirname, '..', 'assets', 'icon.ico');
  const png = path.join(__dirname, '..', 'assets', 'icon.png');
  if (fs.existsSync(ico)) return ico;
  if (fs.existsSync(png)) return png;
  return undefined;
}

function sendMenuAction(action, payload = {}) {
  // Recording hotkeys must still fire while a background automation edit is
  // running - otherwise Alt+Right silently does nothing mid-job.
  const recordingAction = action === 'toggle-record' || action === 'pause-record' || action === 'record-screen';
  if (!recordingAction && automationServer?.busy) return;
  if (!mainWindow?.webContents || mainWindow.webContents.isDestroyed()) return;
  mainWindow.webContents.send('menu:action', { action, ...payload });
}

/**
 * Recording hotkeys that work even when CueTwin is in the background.
 * Keep these recording-only - do not register Space / timeline shortcuts here.
 */
function registerRecordingHotkeys() {
  const bindings = [
    // Same as the in-app Alt+Right toggle (start if idle, stop if live).
    ['Alt+Right', 'toggle-record'],
    // Pause / resume a live screen recording without focusing the app.
    ['Alt+P', 'pause-record'],
  ];
  for (const [accelerator, action] of bindings) {
    try {
      // Reclaim if a previous CueTwin instance left the binding, or if we are
      // re-running after a focus restore.
      try { globalShortcut.unregister(accelerator); } catch {}
      const ok = globalShortcut.register(accelerator, () => sendMenuAction(action));
      if (!ok) console.warn(`[hotkeys] could not register ${accelerator} (another app may own it)`);
    } catch (err) {
      console.warn(`[hotkeys] ${accelerator}:`, err);
    }
  }
}

function buildApplicationMenu(recentProjects = recentProjectsForMenu) {
  const incoming = Array.isArray(recentProjects) ? recentProjects : [];
  recentProjectsForMenu = (typeof projects.sanitizeRecentProjects === 'function'
    ? projects.sanitizeRecentProjects(incoming)
    : incoming.filter((project) => project && typeof project.path === 'string')
  ).slice(0, 8);
  const recentItems = recentProjectsForMenu.length
    ? recentProjectsForMenu.map((project) => ({
        label: project.name || path.basename(project.path),
        toolTip: project.path,
        click: () => sendMenuAction('open-recent', { path: project.path }),
      }))
    : [{ label: 'No recent projects', enabled: false }];

  const template = [
    {
      label: 'File',
      submenu: [
        { label: 'New Project...', accelerator: 'CmdOrCtrl+N', click: () => sendMenuAction('new-project') },
        { label: 'Import Media', accelerator: 'CmdOrCtrl+I', click: () => sendMenuAction('import') },
        { label: 'Open Project...', accelerator: 'CmdOrCtrl+O', click: () => sendMenuAction('open-project') },
        { label: 'Open Recent', submenu: recentItems },
        { type: 'separator' },
        { label: 'Save Project', accelerator: 'CmdOrCtrl+S', click: () => sendMenuAction('save-project') },
        { label: 'Save Project As...', accelerator: 'CmdOrCtrl+Shift+S', click: () => sendMenuAction('save-project-as') },
        { label: 'Project Backups...', click: () => sendMenuAction('project-backups') },
        { type: 'separator' },
        { label: 'Export Project (.CuePack)...', click: () => sendMenuAction('export-project-pack') },
        { label: 'Import Project (.CuePack)...', click: () => sendMenuAction('import-project-pack') },
        { type: 'separator' },
        { label: 'Record Screen...', accelerator: 'CmdOrCtrl+Shift+D', click: () => sendMenuAction('record-screen') },
        { label: 'Record Voiceover...', accelerator: 'CmdOrCtrl+Shift+V', click: () => sendMenuAction('record-voice') },
        { type: 'separator' },
        {
          label: 'Open Project Folder',
          click: () => sendMenuAction('reveal-project'),
        },
        {
          label: 'Choose Projects Folder...',
          click: () => sendMenuAction('choose-projects-root'),
        },
        { type: 'separator' },
        { role: 'quit', label: 'Exit' },
      ],
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'selectAll' },
        { type: 'separator' },
        {
          label: 'Keyboard Shortcuts...',
          click: () => sendMenuAction('keyboard-shortcuts'),
        },
        { type: 'separator' },
        {
          label: 'Settings...',
          accelerator: 'CmdOrCtrl+,',
          click: () => sendMenuAction('open-settings'),
        },
      ],
    },
    { role: 'viewMenu' },
    { role: 'windowMenu' },
    {
      label: 'Help',
      submenu: [
        {
          label: 'Check for Updates...',
          click: async () => {
            const result = await updates.checkNow();
            sendMenuAction('check-for-updates', {
              ready: !!result.ready,
              update: result.update || null,
              message: result.message || (result.ready ? '' : 'CueTwin is up to date'),
            });
          },
        },
        { type: 'separator' },
        { label: 'AI Models...', click: () => sendMenuAction('model-setup') },
        { label: 'Report a Bug...', click: () => sendMenuAction('report-bug') },
        { label: 'Open GitHub Issues', click: () => void openAppLink('issues') },
        { label: 'CueTwin Website', click: () => void openAppLink('website') },
        { type: 'separator' },
        {
          label: 'About CueTwin',
          click: () => {
            dialog.showMessageBox(mainWindow, {
              type: 'info',
              title: 'About CueTwin',
              message: 'CueTwin',
              detail: 'Conversational AI video editor with local voice cloning\nVersion ' + app.getVersion(),
            });
          },
        },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

const {
  createRendererHealth,
  createCrashReloadBudget,
  stuckDialogButtons,
  stuckDialogMessage,
  appendHealthLog,
} = require('./rendererHealth.cjs');
const rendererHealth = createRendererHealth();
const crashReloads = createCrashReloadBudget();
// Set while "Reload editor" kills the renderer itself, so that kill is not
// treated as a crash and reloaded twice.
let manualRendererKill = false;
// Editor renderer memory, sampled every minute, so a crash log says whether it
// was running out of memory.
let rendererMemory = { last: '', peakMiB: 0 };
let rendererMemorySampledAt = 0;
function sampleRendererMemory() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try {
    const pid = mainWindow.webContents.getOSProcessId();
    const metric = app.getAppMetrics().find(m => m.pid === pid);
    if (!metric || !metric.memory) return;
    const mib = Math.round((metric.memory.privateBytes || metric.memory.workingSetSize || 0) / 1024);
    rendererMemory.peakMiB = Math.max(rendererMemory.peakMiB, mib);
    rendererMemory.last = `${mib} MiB at ${new Date().toISOString()}`;
    // Leave a trail while memory is high, so a crash can be tied to what grew.
    if (mib >= 2048) logHealth(`renderer memory ${mib} MiB (peak ${rendererMemory.peakMiB} MiB)`);
  } catch { /* ignore */ }
}
function logHealth(message) {
  appendHealthLog(app.getPath('userData'), message);
}
ipcMain.on('automation:ready', (event) => {
  if (mainWindow && !mainWindow.isDestroyed() && event.sender === mainWindow.webContents) {
    rendererHealth.ready();
    logHealth('editor ready');
  }
});
let healthTimer = null;
let healthDialogOpen = false;
/**
 * Every 5 s: if the editor has been stuck long enough, ask the user with a
 * native dialog (it works while the renderer is hung) and offer the staged
 * update, which otherwise only the renderer's bell can announce.
 */
function startHealthWatch() {
  if (healthTimer || HEADLESS) return;
  healthTimer = setInterval(() => {
    if (Date.now() - rendererMemorySampledAt >= 60000) { rendererMemorySampledAt = Date.now(); sampleRendererMemory(); }
    if (!mainWindow || mainWindow.isDestroyed() || healthDialogOpen || appQuitting || forceQuit) return;
    const state = rendererHealth.evaluate();
    if (!state.shouldPrompt) return;
    let update = null;
    try { const st = updates.status(); if (st && st.ready && st.update) update = st.update; } catch { /* ignore */ }
    const updateReady = !!update && app.isPackaged;
    logHealth(`editor stuck (${state.reason}, ${Math.round(state.forMs / 1000)} s); asking user${updateReady ? `; update ${update.id} ready` : ''}`);
    const buttons = stuckDialogButtons({ updateReady });
    const text = stuckDialogMessage({ reason: state.reason, forMs: state.forMs, updateTitle: updateReady ? (update.title || update.id) : '' });
    healthDialogOpen = true;
    dialog.showMessageBox(mainWindow, { type: 'warning', title: 'CueTwin', buttons, defaultId: 0, cancelId: 0, noLink: true, ...text })
      .then(({ response }) => {
        const choice = buttons[response] || 'Keep waiting';
        logHealth(`user chose: ${choice}`);
        if (!mainWindow || mainWindow.isDestroyed()) return;
        if (choice === 'Reload editor') {
          // A plain reload has to wait for the hung renderer (that is how the
          // old auto-reload wedged). End the renderer first, then load fresh.
          const wcNow = mainWindow.webContents;
          if (typeof wcNow.forcefullyCrashRenderer === 'function') {
            manualRendererKill = true;
            try { wcNow.forcefullyCrashRenderer(); } catch { manualRendererKill = false; }
          }
          wcNow.reloadIgnoringCache();
        } else if (choice === 'Install update & restart') {
          const result = updates.requestRestart();
          if (!result.ok) { dialog.showErrorBox('Could not install update', result.error || 'No pending update is available.'); return; }
          // The editor cannot confirm the close; skip straight to the quit that
          // applies the update (before-quit -> commitRestart -> relaunch).
          pendingCloseDecision = false;
          forceQuit = true;
          app.quit();
        } else {
          rendererHealth.snooze();
        }
      })
      .catch(() => undefined)
      .finally(() => { healthDialogOpen = false; });
  }, 5000);
  healthTimer.unref?.();
}

function createWindow() {
  const icon = getIconPath();
  const winState = loadWindowState();
  mainWindow = new BrowserWindow({
    width: winState.width || 1440,
    height: winState.height || 900,
    x: winState.x,
    y: winState.y,
    minWidth: 1100,
    minHeight: 700,
    title: 'CueTwin',
    backgroundColor: '#0b0f14',
    icon,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      // Remotion waits for audio resume on animation frames. Throttling an
      // occluded editor can stall that wait while its media keeps playing.
      backgroundThrottling: false,
      webSecurity: true,
      sandbox: true,
      // Native red underlines + right-click suggestions in text fields.
      spellcheck: true,
    },
  });
  // Razer Synapse / keypad remaps often arrive as Chromium raw input with
  // Unidentified `key` (or no renderer keydown at all). Forward them so the
  // editor can match CueTwin shortcuts the same way as a normal keyboard.
  mainWindow.webContents.on('before-input-event', (_event, input) => {
    const type = String(input?.type || '');
    if (type !== 'keyDown' && type !== 'rawKeyDown') return;
    if (input.isComposing) return;
    const modifiers = Array.isArray(input.modifiers) ? input.modifiers : [];
    try {
      mainWindow.webContents.send('keyboard:native', {
        type: 'keyDown',
        key: input.key || '',
        code: input.code || '',
        keyCode: Number(input.keyCode) || 0,
        repeat: !!input.isAutoRepeat,
        ctrlKey: !!input.control || modifiers.includes('control') || modifiers.includes('ctrl'),
        altKey: !!input.alt || modifiers.includes('alt'),
        shiftKey: !!input.shift || modifiers.includes('shift'),
        metaKey: !!input.meta || modifiers.includes('meta') || modifiers.includes('command') || modifiers.includes('cmd'),
        isKeypad: modifiers.includes('iskeypad'),
      });
    } catch {
      /* window tearing down */
    }
  });
  lockRendererNavigation(mainWindow.webContents,
    isDev ? DEV_URL : pathToFileURL(path.join(__dirname, '..', 'dist', 'index.html')).href,
    url => shell.openExternal(url));
  try {
    mainWindow.webContents.setVisualZoomLevelLimits(1, 1);
  } catch (err) {
    console.warn('[CueTwin] Could not lock visual zoom:', err && err.message);
  }

  try {
    mainWindow.webContents.session.setSpellCheckerLanguages(['en-US', 'en-GB']);
  } catch (err) {
    console.warn('[CueTwin] setSpellCheckerLanguages failed:', err && err.message);
  }

  // Right-click on red spell underlines: offer dictionary suggestions.
  mainWindow.webContents.on('context-menu', async (_event, params) => {
    const items = [];
    // Inside a voice script box (ScriptEditor): Add pause at the caret.
    let scriptEditor = false;
    if (params.isEditable) {
      const x = Math.round(Number(params.x) || 0);
      const y = Math.round(Number(params.y) || 0);
      try {
        scriptEditor = await mainWindow.webContents.executeJavaScript(
          `!!(document.elementFromPoint(${x}, ${y})?.closest?.('[data-script-editor]'))`,
          true,
        );
      } catch {
        scriptEditor = false;
      }
    }
    if (scriptEditor) {
      items.push({
        label: 'Add pause',
        submenu: [0.5, 1, 1.5, 2].map((seconds) => ({
          label: `${seconds} s`,
          click: () => {
            if (!mainWindow || mainWindow.webContents.isDestroyed()) return;
            mainWindow.webContents.send('menu:action', { action: 'script-add-pause', seconds });
          },
        })),
      });
      items.push({ type: 'separator' });
    }
    if (params.misspelledWord) {
      for (const suggestion of params.dictionarySuggestions || []) {
        items.push({
          label: suggestion,
          click: () => {
            try {
              mainWindow.webContents.replaceMisspelling(suggestion);
            } catch (err) {
              console.warn('[CueTwin] replaceMisspelling failed:', err && err.message);
            }
          },
        });
      }
      if ((params.dictionarySuggestions || []).length) {
        items.push({ type: 'separator' });
      }
      items.push({
        label: 'Add to dictionary',
        click: () => {
          try {
            mainWindow.webContents.session.addWordToSpellCheckerDictionary(params.misspelledWord);
          } catch (err) {
            console.warn('[CueTwin] addWordToSpellCheckerDictionary failed:', err && err.message);
          }
        },
      });
      items.push({ type: 'separator' });
    }
    if (params.isEditable) {
      items.push(
        { role: 'cut', enabled: params.editFlags?.canCut !== false },
        { role: 'copy', enabled: params.editFlags?.canCopy !== false },
        { role: 'paste', enabled: params.editFlags?.canPaste !== false },
        { role: 'selectAll', enabled: params.editFlags?.canSelectAll !== false },
      );
    } else if (params.selectionText) {
      items.push({ role: 'copy' });
    }
    if (!items.length) return;
    try {
      Menu.buildFromTemplate(items).popup({ window: mainWindow });
    } catch (err) {
      console.warn('[CueTwin] spell context menu failed:', err && err.message);
    }
  });

  // Always open maximized (owner request): occupy the whole screen on launch.
  // Persist maximized/bounds so the preference survives restarts.
  mainWindow.once('ready-to-show', () => {
    if (HEADLESS) return;
    try {
      mainWindow.maximize();
    } catch (err) {
      console.warn('[CueTwin] maximize failed:', err && err.message);
    }
    mainWindow.show();
    saveWindowState();
    if (isDev && (process.env.CUETWIN_DEVTOOLS === '1' || process.env.DOPPELCUT_DEVTOOLS === '1')) {
      mainWindow.webContents.openDevTools({ mode: 'detach' });
    }
  });
  mainWindow.on('maximize', saveWindowState);
  mainWindow.on('unmaximize', saveWindowState);
  mainWindow.on('resize', saveWindowState);
  mainWindow.on('move', saveWindowState);
  // Synapse multimedia bindings arrive as Windows app commands, not keydown.
  mainWindow.on('app-command', (_event, command) => {
    if (!mainWindow?.isFocused()) return;
    const action = { 'media-play-pause': 'media-toggle', 'media-play': 'media-play', 'media-pause': 'media-pause', 'media-stop': 'media-pause' }[command];
    if (action) sendMenuAction(action);
  });

  const loadRenderer = () => isDev
    ? mainWindow.loadURL(DEV_URL)
    : mainWindow.loadFile(path.join(__dirname, '..', 'dist', 'index.html'));
  let mainFrameLoadTimer = null;
  let mainFrameRecoveries = 0;
  const clearMainFrameLoadTimer = () => {
    if (mainFrameLoadTimer) clearTimeout(mainFrameLoadTimer);
    mainFrameLoadTimer = null;
  };
  mainWindow.webContents.on('did-start-loading', () => {
    clearMainFrameLoadTimer();
    mainFrameLoadTimer = setTimeout(() => {
      mainFrameLoadTimer = null;
      if (!mainWindow || mainWindow.isDestroyed() || !mainWindow.webContents.isLoadingMainFrame()) return;
      console.warn(`[CueTwin] main frame load exceeded 30 seconds; recovery ${mainFrameRecoveries + 1}/2`);
      try { mainWindow.webContents.stop(); } catch { /* ignore */ }
      if (mainFrameRecoveries >= 2) return;
      mainFrameRecoveries += 1;
      void loadRenderer().catch((err) => console.warn('[CueTwin] main frame recovery failed:', err && err.message));
    }, 30000);
  });
  mainWindow.webContents.on('did-finish-load', () => {
    clearMainFrameLoadTimer();
    mainFrameRecoveries = 0;
  });
  mainWindow.webContents.on('did-fail-load', (_e, code, desc, url, isMainFrame) => {
    if (isMainFrame) clearMainFrameLoadTimer();
    if (isDev && url && url.startsWith(DEV_URL)) {
      console.error(`[CueTwin] Could not load ${DEV_URL} (${code} ${desc}). Is \`npm run dev\` running?`);
    }
  });
  void loadRenderer();

  mainWindow.on('close', (e) => {
    if (forceQuit || appQuitting) return;
    e.preventDefault();
    if (pendingCloseDecision) return;
    pendingCloseDecision = true;
    if (mainWindow?.webContents && !mainWindow.webContents.isDestroyed()) {
      mainWindow.webContents.send('app:close-request');
      // If the renderer is blank/crashed it never confirms; don't trap Exit forever.
      setTimeout(() => {
        if (!pendingCloseDecision || forceQuit || appQuitting) return;
        if (updates.restartRequested() && !rendererHealth.isStuck()) return;
        console.warn('[CueTwin] close-request timed out; forcing quit');
        pendingCloseDecision = false;
        forceQuit = true;
        void flushEditorWrites()
          .catch(() => undefined)
          .finally(() => app.quit());
      }, 4000);
    } else {
      pendingCloseDecision = false;
      forceQuit = true;
      void flushEditorWrites()
        .catch(() => undefined)
        .finally(() => app.quit());
    }
  });

  mainWindow.on('closed', () => {
    clearMainFrameLoadTimer();
    mainWindow = null;
    // Hidden background editors must not keep the app alive without its window.
    automationWorkerPool?.closeAll();
  });

  // Renderer crash / kill while recording: flush open .part files so the next
  // launch can recover them. Force-quit also runs flushAll in before-quit.
  mainWindow.webContents.on('render-process-gone', (_event, details) => {
    console.error('[capture] render-process-gone', details && details.reason, details && details.exitCode);
    void capture.flushAll().catch(() => undefined);
  });

  // Editor health (hang of 2026-09-25): never auto-reload a stalled editor -
  // the old 8 s reloadIgnoringCache threw away live edits and, on a starved
  // PC, left a page that never finished booting (and so never showed the
  // update bell). Log every transition; after a sustained stall ask natively.
  const health = rendererHealth;
  const wc = mainWindow.webContents;
  mainLog.attachRendererConsole(wc, 'renderer');
  wc.on('unresponsive', () => {
    health.unresponsive();
    logHealth(`renderer unresponsive (live recordings ${capture.liveCount()})`);
    console.warn('[capture] renderer unresponsive; live recordings =', capture.liveCount());
    try {
      wc.executeJavaScript(
        `(() => { const r = document.getElementById('root'); if (r) { r.inert = false; r.removeAttribute('data-automation-lock'); } document.querySelectorAll('[data-automation-lock]').forEach(el => { if (el.id !== 'root') el.remove(); }); return true; })()`,
        true,
      ).catch(() => undefined);
    } catch { /* ignore */ }
  });
  wc.on('responsive', () => {
    health.responsive();
    logHealth('renderer responsive again');
  });
  wc.on('did-start-loading', () => { health.startLoading(); logHealth('main frame load started'); });
  wc.on('did-finish-load', () => logHealth('main frame load finished'));
  wc.on('render-process-gone', (_event, details) => {
    health.gone();
    const reason = details && details.reason;
    logHealth(`render-process-gone ${reason} ${details && details.exitCode}; renderer memory last ${rendererMemory.last || 'n/a'}, peak ${rendererMemory.peakMiB} MiB; dumps in ${app.getPath('crashDumps')}`);
    rendererMemory = { last: '', peakMiB: 0 };
    if (manualRendererKill) { manualRendererKill = false; return; }
    if (reason === 'clean-exit' || appQuitting || forceQuit) return;
    // The page is gone either way; reloading now beats a black window. The
    // project reopens from its autosave. A crash loop falls back to the prompt.
    if (!crashReloads.take()) { logHealth('crash reload budget spent; waiting for the user'); return; }
    logHealth('reloading editor after crash');
    setTimeout(() => {
      if (!mainWindow || mainWindow.isDestroyed() || appQuitting || forceQuit) return;
      void loadRenderer().catch((err) => logHealth(`reload after crash failed: ${err && err.message}`));
    }, 1000);
  });
  startHealthWatch();

}

function promoteFromHeadless() {
  if (!HEADLESS) return;
  HEADLESS = false;
  try {
    if (!mainWindow || mainWindow.isDestroyed()) {
      createWindow();
    } else {
      try { mainWindow.maximize(); } catch { /* best effort */ }
      mainWindow.show();
      mainWindow.focus();
      saveWindowState();
    }
    startHealthWatch();
    registerRecordingHotkeys();
    releaseFeed.start();
  } catch (err) {
    console.error('[CueTwin] promote from headless failed:', err && err.message);
  }
}

// A project path in argv is only read at startup (app:bootstrapProject), so a
// second launch just brings the running editor forward.
if (SINGLE_INSTANCE) {
  app.on('second-instance', (_event, argv) => {
    const wantsWindow = !(Array.isArray(argv) && argv.includes('--cuetwin-headless'));
    // A windowless (headless) instance holds the single-instance lock, so a
    // normal launch from the taskbar used to hit it and do nothing at all
    // (2026-12-05). A launch that wants a window turns it into the real editor.
    if (HEADLESS && wantsWindow) {
      console.log('[CueTwin] Normal launch while headless; opening the editor window.');
      promoteFromHeadless();
      return;
    }
    console.log('[CueTwin] Second launch ignored; focusing the running editor.');
    if (HEADLESS) return;
    // The window is gone but the process lived on (hidden workers): bring the
    // editor back instead of silently ignoring the click.
    if (!mainWindow || mainWindow.isDestroyed()) {
      console.log('[CueTwin] No editor window; creating one.');
      try { createWindow(); } catch (err) { console.error('[CueTwin] could not create the editor window:', err && err.message); }
      return;
    }
    if (mainWindow.isMinimized()) mainWindow.restore();
    if (!mainWindow.isVisible()) mainWindow.show();
    mainWindow.focus();
  });
}

app.whenReady().then(() => {
  if (INSTALLER_MODE) {
    require('./updateInstaller.cjs').startInstaller();
    return;
  }
  scheduleDailyCacheClean();
  // Finish any pending-delete folders from older CueTwin builds; keep live cache.
  clearPreviewCacheSafe('startup');

  // Park models / voice-runtime / preview cache on A:\\CueTwin when available.
  try {
    const root = dataRoot.ensureDataRoot();
    process.env.OLLAMA_MODELS = dataRoot.ollamaModelsDir(root);
    process.env.CUETWIN_DATA_ROOT = root;
    process.env.CUETWIN_VOICE_ROOT = dataRoot.voiceRuntimeDir(root);
    console.log('[CueTwin] Data root:', root);
  } catch (err) {
    console.warn('[CueTwin] Data root setup failed:', err?.message || err);
  }

  if (OVERLAY_RENDER) {
    const jobFile = process.argv[process.argv.indexOf('--cuetwin-overlay-render') + 1];
    require('./overlayRender.cjs').runOverlayChild(jobFile).catch((err) => {
      console.error('[overlay-render]', err && err.message);
      app.exit(2);
    });
    return;
  }
  if (VOICE_WORKER || EXPORT_WORKER) {
    const tasks = [];
    if (VOICE_WORKER) {
      voiceJobs.configure({
        authorizeRequest: payload => getVoiceAccess().requireRequest(payload),
        beforeSpeech: prepareBuiltinForSpeech,
        getLiveProjectPath: () => '',
        getEditorAlive: () => false,
      });
      tasks.push(voiceJobs.runUntilIdle());
    }
    if (EXPORT_WORKER) {
      tasks.push(exportJobs.runUntilIdle({ background: true }));
    }
    Promise.all(tasks)
      .catch((err) => console.error('[background-worker]', err && err.message))
      .finally(() => app.quit());
    return;
  }

  const mediaProtocol = (request, callback) => {
    const url = request.url.replace('media://', '');
    try {
      callback({ path: decodeURIComponent(url) });
    } catch (e) {
      callback({ error: -2 });
    }
  };
  protocol.registerFileProtocol('media', mediaProtocol);

  voiceJobs.configure({
    authorizeRequest: payload => getVoiceAccess().requireRequest(payload),
    beforeSpeech: prepareBuiltinForSpeech,
    getLiveProjectPath: () => {
      try { return projects.getOpenTabsSession().activePath || ''; }
      catch { return ''; }
    },
    getEditorAlive: () => !!(mainWindow && !mainWindow.isDestroyed() && !forceQuit && !appQuitting),
  });
  buildApplicationMenu();
  // Automation commands aimed at a project that is not in front run in a hidden
  // background editor of their own, so they never switch, lock or wait on the
  // user's window.
  const rendererIndex = path.join(__dirname, '..', 'dist', 'index.html');
  automationWorkerPool = require('./automationWorkers.cjs').createWorkerPool({
    BrowserWindow, session, ipcMain,
    preload: path.join(__dirname, 'preload.cjs'),
    loadWorker: win => (isDev ? win.loadURL(`${DEV_URL}#automation-worker`) : win.loadFile(rendererIndex, { hash: 'automation-worker' })),
    prepareSession: ses => ses.protocol.registerFileProtocol('media', mediaProtocol),
    secureWindow: win => lockRendererNavigation(win.webContents,
      isDev ? DEV_URL : pathToFileURL(rendererIndex).href,
      () => {}),
    getEditorStorage: async () => {
      if (!mainWindow || mainWindow.isDestroyed()) return {};
      return mainWindow.webContents.mainFrame.executeJavaScript(
        '(() => { const o = {}; for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); if (k) o[k] = localStorage.getItem(k); } return o; })()',
        true,
      );
    },
    onSaved: projectPath => {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('automation:project-saved', { path: projectPath });
    },
  });
  ipcMain.handle('automation:handoff', (_event, projectPath) => {
    if (typeof projectPath !== 'string' || !projectPath) return { ok: true, held: false };
    return automationWorkerPool.handoff(projectPath);
  });
  // The editor window takes back a timeline of its own project that a hidden
  // editor was working on (the user opened it, or is leaving the project).
  ipcMain.handle('automation:sectionRelease', (event, projectPath) => {
    if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) return { ok: false, held: false };
    if (typeof projectPath !== 'string' || !projectPath) return { ok: true, held: false };
    return automationWorkerPool.releaseShadow(projectPath);
  });
  const automationPromise = require('./automation.cjs').attachAutomation({
    app, ipcMain, getWindow: () => mainWindow,
    workers: automationWorkerPool,
    frontProjectFallback: () => projects.getOpenTabsSession().activePath || '',
  });
  createWindow();
  void voiceJobs.runUntilIdle().catch((err) => console.error('[voice-jobs]', err && err.message));
  void exportJobs.runUntilIdle().catch((err) => console.error('[export-jobs]', err && err.message));
  automationPromise
    .then(server => { automationServer = server; })
    .catch(error => console.error('[automation]', error.message));
  if (!HEADLESS) {
    registerRecordingHotkeys();
    app.on('browser-window-focus', () => {
      if (!HEADLESS) registerRecordingHotkeys();
    });
  }
  updates.watch();
  if (!HEADLESS && !INSTALLER_MODE && !VOICE_WORKER && !EXPORT_WORKER && !OVERLAY_RENDER) releaseFeed.start();

  // Push every engine state change to whatever windows exist, so a renderer
  // that mounts mid-load still learns the current status.
  voiceClone.onState((s) => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send('voice:state', s);
    }
  });

  // Bring the voice backend up immediately so the Voice picker can list clones
  // without waiting for Generate. The GPU model loads once the window can
  // paint, so the first take is not a cold start.
  if (!HEADLESS) {
    void voiceClone.ensureBackend().catch((err) => console.error('[voice] backend', err && err.message));
    const bootVoice = () => {
      try { voiceClone.warmUp(); }
      catch (err) { console.error('[voice] warmup', err && err.message); }
    };
    if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.isVisible()) {
      mainWindow.once('ready-to-show', () => setTimeout(bootVoice, 400));
    } else {
      setTimeout(bootVoice, 400);
    }
  }

  // Start the transcription worker in the background so the first chat
  // dictation does not pay the faster-whisper import (50-73 s measured on a
  // busy machine). Process only - the model loads when the mic opens.
  if (!HEADLESS && !INSTALLER_MODE && !VOICE_WORKER && !EXPORT_WORKER && !OVERLAY_RENDER) {
    const t = setTimeout(() => {
      void media.warmTranscriber({ processOnly: true }).catch(() => {});
    }, 30000);
    t.unref?.();
  }

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('will-quit', () => {
  try { require('./asrWorker.cjs').stopSharedWorker(); } catch { /* never started */ }
  builtinRuntime?.stop();
  automationServer?.close();
  smartMusicService?.stop();
  globalShortcut.unregisterAll();
});


// Orphan folders from older builds always go. The live cache only goes when
// the user has asked for it in Settings - otherwise scrub JPEGs and playback
// proxies must survive restarts, because rebuilding them costs minutes.
app.on('before-quit', () => {
  if (INSTALLER_MODE) return;
  clearPreviewCacheSafe('quit');
  try {
    const result = previewCacheStore.clearOnExitIfEnabled();
    if (result?.removed) {
      console.log(`[CueTwin] Preview cache cleared on exit: ${result.removed} files, ${(result.bytes / 1e9).toFixed(2)} GB`);
    }
  } catch (err) {
    console.warn('[CueTwin] Preview cache clear-on-exit failed:', err?.message || err);
  }
});

app.on('before-quit', (event) => {
  if (INSTALLER_MODE || VOICE_WORKER || EXPORT_WORKER || OVERLAY_RENDER) return;
  if (appQuitting) return;

  // First pass: ask the renderer about unsaved work unless we already confirmed.
  if (!forceQuit) {
    event.preventDefault();
    if (pendingCloseDecision) return;
    pendingCloseDecision = true;
    if (mainWindow?.webContents && !mainWindow.webContents.isDestroyed()) {
      mainWindow.webContents.send('app:close-request');
      setTimeout(() => {
        if (!pendingCloseDecision || forceQuit || appQuitting) return;
        if (updates.restartRequested() && !rendererHealth.isStuck()) return;
        console.warn('[CueTwin] before-quit close-request timed out; forcing quit');
        pendingCloseDecision = false;
        forceQuit = true;
        void flushEditorWrites()
          .catch(() => undefined)
          .finally(() => app.quit());
      }, 4000);
    } else {
      pendingCloseDecision = false;
      forceQuit = true;
      void flushEditorWrites()
        .catch(() => undefined)
        .finally(() => app.quit());
    }
    return;
  }

  event.preventDefault();
  try {
    const result = updates.commitRestart();
    if (!result.ok) throw new Error(result.error || 'Could not prepare the update.');
  } catch (error) {
    forceQuit = false;
    updates.cancelRestart();
    dialog.showErrorBox('Could not install update', error instanceof Error ? error.message : String(error));
    return;
  }
  appQuitting = true;
  try { exportJobs.handoff(); } catch (err) {
    console.error('[export-jobs] handoff failed', err && err.message);
  }
  const keepVoice = voiceJobs.hasUnfinished();
  const keepExport = exportJobs.hasUnfinished();
  if (keepVoice) voiceJobs.spawnWorker();
  if (keepExport) exportJobs.spawnWorker();
  void flushEditorWrites()
    .catch(() => undefined)
    .then(() => voiceClone.shutdown({ keepEngines: keepVoice }))
    .finally(() => app.quit());
});

ipcMain.on('app:confirm-close', () => {
  pendingCloseDecision = false;
  forceQuit = true;
  app.quit();
});

ipcMain.on('app:cancel-close', () => {
  pendingCloseDecision = false;
  updates.cancelRestart();
});

app.on('window-all-closed', () => {
  if (VOICE_WORKER || EXPORT_WORKER || INSTALLER_MODE || OVERLAY_RENDER) return;
  if (process.platform !== 'darwin') app.quit();
});

ipcMain.on('menu:updateRecentProjects', (_event, list) => {
  buildApplicationMenu(list);
  try {
    if (Array.isArray(list)) projects.setRecentProjects(list);
  } catch (err) {
    console.error('[recent] persist failed:', err && err.message);
  }
});

ipcMain.handle('projects:listRecent', () => {
  try {
    return { ok: true, projects: projects.listRecentProjectsMerged() };
  } catch (err) {
    return { ok: false, error: String(err && err.message || err), projects: [] };
  }
});

ipcMain.handle('projects:rememberRecent', (_event, payload) => {
  try {
    const next = projects.rememberRecentProject(payload && payload.path, payload && payload.name);
    buildApplicationMenu(next);
    return { ok: true, projects: next };
  } catch (err) {
    return { ok: false, error: String(err && err.message || err), projects: [] };
  }
});

ipcMain.handle('chat:loadHistory', () => require('./chatHistory.cjs').read(app.getPath('userData')));
ipcMain.handle('chat:saveHistory', (_event, history) => require('./chatHistory.cjs').write(app.getPath('userData'), history));

ipcMain.handle('projects:getOpenTabs', () => {
  try {
    return { ok: true, session: projects.getOpenTabsSession() };
  } catch (err) {
    return { ok: false, error: String(err && err.message || err), session: { version: 1, tabs: [], activePath: '', savedAt: 0 } };
  }
});

ipcMain.handle('projects:setOpenTabs', (_event, payload) => {
  try {
    const session = projects.setOpenTabsSession(payload || {});
    return { ok: true, session };
  } catch (err) {
    return { ok: false, error: String(err && err.message || err) };
  }
});

ipcMain.handle('projects:getWorkspaces', () => {
  try {
    return { ok: true, session: projects.getWorkspacesSession() };
  } catch (err) {
    return { ok: false, error: String(err && err.message || err), session: null };
  }
});

ipcMain.handle('projects:setWorkspaces', (_event, payload) => {
  try {
    return { ok: true, session: projects.setWorkspacesSession(payload || {}) };
  } catch (err) {
    return { ok: false, error: String(err && err.message || err) };
  }
});

ipcMain.handle('claude:listModels', async (_event, options) => {
  try {
    return { ok: true, ...await agents.listClaudeModels(options || {}) };
  } catch (err) {
    return { ok: false, models: [], source: 'fallback', error: String(err.message || err) };
  }
});

ipcMain.handle('openai:listModels', () => {
  try {
    return { ok: true, ...(require('./agents.cjs').listOpenAIModels ? require('./agents.cjs').listOpenAIModels() : { models: [], source: 'none', signedIn: false }) };
  } catch (err) {
    return { ok: false, error: String(err && err.message || err), models: [], source: 'none', signedIn: false };
  }
});

const VIDEO_EXTS = new Set(['.mp4', '.mov', '.mkv', '.webm', '.m4v', '.avi', '.wmv', '.mpg', '.mpeg']);

function asMediaEntry(filePath) {
  return {
    path: filePath,
    name: path.basename(filePath),
    url: pathToFileURL(filePath).href,
    ext: path.extname(filePath).toLowerCase(),
    voiceGeneration: require('./voiceScripts.cjs').readScriptManifest(filePath),
  };
}

function listVideosRecursive(dir, max = 400) {
  const out = [];
  const walk = (current) => {
    if (out.length >= max) return;
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (out.length >= max) return;
      if (entry.name.startsWith('.')) continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (/^(node_modules|__pycache__|\.git)$/i.test(entry.name)) continue;
        walk(full);
      } else if (VIDEO_EXTS.has(path.extname(entry.name).toLowerCase())) {
        out.push(asMediaEntry(full));
      }
    }
  };
  walk(dir);
  return out;
}

ipcMain.handle('dialog:openMedia', async (_event, filters) => {
  const result = await dialog.showOpenDialog(mainWindow, {
    properties: ['openFile', 'multiSelections'],
    filters: filters || [
      { name: 'Media', extensions: ['mp4', 'webm', 'mov', 'mkv', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'mp3', 'wav', 'aac', 'm4a', 'ogg'] },
      { name: 'Video', extensions: ['mp4', 'webm', 'mov', 'mkv'] },
      { name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp'] },
      { name: 'Audio', extensions: ['mp3', 'wav', 'aac', 'm4a', 'ogg'] },
    ],
  });
  if (result.canceled) return [];
  return result.filePaths.map(asMediaEntry);
});

ipcMain.handle('dialog:openFolder', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    properties: ['openDirectory'],
  });
  if (result.canceled || !result.filePaths[0]) return [];
  return listVideosRecursive(result.filePaths[0]);
});

ipcMain.handle('fs:listVideos', async (_event, dirPath) => {
  if (!dirPath || typeof dirPath !== 'string') return [];
  try {
    const stat = fs.statSync(dirPath);
    if (stat.isDirectory()) return listVideosRecursive(dirPath);
    if (stat.isFile() && VIDEO_EXTS.has(path.extname(dirPath).toLowerCase())) {
      return [asMediaEntry(dirPath)];
    }
  } catch {
    return [];
  }
  return [];
});

ipcMain.handle('dialog:saveExport', async (_event, opts) => {
  const options = typeof opts === 'string' || opts == null ? { defaultName: opts } : opts;
  const format = String(options.format || path.extname(options.defaultPath || options.defaultName || 'x.mp4').slice(1) || 'mp4')
    .replace(/^\./, '')
    .toLowerCase();
  const ext = format === 'webm' || format === 'mov' ? format : 'mp4';
  let defaultPath = options.defaultPath;
  if (!defaultPath || !path.isAbsolute(defaultPath)) {
    defaultPath = projects.suggestedExportFile(options.projectPath, ext, options.fileName || options.defaultName);
    if (options.defaultName && !path.isAbsolute(options.defaultName)) {
      defaultPath = path.join(path.dirname(defaultPath), options.defaultName.replace(/\.[^./\\]+$/, '') + `.${ext}`);
    }
  }
  await new Promise((resolve) => setImmediate(resolve));
  const parent = mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined;
  const result = await dialog.showSaveDialog(parent, {
    title: 'Export video',
    defaultPath,
    filters: [{ name: `${ext.toUpperCase()} video`, extensions: [ext] }],
    properties: ['createDirectory', 'showOverwriteConfirmation', 'dontAddToRecent'],
  });
  if (result.canceled || !result.filePath) return null;
  return result.filePath;
});

/** Auto captions: save the timeline's captions as SubRip or WebVTT. */
ipcMain.handle('captions:save', async (_event, payload) => {
  try {
    const format = payload?.format === 'vtt' ? 'vtt' : 'srt';
    const content = typeof payload?.content === 'string' ? payload.content : '';
    if (!content.trim()) return { ok: false, error: 'There are no captions to save.' };
    if (content.length > 20 * 1024 * 1024) return { ok: false, error: 'Caption file is too large.' };
    let defaultPath;
    try {
      const suggested = projects.suggestedExportFile(payload?.projectPath, format, payload?.defaultName);
      defaultPath = suggested.replace(/\.[^./\\]+$/, `.${format}`);
    } catch {
      defaultPath = `captions.${format}`;
    }
    const parent = mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined;
    const result = await dialog.showSaveDialog(parent, {
      title: 'Save captions',
      defaultPath,
      filters: [{ name: format === 'vtt' ? 'WebVTT captions' : 'SubRip captions', extensions: [format] }],
      properties: ['createDirectory', 'showOverwriteConfirmation', 'dontAddToRecent'],
    });
    if (result.canceled || !result.filePath) return { ok: false, cancelled: true };
    // UTF-8 with BOM for .srt: older players guess the code page without it.
    const body = format === 'srt' ? `\ufeff${content}` : content;
    await fs.promises.writeFile(result.filePath, body.replace(/\r?\n/g, '\r\n'), 'utf8');
    return { ok: true, path: result.filePath };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('dialog:suggestExport', (_event, payload) => {
  try {
    const full = projects.suggestedExportFile(
      payload?.projectPath,
      payload?.format || 'mp4',
      payload?.fileName || payload?.timelineName,
    );
    return {
      ok: true,
      path: full,
      folder: path.dirname(full),
      fileName: path.basename(full).replace(/\.[^.]+$/, ''),
      projectName: payload?.projectPath
        ? path.basename(path.dirname(payload.projectPath))
        : undefined,
    };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('dialog:saveProject', async (_event, defaultName) => {
  const result = await dialog.showSaveDialog(mainWindow, {
    defaultPath: defaultName || 'project.cuetwin.json',
    filters: [{ name: 'CueTwin Project', extensions: ['cuetwin.json', 'doppelcut.json', 'luminacut.json', 'json'] }],
  });
  if (result.canceled || !result.filePath) return null;
  return result.filePath;
});

/**
 * Save a generated voice take as MP3.
 *
 * The local engine hands back WAV; ElevenLabs may return WAV or MP3. Preserve
 * matching formats and transcode only when the chosen export type differs.
 */
ipcMain.handle('voice:exportMp3', async (_event, { sourceUrl, defaultName }) => {
  try { await getLicenseService().requireAudioExport(); } catch (error) { return { ok: false, error: error.message }; }
  try {
    const result = await dialog.showSaveDialog(mainWindow, {
      defaultPath: defaultName || 'voiceover.mp3',
      filters: [
        { name: 'MP3 Audio', extensions: ['mp3'] },
        { name: 'WAV Audio', extensions: ['wav'] },
      ],
    });
    if (result.canceled || !result.filePath) return { ok: false, cancelled: true };

    const res = await fetch(sourceUrl);
    if (!res.ok) return { ok: false, error: `Could not read the take (${res.status}).` };
    const audio = Buffer.from(await res.arrayBuffer());
    const isWav = audio.toString('ascii', 0, 4) === 'RIFF' && audio.toString('ascii', 8, 12) === 'WAVE';
    const wantsWav = result.filePath.toLowerCase().endsWith('.wav');

    // ElevenLabs can return MP3 or WAV; keep the requested file type honest.
    if (isWav === wantsWav) {
      fs.writeFileSync(result.filePath, audio);
      return { ok: true, path: result.filePath };
    }

    const bin = await media.ffmpegPath();
    if (!bin) return { ok: false, error: 'ffmpeg not found, so audio conversion is unavailable.' };

    const tmp = path.join(app.getPath('temp'), `cuetwin-vo-${Date.now()}-${crypto.randomUUID()}${isWav ? '.wav' : '.mp3'}`);
    fs.writeFileSync(tmp, audio);
    try {
      await new Promise((resolve, reject) => {
        const proc = spawn(bin, [
          '-hide_banner', '-nostats', '-nostdin', '-y',
          '-i', tmp,
          ...(wantsWav ? ['-codec:a', 'pcm_s16le'] : ['-codec:a', 'libmp3lame', '-b:a', '192k', '-ac', '1']),
          result.filePath,
        ], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
        let err = '';
        // A voice-over MP3 encode takes seconds; never leave a stuck ffmpeg behind.
        const killTimer = setTimeout(() => { try { proc.kill(); } catch { /* gone */ } }, 5 * 60 * 1000);
        proc.stderr.on('data', (d) => { err = (err + d.toString()).slice(-4000); });
        proc.on('error', (e) => { clearTimeout(killTimer); reject(e); });
        proc.on('close', (code) => { clearTimeout(killTimer); code === 0 ? resolve() : reject(new Error(err.slice(-400) || `ffmpeg exited ${code}`)); });
      });
    } finally {
      try { fs.unlinkSync(tmp); } catch { /* best effort */ }
    }
    return { ok: true, path: result.filePath };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('fs:writeFile', async (_event, filePath, dataBase64, options) => {
  try {
    const buffer = Buffer.from(dataBase64, 'base64');
    return await writeGuardedFileAsync(filePath, buffer, {
      dropSequenceIds: Array.isArray(options?.dropSequenceIds)
        ? options.dropSequenceIds.filter((id) => typeof id === 'string').slice(0, 1000)
        : [],
      replace: options?.replace === true,
    });
  } catch (err) {
    return { ok: false, error: err.message || 'Could not write the file.' };
  }
});

function autosaveBackupPath() {
  return path.join(app.getPath('userData'), 'autosave', 'project-backup.json');
}

function flushEditorWrites() {
  return Promise.all([capture.flushAll(), flushGuardedWrites()]);
}

ipcMain.on('project:writeBackup', async (_event, json) => {
  if (typeof json !== 'string' || !json) return;
  try {
    const target = autosaveBackupPath();
    await writeGuardedFileAsync(target, Buffer.from(json, 'utf8'), { ensureParent: true });
  } catch {
    // Renderer localStorage remains the fallback autosave.
  }
});

ipcMain.handle('project:readBackup', async () => {
  try {
    const target = autosaveBackupPath();
    await flushGuardedWrites();
    return { ok: true, data: await fs.promises.readFile(target, 'utf8') };
  } catch {
    return { ok: false };
  }
});

/**
 * Timestamped backup history, distinct from the single-slot crash-recovery
 * file above. That file only ever holds the *latest* state, so it protects
 * against a crash but not against "I want the project as it was 20 minutes
 * ago" - this is the undo-a-session-of-mistakes net, written periodically
 * from the renderer rather than on every edit.
 */
const BACKUP_HISTORY_LIMIT = 100; // ~8 hours at the renderer's 5-minute cadence

function backupHistoryDir() {
  return path.join(app.getPath('userData'), 'autosave', 'history');
}

/** Reject anything that is not a bare filename this folder itself produced. */
function isSafeBackupFilename(name) {
  return typeof name === 'string' && /^backup-\d+\.json$/.test(name);
}

ipcMain.handle('project:writeTimestampedBackup', async (_event, json) => {
  if (typeof json !== 'string' || !json) return { ok: false, error: 'Nothing to back up.' };
  try {
    const dir = backupHistoryDir();
    fs.mkdirSync(dir, { recursive: true });
    const file = `backup-${Date.now()}.json`;
    fs.writeFileSync(path.join(dir, file), json, 'utf8');

    const files = fs.readdirSync(dir).filter(isSafeBackupFilename).sort();
    const excess = files.length - BACKUP_HISTORY_LIMIT;
    for (let i = 0; i < excess; i++) {
      try {
        fs.unlinkSync(path.join(dir, files[i]));
      } catch {
        // A backup that resists deletion just ages out of the next listing's window.
      }
    }
    return { ok: true, file };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('project:listBackups', async () => {
  try {
    const dir = backupHistoryDir();
    if (!fs.existsSync(dir)) return { ok: true, backups: [] };
    const backups = fs
      .readdirSync(dir)
      .filter(isSafeBackupFilename)
      .map((file) => ({ file, savedAt: Number(file.slice('backup-'.length, -'.json'.length)) }))
      .sort((a, b) => b.savedAt - a.savedAt);
    return { ok: true, backups };
  } catch (err) {
    return { ok: false, error: err.message, backups: [] };
  }
});

ipcMain.handle('project:readBackupFile', async (_event, file) => {
  if (!isSafeBackupFilename(file)) return { ok: false, error: 'Invalid backup file.' };
  try {
    const target = path.join(backupHistoryDir(), file);
    if (!fs.existsSync(target)) return { ok: false, error: 'That backup no longer exists.' };
    return { ok: true, data: fs.readFileSync(target, 'utf8') };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('app:getInfo', async () => ({
  name: 'CueTwin',
  version: app.getVersion(),
  platform: process.platform,
}));

ipcMain.handle('app:updateStatus', () => updates.status());
function readStatusIsLocal() {
  return require('./appUpdate.cjs').readStatus(app.getPath('userData'), app.isPackaged).ready;
}
ipcMain.handle('app:checkForUpdate', () => updates.checkNow());
ipcMain.handle('app:installUpdate', () => {
  // Voice jobs hand off to a background worker on quit. Blocking Install here
  // made the button look dead whenever a regenerate was stuck queued.
  if (exportJobs.hasUnfinished()) {
    return { ok: false, error: 'Wait for the export to finish, then install. The update will also apply when you close CueTwin.' };
  }
  // The release installer replaces the whole app folder, which would end a
  // voice job handed off to a background worker; the asar swap does not.
  if (!readStatusIsLocal() && voiceJobs.hasUnfinished()) {
    return { ok: false, error: 'Wait for voice generation to finish, then install the update.' };
  }
  return updates.requestRestart();
});

// ---------------------------------------------------------------------------
// AI agent CLIs (Claude Code, Cursor) + local Ollama
// ---------------------------------------------------------------------------

function sendProgress(event, channel, jobId, message, percent, kind) {
  if (!event?.sender || event.sender.isDestroyed()) return;
  event.sender.send(channel, { jobId, message, percent, kind });
}


ipcMain.handle('env:apiKey', (_evt, name) => {
  const key = String(name || '');
  // Only allow known API key env vars - never a generic env dump.
  const allow = new Set(['DEEPSEEK_API_KEY', 'OPENAI_API_KEY', 'OPENROUTER_API_KEY', 'GROQ_API_KEY', 'ANTHROPIC_API_KEY']);
  if (!allow.has(key)) return '';
  return process.env[key] || '';
});

ipcMain.handle('agents:detect', async (_event, overrides) => {
  try {
    return await agents.detectAgents(overrides || {});
  } catch (err) {
    return { error: err.message };
  }
});

ipcMain.handle('claude:authStatus', async (_event, binPath) => {
  try {
    return await agents.claudeAuthStatus(binPath);
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('agent:authStatus', async (_event, backend, binPath) => {
  try {
    return await agentAuth.authStatus(backend, binPath);
  } catch (err) {
    return { ok: false, backend, available: false, loggedIn: false, error: err.message };
  }
});

/**
 * Sign in without a console window: the CLI runs hidden, CueTwin opens the
 * authorize link, relays any code prompt to the window, and reports the fresh
 * account when the CLI exits.
 */
ipcMain.handle('agent:signIn', async (event, payload) => {
  const { backend, binPath } = payload || {};
  try {
    return await agentAuth.startSignIn({
      backend,
      binPath,
      openUrl: (url) => shell.openExternal(url),
      onEvent: (message) => {
        if (!event?.sender || event.sender.isDestroyed()) return;
        event.sender.send('agent:signin-progress', message);
      },
    });
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('agent:signInSubmit', async (_event, sessionId, text) => {
  try {
    return agentAuth.submitSignIn(sessionId, text);
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

/** Reopen the link a running sign-in printed - only ever that link. */
ipcMain.handle('agent:signInOpen', async (_event, sessionId) => {
  const url = agentAuth.signInUrl(sessionId);
  if (!/^https:\/\//i.test(url)) return { ok: false, error: 'No sign-in link yet.' };
  await shell.openExternal(url);
  return { ok: true };
});

ipcMain.handle('agent:signInCancel', async (_event, sessionId) => {
  try {
    return agentAuth.cancelSignIn(sessionId);
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('ollama:pull', async (event, model) => {
  try {
    return await agents.pullOllamaModel(model, (message) => {
      if (!event?.sender || event.sender.isDestroyed()) return;
      event.sender.send('ollama:pull-progress', { model, message });
    });
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('agent:run', async (event, payload) => {
  const { jobId } = payload || {};
  try {
    return await agents.runAgent(payload || {}, (message, kind) =>
      sendProgress(event, 'agent:progress', jobId, message, undefined, kind),
    );
  } catch (err) {
    return { ok: false, text: '', error: err.message, backend: payload?.backend, model: payload?.model };
  }
});

ipcMain.handle('agent:cancel', async (_event, jobId) => {
  try {
    return agents.cancelAgent(jobId);
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

// ---------------------------------------------------------------------------
// GPU memory + agent turn log
// ---------------------------------------------------------------------------

/**
 * Free VRAM decides which local model a turn can load next to the voice
 * engine, and it changes from second to second, so the renderer asks per turn.
 * nvidia-smi is the only answer that works across driver versions on Windows;
 * a short cache keeps a chatty renderer from spawning it in a loop.
 */
const GPU_QUERY_ARGS = ['--query-gpu=memory.total,memory.used,memory.free', '--format=csv,noheader,nounits'];
const GPU_CACHE_MS = 2000;
const GPU_TIMEOUT_MS = 3000;
let gpuMemoryCache = { at: 0, value: null };

/** First GPU only: `16376, 11923, 4123` -> MiB totals. */
function parseNvidiaSmiMemory(stdout) {
  const line = String(stdout || '').split(/\r?\n/).map((l) => l.trim()).find(Boolean);
  if (!line) return null;
  const [total, used, free] = line.split(',').map((v) => Number(v.trim()));
  if (![total, used, free].every((n) => Number.isFinite(n) && n >= 0)) return null;
  return { totalMiB: total, usedMiB: used, freeMiB: free };
}

function queryGpuMemory() {
  return new Promise((resolve) => {
    let settled = false;
    const done = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    let proc;
    try {
      proc = spawn('nvidia-smi', GPU_QUERY_ARGS, { windowsHide: true });
    } catch {
      done(null);
      return;
    }
    let out = '';
    const timer = setTimeout(() => {
      try { proc.kill(); } catch { /* already gone */ }
      done(null);
    }, GPU_TIMEOUT_MS);
    proc.stdout.on('data', (d) => { out += d.toString(); });
    proc.on('error', () => { clearTimeout(timer); done(null); });
    proc.on('close', (code) => {
      clearTimeout(timer);
      done(code === 0 ? parseNvidiaSmiMemory(out) : null);
    });
  });
}

ipcMain.handle('gpu:memory', async () => {
  if (Date.now() - gpuMemoryCache.at < GPU_CACHE_MS) return gpuMemoryCache.value;
  const value = await queryGpuMemory();
  gpuMemoryCache = { at: Date.now(), value };
  return value;
});

/**
 * One JSON line per agent turn, kept on the data root next to the models so
 * it survives reinstalls and can be pasted into a bug report. Rotation keeps
 * one previous file rather than trimming in place - appends must stay cheap.
 */
const AGENT_LOG_MAX_BYTES = 20 * 1024 * 1024;

function agentLogPath() {
  return path.join(dataRoot.getDataRoot(), 'logs', 'agent.jsonl');
}

function rotateAgentLogIfNeeded(file) {
  let size = 0;
  try { size = fs.statSync(file).size; } catch { return; }
  if (size < AGENT_LOG_MAX_BYTES) return;
  const previous = file.replace(/\.jsonl$/, '.1.jsonl');
  try {
    fs.rmSync(previous, { force: true });
    fs.renameSync(file, previous);
  } catch (err) {
    console.warn('[agent-log] rotate failed:', err && err.message);
  }
}

ipcMain.handle('agentlog:append', async (_event, record) => {
  try {
    const file = agentLogPath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    rotateAgentLogIfNeeded(file);
    // Always one line per record: a stray newline inside a string field would
    // otherwise split the entry and break the tail read below.
    const line = JSON.stringify(record === undefined ? null : record).replace(/\r?\n/g, ' ');
    await fs.promises.appendFile(file, line + '\n', 'utf8');
  } catch (err) {
    console.warn('[agent-log] append failed:', err && err.message);
  }
});

/** Last line only - the renderer copies one turn to the clipboard, never the file. */
ipcMain.handle('agentlog:readLast', async () => {
  try {
    const file = agentLogPath();
    const { size } = await fs.promises.stat(file);
    if (!size) return '';
    const span = Math.min(size, 256 * 1024);
    const handle = await fs.promises.open(file, 'r');
    try {
      const buf = Buffer.alloc(span);
      await handle.read(buf, 0, span, size - span);
      const lines = buf.toString('utf8').split('\n').map((l) => l.trim()).filter(Boolean);
      return lines.length ? lines[lines.length - 1] : '';
    } finally {
      await handle.close();
    }
  } catch {
    return '';
  }
});

/**
 * Fine-tuning material for a future CueTwin model, kept apart from the
 * diagnostics log: approved narration rewrites in one file, successful tool
 * turns in the other. Written only while the user has capture switched on,
 * never uploaded, and never marked approved for training by the app itself.
 * A full file stops accepting lines instead of rotating - rotation would
 * throw away exactly the examples someone is about to review.
 */
const TRAINING_LOG_MAX_BYTES = 50 * 1024 * 1024;
const TRAINING_FILES = { rewrite: 'script-pairs.jsonl', turn: 'turns.jsonl' };

ipcMain.handle('training:append', async (_event, kind, record) => {
  try {
    const name = TRAINING_FILES[kind];
    if (!name || !record || typeof record !== 'object') return;
    const file = path.join(dataRoot.getDataRoot(), 'training', name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    let size = 0;
    try { size = fs.statSync(file).size; } catch { size = 0; }
    if (size >= TRAINING_LOG_MAX_BYTES) return;
    const line = JSON.stringify(record).replace(/\r?\n/g, ' ');
    await fs.promises.appendFile(file, line + '\n', 'utf8');
  } catch (err) {
    console.warn('[training] append failed:', err && err.message);
  }
});

// ---------------------------------------------------------------------------
// Media analysis (ffmpeg / ffprobe)
// ---------------------------------------------------------------------------

/**
 * Persist a voice recording captured in the renderer. Recordings live in
 * userData so they survive restarts and can be read by ffmpeg like any other
 * asset - a blob URL would die with the window.
 */
ipcMain.handle('media:saveRecording', async (_event, payload) => {
  try {
    const { dataBase64, data, extension, projectPath, kind, measuredMs, skipProbe } = payload || {};
    // Prefer raw bytes from the renderer (no base64 expand) — much faster on long takes.
    let buf = null;
    if (data) {
      buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
    } else if (dataBase64) {
      buf = Buffer.from(dataBase64, 'base64');
    }
    if (!buf || !buf.length) return { ok: false, error: 'No audio data.' };

    // Inside the project when one is open, so narration travels with the edit;
    // the old profile folder only when there is nowhere else to put it.
    const dir = projectPath
      ? projects.ensureFolder(projectPath, kind || 'voiceover')
      : path.join(app.getPath('userData'), 'recordings');
    fs.mkdirSync(dir, { recursive: true });

    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const ext = (extension || 'webm').replace(/^\./, '');
    const target = projects.uniqueFile(dir, `voice-${stamp}`, `.${ext}`);
    fs.writeFileSync(target, buf);

    let durationSeconds;
    if (typeof measuredMs === 'number' && measuredMs > 0) {
      durationSeconds = measuredMs / 1000;
    }
    if (!skipProbe) {
      try {
        const info = await media.probe(target);
        if (info.ok && info.durationSeconds > 0.05) durationSeconds = info.durationSeconds;
      } catch {
        // Duration is a nicety; the file is already safely on disk.
      }
    }

    return {
      ok: true,
      path: target,
      url: pathToFileURL(target).href,
      name: path.basename(target),
      durationSeconds,
    };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

/**
 * Bring up the local voice-clone engine (spawns it on first use, a no-op if
 * already running). The renderer talks HTTP directly to the URL this returns
 * for the actual generate/poll calls - this handler only exists because
 * spawning a child process has to happen from the main process.
 */
ipcMain.handle('voice:ensureRunning', async (event, voiceId) => {
  try {
    if (!voiceId) { await voiceClone.ensureBackend(); return { ok: true }; }
    await getVoiceAccess().requireVoice(voiceId);
    await prepareBuiltinForSpeech();
    return await voiceClone.ensureRunning(voiceId, (message) => {
      if (!event.sender.isDestroyed()) event.sender.send('voice:progress', { message });
    });
  } catch (error) { return { ok: false, error: error.message }; }
});
ipcMain.handle('voice:request', (_event, payload) => require('./voiceRequest.cjs').voiceRequest(
  payload, voiceClone, fetch, request => getVoiceAccess().requireRequest(request),
  prepareBuiltinForSpeech,
));

/**
 * Projects live in a folder each, under a root the user picks. Everything a
 * project records or generates is written inside its own folder, so the whole
 * project moves, backs up and hands over as one directory.
 */
ipcMain.handle('projects:getRoot', () => ({
  root: projects.getRoot(),
  default: projects.defaultRoot(),
  subfolders: projects.SUBFOLDERS,
}));

ipcMain.handle('projects:chooseRoot', async () => {
  const res = await dialog.showOpenDialog(mainWindow, {
    title: 'Where should CueTwin keep its projects?',
    defaultPath: projects.getRoot(),
    properties: ['openDirectory', 'createDirectory'],
  });
  if (res.canceled || !res.filePaths?.length) return { ok: false, cancelled: true };
  return projects.setRoot(res.filePaths[0]);
});

ipcMain.handle('projects:create', (_event, payload) =>
  projects.createProject(payload?.name, payload?.snapshot, payload?.parentDir));

ipcMain.handle('projects:createWorkspaceFolder', (_event, name) =>
  projects.createWorkspaceFolder(name));

ipcMain.handle('projects:rename', (_event, payload) =>
  projects.renameProject(payload?.path, payload?.name));

ipcMain.handle('app:setTitle', (_event, title) => {
  if (!mainWindow || mainWindow.isDestroyed()) return { ok: false };
  const text = String(title || '').trim();
  mainWindow.setTitle(text ? `${text} - CueTwin` : 'CueTwin');
  return { ok: true };
});

ipcMain.handle('projects:folders', (_event, projectPath) => projects.folders(projectPath));

ipcMain.handle('projects:reveal', (_event, target) => {
  try {
    const dir = target && fs.existsSync(target)
      ? (fs.statSync(target).isDirectory() ? target : path.dirname(target))
      : projects.getRoot();
    fs.mkdirSync(dir, { recursive: true });
    shell.openPath(dir);
    return { ok: true, path: dir };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('fs:revealInFolder', (_event, filePath) => {
  try {
    if (typeof filePath !== 'string' || !filePath || !fs.existsSync(filePath)) {
      return { ok: false, error: 'That export is not on disk.' };
    }
    shell.showItemInFolder(path.resolve(filePath));
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

/** Copy an imported file into the project's own media folder. */
ipcMain.handle('projects:adopt', (_event, payload) =>
  projects.adopt(payload?.projectPath, payload?.sourcePath, payload?.kind || 'media'));

/** Screens and windows available to record, each with a still to identify it. */
ipcMain.handle('capture:sources', async () => {
  try {
    return { ok: true, sources: await capture.listSources() };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

/**
 * Recording is streamed, not handed over at the end: every chunk is appended to
 * disk as it arrives so a crash mid-recording loses seconds rather than the
 * whole take. begin/append/finish mirror MediaRecorder's own lifecycle.
 */
ipcMain.handle('capture:begin', (_event, payload) => {
  try {
    return capture.begin(payload);
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

// send, not invoke: chunks arrive every second and must never make the
// renderer wait on a disk write mid-recording.
ipcMain.on('capture:chunk', (_event, payload) => {
  void capture.append(payload?.id, payload).then(result => {
    if (!result.ok) console.error('[capture] chunk dropped:', result.error);
  }).catch(err => console.error('[capture] chunk dropped:', err.message));
});

ipcMain.on('capture:cursorPause', (_event, payload) => {
  try { capture.setCursorPaused(payload?.id, !!payload?.paused); } catch { /* cursor track is optional */ }
});

ipcMain.handle('capture:cursorTrack', async (_event, mediaPath) => {
  try {
    return await capture.readCursorTrack(mediaPath);
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

// After the renderer has sent every chunk, this invoke lands behind them on
// the IPC queue so finish never runs against an empty part file.
ipcMain.handle('capture:flush', () => capture.flushPending());

ipcMain.handle('capture:finish', async (event, payload) => {
  try {
    return await capture.finish(
      payload?.id,
      (message) => {
        if (!event.sender.isDestroyed()) {
          event.sender.send('media:progress', { jobId: payload?.id, message });
        }
      },
      {
        durationSeconds: payload?.durationSeconds,
        width: payload?.width,
        height: payload?.height,
      },
    );
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('capture:discard', async (_event, payload) => {
  try {
    return await capture.discard(payload?.id);
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

/** Recordings a crash cut off, and the call that finishes one into an MP4. */
ipcMain.handle('capture:pending', (_event, projectPath) => {
  try {
    return { ok: true, pending: capture.pending(projectPath) };
  } catch (err) {
    return { ok: false, pending: [], error: err.message };
  }
});

ipcMain.handle('capture:recover', async (event, payload) => {
  try {
    return await capture.recover(payload?.id, payload?.projectPath, (message) => {
      if (!event.sender.isDestroyed()) {
        event.sender.send('media:progress', { jobId: payload?.id, message });
      }
    });
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

/**
 * A cloned voice's own settings: which clip it speaks from, how brand names are
 * respelled for it, and its sampling. These decide most of the quality and used
 * to be reachable only by hand-editing JSON.
 */
ipcMain.handle('voice:getProfile', (_event, voiceId) => voiceProfile.getProfile(voiceId));
ipcMain.handle('voice:setProfile', (_event, payload) =>
  voiceProfile.setProfile(payload?.voiceId, payload?.patch));

ipcMain.handle('voice:getState', () => voiceClone.getState());
ipcMain.handle('voice:releaseModels', () => voiceClone.releaseModels());
ipcMain.handle('voice:finishGeneration', (_event, resumeDesign) =>
  voiceClone.finishVoiceGeneration(Boolean(resumeDesign)));
ipcMain.handle('voice:enqueueJob', async (_event, payload) => {
  try {
    if (payload?.provider !== 'elevenlabs') await getVoiceAccess().requireVoice(payload?.voiceId);
    else if (!elevenLabs.connection().connected) throw new Error('Connect ElevenLabs in Settings first.');
    return await voiceJobs.enqueue(payload || {});
  } catch (error) { return { ok: false, error: error.message }; }
});
ipcMain.handle('voice:cancelJob', (_event, jobId) => voiceJobs.cancel(jobId));
ipcMain.handle('voice:listJobs', (_event, projectPath) => voiceJobs.listJobs(projectPath));
ipcMain.handle('elevenlabs:connection', () => elevenLabs.connection());
ipcMain.on('personal:preferences', event => {
  try { event.returnValue = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'personal-preferences.json'), 'utf8')); }
  catch { event.returnValue = {}; }
});
ipcMain.handle('elevenlabs:saveKey', async (_event, key) => {
  try { return { ok: true, ...await elevenLabs.saveKey(key) }; }
  catch (error) { return { ok: false, error: error.message }; }
});
ipcMain.handle('elevenlabs:clearKey', () => elevenLabs.clearKey());
ipcMain.handle('elevenlabs:catalog', async () => {
  try { return { ok: true, ...await elevenLabs.catalog() }; }
  catch (error) { return { ok: false, error: error.message }; }
});
ipcMain.handle('elevenlabs:usage', async () => {
  try { return { ok: true, usage: await elevenLabs.subscription() }; }
  catch (error) { return { ok: false, error: error.message }; }
});

ipcMain.handle('export:enqueue', async (_event, payload) => {
  try {
    await getLicenseService().requireExport(payload);
  } catch (err) {
    return { ok: false, error: err.message };
  }
  try {
    return exportJobs.enqueue(payload || {});
  } catch (err) {
    return { ok: false, error: err.message };
  }
});
const templatesStore = require('./templates.cjs');
function templatesDir() {
  return templatesStore.templatesDir(app.getPath('userData'));
}
ipcMain.handle('templates:list', () => {
  try {
    return { ok: true, templates: templatesStore.listTemplates(templatesDir()) };
  } catch (err) {
    return { ok: false, error: err.message, templates: [] };
  }
});
ipcMain.handle('templates:save', (_event, template) => {
  try {
    return { ok: true, template: templatesStore.saveTemplate(templatesDir(), template) };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});
ipcMain.handle('templates:delete', (_event, id) => {
  try {
    return { ok: templatesStore.deleteTemplate(templatesDir(), id) };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});
ipcMain.handle('export:list', (_event, projectPath) => {
  try {
    return { ok: true, jobs: exportJobs.listJobs(projectPath) };
  } catch (err) {
    return { ok: false, error: err.message, jobs: [] };
  }
});
ipcMain.handle('export:dismissProject', (_event, projectPath) => {
  try {
    return exportJobs.dismissFinishedForProject(projectPath);
  } catch (err) {
    return { ok: false, error: err.message };
  }
});
ipcMain.handle('export:dismiss', (_event, jobId) => {
  try {
    return exportJobs.dismiss(jobId);
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

/** Stop a running export and clear its notice - what the cross means. */
ipcMain.handle('export:cancel', (_event, jobId) => {
  try {
    return exportJobs.cancel(jobId);
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('media:extractFrames', async (event, filePath, timestamps, options) => {
  const jobId = options?.jobId;
  try {
    const result = await media.extractFrames(filePath, timestamps, {
      baseDir: app.getPath('userData'),
      width: options?.width,
      onProgress: (message) => sendProgress(event, 'media:progress', jobId, message),
    });
    if (result.ok && result.frames) {
      // Inline the frames so a vision model can be handed them directly.
      result.frames = result.frames.map((f) => {
        let dataBase64;
        try {
          dataBase64 = fs.readFileSync(f.path).toString('base64');
        } catch {
          dataBase64 = undefined;
        }
        return { ...f, url: pathToFileURL(f.path).href, dataBase64 };
      });
    }
    return result;
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

/**
 * Filmstrip tiles for a timeline clip. The renderer only ever needs to display
 * these, so they go back as file URLs rather than inlined base64 - a 40-tile
 * strip per asset would otherwise push megabytes through IPC on every project
 * open, and Chromium can read the cache directory directly.
 */
ipcMain.handle('media:thumbnails', async (event, filePath, options) => {
  const jobId = options?.jobId;
  try {
    const result = await media.thumbnailStrip(filePath, {
      baseDir: app.getPath('userData'),
      height: options?.height,
      startSeconds: options?.startSeconds,
      endSeconds: options?.endSeconds,
      step: options?.step,
      maxTiles: options?.maxTiles,
      concurrency: options?.concurrency,
      timeoutMs: options?.timeoutMs,
      onProgress: (message) => sendProgress(event, 'media:progress', jobId, message),
    });
    if (result.ok && result.thumbs) {
      result.thumbs = result.thumbs.map((t) => ({ ...t, url: pathToFileURL(t.path).href }));
    }
    return result;
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('media:waveform', async (event, filePath, options) => {
  const jobId = options?.jobId;
  try {
    return await media.waveform(filePath, {
      baseDir: app.getPath('userData'),
      bucketsPerSecond: options?.bucketsPerSecond,
      onProgress: (message) => sendProgress(event, 'media:progress', jobId, message),
    });
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('previewCache:size', () => {
  try {
    return previewCacheStore.cacheSize();
  } catch (err) {
    return { bytes: 0, files: 0, truncated: false, dirs: [], error: String(err?.message || err) };
  }
});

ipcMain.handle('previewCache:clear', () => {
  try {
    return previewCacheStore.clearCache();
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  }
});

ipcMain.handle('previewCache:cleanNow', async (_event, opts) => {
  const report = await runSmartCacheClean('manual', { dryRun: opts?.dryRun === true });
  return report || { ok: false, error: 'A clean-up is already running.' };
});

ipcMain.handle('previewCache:prefs', (_event, next) => {
  try {
    // Written to disk rather than kept in localStorage because the process that
    // has to honour it on the way out is this one, after the window is gone.
    return next === undefined ? previewCacheStore.readPrefs() : previewCacheStore.writePrefs(next);
  } catch (err) {
    return { clearOnExit: false, error: String(err?.message || err) };
  }
});

// One encode per source and height at a time. Encoding a 4K capture takes
// minutes, and the renderer can ask again in that window - switching section
// abandons the request that is in flight and starts another for the same file.
// Two encodes into the same `.part.mp4` clobber each other, so a second caller
// is handed the running one instead of starting its own.
const proxyInFlight = new Map();

ipcMain.handle('media:makeProxy', (event, filePath, options) => {
  const key = `${filePath}|${options?.height || ''}`;
  const running = proxyInFlight.get(key);
  if (running) return running;
  const jobId = options?.jobId;
  const job = (async () => {
    try {
      const result = await media.makeProxy(filePath, {
        baseDir: app.getPath('userData'),
        height: options?.height,
        onProgress: (message) => sendProgress(event, 'media:progress', jobId, message),
      });
      if (result.ok && result.proxyPath) {
        result.proxyUrl = pathToFileURL(result.proxyPath).href;
      }
      return result;
    } catch (err) {
      return { ok: false, error: err.message };
    }
  })().finally(() => proxyInFlight.delete(key));
  proxyInFlight.set(key, job);
  return job;
});

ipcMain.handle('media:probe', async (_event, filePath) => {
  try {
    return { ...await media.probe(filePath), voiceGeneration: require('./voiceScripts.cjs').readScriptManifest(filePath) };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('media:prepare', async (event, filePath, options) => {
  const jobId = options?.jobId;
  try {
    const result = await media.prepare(filePath, {
      baseDir: app.getPath('userData'),
      onProgress: (message) => sendProgress(event, 'media:progress', jobId, message),
    });
    if (result.ok && result.playablePath) {
      result.playableUrl = pathToFileURL(result.playablePath).href;
    }
    return result;
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

/**
 * A project handed to the app at launch - `CueTwin.exe <project.json>` or
 * CUETWIN_OPEN_PROJECT=? - so a prepared edit can be opened straight into
 * the timeline instead of being rebuilt by hand.
 */
ipcMain.handle('dialog:openProject', async () => {
  const res = await dialog.showOpenDialog(mainWindow, {
    title: 'Open CueTwin project',
    properties: ['openFile'],
    filters: [
      { name: 'CueTwin project', extensions: ['cuetwin.json', 'doppelcut.json', 'luminacut.json', 'json'] },
      { name: 'All files', extensions: ['*'] },
    ],
  });
  if (res.canceled || !res.filePaths?.length) return null;
  const target = res.filePaths[0];
  try {
    return { ok: true, path: target, project: JSON.parse(fs.readFileSync(target, 'utf8')) };
  } catch (err) {
    return { ok: false, error: `Could not read ${path.basename(target)}: ${err.message}` };
  }
});

ipcMain.handle('project:openRecent', async (_event, target) => {
  try {
    if (typeof target !== 'string' || !target || !fs.existsSync(target)) {
      return { ok: false, error: 'Recent project file was not found.' };
    }
    return { ok: true, path: target, project: JSON.parse(fs.readFileSync(target, 'utf8')) };
  } catch (err) {
    return { ok: false, error: `Could not read ${path.basename(String(target))}: ${err.message}` };
  }
});

ipcMain.handle('app:bootstrapProject', async () => {
  const fromArg = process.argv.find((a) => /\.(cuetwin|doppelcut|luminacut)\.json$/i.test(a));
  const target = process.env.CUETWIN_OPEN_PROJECT || process.env.DOPPELCUT_OPEN_PROJECT || process.env.LUMINACUT_OPEN_PROJECT || fromArg;
  if (!target) return null;
  try {
    if (!fs.existsSync(target)) return { ok: false, error: `Project not found: ${target}` };
    return { ok: true, path: target, project: JSON.parse(fs.readFileSync(target, 'utf8')) };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('media:analyzeTitleBar', async (event, filePath, options) => {
  const jobId = options?.jobId;
  try {
    return await media.analyzeTitleBar(filePath, {
      ...(options || {}),
      onProgress: (message) => sendProgress(event, 'media:progress', jobId, message),
    });
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('media:analyzeActivity', async (event, filePath, options) => {
  const jobId = options?.jobId;
  try {
    return await media.analyzeActivity(filePath, {
      ...(options || {}),
      onProgress: (message) => sendProgress(event, 'media:progress', jobId, message),
    });
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('media:exportCapabilities', async () => {
  try {
    return await render.exportCapabilities();
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('media:warmExportEncoder', async () => {
  try {
    return await render.warmExportEncoder();
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('media:renderTimeline', async (event, payload) => {
  const jobId = payload?.jobId;
  try {
    await getLicenseService().requireExport(payload);
    return await render.renderTimeline(payload, {
      baseDir: app.getPath('userData'),
      onProgress: (message, percent) =>
        sendProgress(event, 'media:progress', jobId, message, percent),
    });
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('media:analyzeMotion', async (event, filePath, options) => {
  const jobId = options?.jobId;
  try {
    return await media.analyzeMotion(filePath, {
      ...(options || {}),
      onProgress: (message) => sendProgress(event, 'media:progress', jobId, message),
    });
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('media:analyzeSilence', async (event, filePath, options) => {
  const jobId = options?.jobId;
  try {
    return await media.analyzeSilence(filePath, {
      ...(options || {}),
      onProgress: (message) => sendProgress(event, 'media:progress', jobId, message),
    });
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('media:analyzeLoudness', async (_event, filePath, options) => {
  try {
    return await media.analyzeLoudness(filePath, options || {});
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('media:projectVoiceLevel', async (_event, options) => {
  try {
    return await require('./projectVoiceLevel.cjs').projectVoiceLevel(options || {});
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('media:processAudio', async (_event, filePath, mix) => {
  try {
    return await require('./voiceEnhance.cjs').processAudioFile(filePath, mix || {});
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('media:warmTranscriber', async (_event, options) => {
  try {
    return await media.warmTranscriber(options || {});
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('media:transcribe', async (event, filePath, options) => {
  const jobId = options?.jobId;
  try {
    return await media.transcribeMedia(filePath, options || {}, (message) =>
      sendProgress(event, 'media:progress', jobId, message),
    );
  } catch (err) {
    return { ok: false, error: err.message };
  }
});
