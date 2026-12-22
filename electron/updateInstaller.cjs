const { app, BrowserWindow, ipcMain, screen } = require('electron');
const fs = require('fs');
const path = require('path');
const { applyPendingUpdate } = require('./appUpdate.cjs');

function env(name, fallback = '') {
  return process.env[name] || fallback;
}

function loadManifest() {
  try {
    return JSON.parse(fs.readFileSync(env('CUETWIN_UPDATE_MANIFEST'), 'utf8'));
  } catch {
    return { title: 'CueTwin update', notes: 'A new build is ready to install.' };
  }
}

function escapeHtml(value) {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function barHtml(manifest, mode) {
  return `<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <style>
    html, body { margin: 0; height: 100%; background: #10161f; color: #e8eef6; font-family: "Segoe UI", sans-serif; overflow: hidden; }
    .bar { height: 100%; box-sizing: border-box; padding: 14px 16px 13px; display: flex; flex-direction: column; justify-content: center; gap: 8px; border: 1px solid rgba(91,140,255,.38); background: linear-gradient(180deg, #18202b, #10161f); -webkit-app-region: drag; }
    .row { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
    .copy { min-width: 0; }
    .kicker { color: #9aeee5; font-size: 9px; font-weight: 700; letter-spacing: .14em; text-transform: uppercase; }
    h1 { margin: 3px 0 0; font-size: 13px; font-weight: 650; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .detail { margin: 0; color: #8aa0b8; font-size: 11px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .actions { display: flex; gap: 6px; flex: 0 0 auto; }
    button { height: 28px; padding: 0 10px; border-radius: 7px; border: 1px solid #2a3a4d; background: #171e29; color: #e8eef6; font: inherit; font-size: 12px; cursor: pointer; -webkit-app-region: no-drag; }
    button.primary { background: linear-gradient(180deg, #45e0d0, #2bb8aa); color: #06221f; border-color: transparent; font-weight: 650; }
    button:disabled { opacity: .55; cursor: default; }
    .meter { height: 6px; border-radius: 99px; background: #1c2633; overflow: hidden; box-shadow: inset 0 0 0 1px rgba(119,143,171,.16); }
    .meter > i { display: block; height: 100%; width: 4%; border-radius: inherit; background: linear-gradient(90deg, #5b8cff, #3dd6c6); transition: width .18s ease; }
    .meter.busy > i { width: 36%; animation: slide 1.1s ease-in-out infinite; }
    .pct { color: #9eb8ff; font-size: 11px; font-variant-numeric: tabular-nums; }
    .error { color: #f1a0a5; }
    #installing { display: none; flex-direction: column; gap: 8px; width: 100%; }
    body.installing #ready { display: none; }
    body.installing #installing { display: flex; }
    @keyframes slide { 0% { transform: translateX(-80%); } 100% { transform: translateX(280%); } }
  </style>
</head>
<body class="${mode === 'install' ? 'installing' : ''}">
  <div class="bar">
    <div id="ready">
      <div class="row">
        <div class="copy">
          <div class="kicker">Update ready</div>
          <h1>${escapeHtml(manifest.title)}</h1>
        </div>
        <div class="actions">
          <button id="later" type="button">Later</button>
          <button id="install" class="primary" type="button">Install</button>
        </div>
      </div>
    </div>
    <div id="installing" class="copy">
      <div class="row">
        <div class="copy">
          <div class="kicker">CueTwin</div>
          <h1 id="label">Installing update...</h1>
        </div>
        <span class="pct" id="pct">0%</span>
      </div>
      <div class="meter" id="meter"><i id="fill"></i></div>
    </div>
  </div>
  <script>
    const body = document.body;
    const label = document.getElementById('label');
    const pct = document.getElementById('pct');
    const fill = document.getElementById('fill');
    const meter = document.getElementById('meter');
    const installBtn = document.getElementById('install');
    document.getElementById('later')?.addEventListener('click', () => window.updateInstaller.later());
    installBtn?.addEventListener('click', () => {
      installBtn.disabled = true;
      body.classList.add('installing');
      window.updateInstaller.install();
    });
    window.updateInstaller.onState((state) => {
      body.classList.add('installing');
      const percent = Number(state.pct || 0);
      const text = state.label || 'Installing update...';
      label.textContent = text;
      label.className = state.error ? 'error' : '';
      pct.textContent = state.error ? '' : percent + '%';
      meter.classList.toggle('busy', !state.error && percent < 95);
      fill.style.width = Math.max(4, percent) + '%';
    });
  </script>
</body>
</html>`;
}

function placeWindow(win, width, height) {
  const area = screen.getPrimaryDisplay().workArea;
  win.setBounds({
    width,
    height,
    x: Math.round(area.x + area.width - width - 18),
    y: Math.round(area.y + area.height - height - 18),
  });
}

function startInstaller() {
  const manifest = loadManifest();
  const mode = env('CUETWIN_UPDATE_MODE', 'prompt');
  const htmlFile = path.join(app.getPath('temp'), 'cuetwin-update-bar.html');
  fs.writeFileSync(htmlFile, barHtml(manifest, mode));

  const win = new BrowserWindow({
    width: 408,
    height: mode === 'install' ? 88 : 86,
    frame: false,
    resizable: false,
    maximizable: false,
    minimizable: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    show: true,
    title: 'CueTwin update',
    backgroundColor: '#10161f',
    webPreferences: {
      preload: path.join(__dirname, 'updateInstallerPreload.cjs'),
      contextIsolation: true,
      sandbox: false,
    },
  });
  win.setAlwaysOnTop(true, 'screen-saver');
  placeWindow(win, 408, mode === 'install' ? 88 : 86);
  win.loadFile(htmlFile);

  const send = (state) => {
    if (!win.isDestroyed()) win.webContents.send('update:state', state);
  };

  const runInstall = async () => {
    placeWindow(win, 408, 88);
    send({ pct: 12, label: 'Installing update...' });
    try {
      await applyPendingUpdate({
        exe: env('CUETWIN_UPDATE_EXE'),
        pending: env('CUETWIN_UPDATE_ASAR'),
        target: env('CUETWIN_UPDATE_TARGET'),
        stagedNew: env('CUETWIN_UPDATE_NEW'),
        onProgress: send,
      });
      send({ pct: 100, label: 'Update queued for the next close.' });
      setTimeout(() => app.quit(), 400);
    } catch (err) {
      send({ pct: 0, error: true, label: err instanceof Error ? err.message : 'Could not install the update.' });
    }
  };

  ipcMain.removeAllListeners('update:later');
  ipcMain.removeAllListeners('update:install');
  ipcMain.on('update:later', () => app.quit());
  ipcMain.on('update:install', () => { void runInstall(); });

  if (mode === 'install') {
    win.webContents.once('did-finish-load', () => { void runInstall(); });
  }
}

if (require.main === module) {
  const os = require('os');
  const tmp = path.join(os.tmpdir(), 'cuetwin-update-ui');
  fs.mkdirSync(tmp, { recursive: true });
  app.setName('CueTwin Update');
  app.setPath('userData', tmp);
  app.setPath('sessionData', tmp);
  app.disableHardwareAcceleration();
  app.whenReady().then(startInstaller);
  app.on('window-all-closed', () => app.quit());
}

module.exports = { startInstaller };
