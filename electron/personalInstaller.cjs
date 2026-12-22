const fs = require('node:fs');
const path = require('node:path');
const { spawn, execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { decryptProfile, sha256, verifyVoice, powershellEnv } = require('./personalBundle.cjs');
const exec = promisify(execFile);

const psQuote = value => "'" + value.replace(/'/g, "''") + "'";

async function install({ app, safeStorage, payload, progress = () => {}, verifyOnly = false }) {
  const bundle = JSON.parse(fs.readFileSync(path.join(payload, 'profile.bundle.json'), 'utf8'));
  const profile = decryptProfile(bundle);
  if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('This personal installer requires 64-bit Windows on Intel or AMD.');
  if (!safeStorage.isEncryptionAvailable()) throw new Error('Windows secure storage is unavailable.');
  const userData = app.getPath('userData');
  fs.mkdirSync(userData, { recursive: true });
  progress('Restoring ElevenLabs connection and voice preferences...');
  const keyFile = path.join(userData, 'elevenlabs-key.bin');
  if (!fs.existsSync(keyFile)) {
    fs.writeFileSync(keyFile + '.tmp', safeStorage.encryptString(profile.elevenLabsKey));
    fs.renameSync(keyFile + '.tmp', keyFile);
  }
  const prefsFile = path.join(userData, 'personal-preferences.json');
  if (!fs.existsSync(prefsFile)) fs.writeFileSync(prefsFile, JSON.stringify(profile.preferences, null, 2));
  const dataRoot = require('./dataRoot.cjs');
  const root = dataRoot.voiceRuntimeDir(dataRoot.ensureDataRoot());
  const voices = path.join(root, 'voices');
  fs.mkdirSync(voices, { recursive: true });
  const archive = path.join(payload, 'sameek.zip');
  if (await sha256(archive) !== profile.archiveSha256) throw new Error('Personal voice archive checksum failed.');
  const target = path.join(voices, profile.voiceId);
  if (!fs.existsSync(target)) {
    progress('Installing your trained Sameek v2 voice...');
    const stage = path.join(voices, `.personal-${Date.now()}`);
    await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      `Expand-Archive -LiteralPath ${psQuote(archive)} -DestinationPath ${psQuote(stage)} -Force`], { windowsHide: true, timeout: 120000, env: powershellEnv() });
    await verifyVoice(stage, profile.voiceFiles);
    fs.renameSync(stage, target);
  }
  // Existing edited voices are never replaced when rerunning setup.
  const runtime = require('./voiceRuntime.cjs');
  if (!verifyOnly && !runtime.inspectVoiceRoot(root).ready) {
    const installer = require('./voiceRuntimeInstall.cjs');
    if (!await installer.findPython311()) {
      progress('Installing Python 3.11 for local speech...');
      const python = path.join(payload, 'python-3.11.9-amd64.exe');
      if (await sha256(python) !== profile.pythonSha256) throw new Error('Python installer checksum failed.');
      await exec(python, ['/quiet', '/norestart', 'InstallAllUsers=0', 'Include_launcher=0', 'Include_test=0',
        'PrependPath=0', `TargetDir=${path.join(process.env.LOCALAPPDATA, 'Programs', 'Python', 'Python311')}`],
        { windowsHide: true, timeout: 300000 });
    }
    progress('Preparing the local voice engine. Downloads may take a while...');
    await installer.installVoiceRuntime({ mode: 'fresh', dest: root, onProgress: event => progress(event.message) });
  }
  if (!verifyOnly) {
    const models = require('./modelStore.cjs');
    const spec = models.specFor('lite');
    const dir = models.downloadDir(dataRoot.getDataRoot());
    const existing = models.locateModel(spec, { dirs: [dir] });
    if (!existing || await sha256(existing) !== spec.modelSha256) {
      progress('Downloading CueTwin Lite so the assistant is ready on first launch...');
      let percent = -1;
      await models.downloadModel(spec, { dir, onProgress: event => {
        const next = Math.floor(event.received / event.total * 100);
        if (next !== percent) { percent = next; progress(`Downloading CueTwin Lite: ${next}%${event.verifying ? ' - checking checksum' : ''}`); }
      } });
    }
    // Read-only account check; no speech generation or credit spending.
    progress('Checking ElevenLabs connection...');
    await require('./elevenLabs.cjs').subscription();
    if (!runtime.inspectVoiceRoot(root).ready) throw new Error('Local voice runtime is not ready.');
    runtime.saveVoiceRoot(root);
  }
  const result = { ok: true, voiceId: profile.voiceId, voiceVersion: profile.voiceVersion,
    voiceRoot: root, elevenLabsConnected: true, runtimeReady: runtime.inspectVoiceRoot(root).ready,
    verifiedAt: new Date().toISOString() };
  fs.writeFileSync(path.join(userData, 'personal-setup-result.json'), JSON.stringify(result, null, 2));
  return result;
}

function start() {
  const { app, BrowserWindow, safeStorage } = require('electron');
  app.setName('CueTwin');
  if (process.env.CUETWIN_USER_DATA) {
    fs.mkdirSync(process.env.CUETWIN_USER_DATA, { recursive: true });
    app.setPath('userData', process.env.CUETWIN_USER_DATA);
    app.setPath('sessionData', process.env.CUETWIN_USER_DATA);
  }
  let win;
  let busy = true;
  app.on('window-all-closed', () => { if (!busy) app.quit(); });
  app.whenReady().then(async () => {
    win = new BrowserWindow({ width: 680, height: 320, resizable: false, title: 'CueTwin Personal Setup',
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } });
    await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent('<html><body style="background:#17191f;color:#eee;font:16px system-ui;padding:32px"><h2>CueTwin Personal Setup</h2><p id="progress">Preparing your laptop...</p><p style="color:#aaa">Keep this window open. First-time model downloads need an internet connection.</p></body></html>'));
    win.on('close', event => { if (busy) event.preventDefault(); });
    const progress = message => {
      if (!win.isDestroyed()) void win.webContents.executeJavaScript(`document.getElementById('progress').textContent = ${JSON.stringify(String(message))}`).catch(() => {});
      fs.appendFileSync(path.join(app.getPath('userData'), 'personal-setup.log'), `${new Date().toISOString()} ${String(message).replace(/sk_[a-zA-Z0-9]+/g, '[redacted]')}\n`);
    };
    try {
      const payload = process.env.CUETWIN_PERSONAL_PAYLOAD || path.join(process.resourcesPath, 'personal-setup');
      await install({ app, safeStorage, payload, progress });
      progress('Ready. Your voice and ElevenLabs connection are installed.');
      busy = false;
      if (!process.env.CUETWIN_PERSONAL_NO_LAUNCH) spawn(process.execPath, [], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
      app.exit(0);
    } catch (error) {
      progress(`Setup needs attention: ${error.message}`);
      busy = false;
      win.once('closed', () => app.exit(1));
    }
  }).catch(() => app.exit(1));
}

module.exports = { install, start };
