const { app, BrowserWindow, ipcMain } = require('electron');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const manifestPath = process.env.CUETWIN_UPDATE_MANIFEST;
const pendingAsar = process.env.CUETWIN_UPDATE_ASAR;
const stagedNew = process.env.CUETWIN_UPDATE_NEW || '';
const installAsar = process.env.CUETWIN_UPDATE_TARGET;
const exe = process.env.CUETWIN_UPDATE_EXE;
const applyCmd = process.env.CUETWIN_UPDATE_APPLY;

function loadManifest() {
  try {
    return JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch {
    return { title: 'CueTwin update', notes: 'A new build is ready to install.' };
  }
}

function escapeHtml(value) {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

const logFile = path.join(manifestPath ? path.dirname(manifestPath) : __dirname, 'prompt.log');
function log(message) {
  try { fs.appendFileSync(logFile, `${new Date().toISOString()} ${message}\n`); } catch {}
}

process.on('uncaughtException', (err) => log(`uncaught ${err && err.stack || err}`));
process.on('unhandledRejection', (err) => log(`unhandled ${err && err.stack || err}`));
  spawn('powershell.exe', [
    '-NoProfile',
    '-Command',
    "Get-Process CueTwin -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | ForEach-Object { $_.CloseMainWindow() | Out-Null }",
  ], { windowsHide: true, stdio: 'ignore' });
}

app.disableHardwareAcceleration();
app.on('window-all-closed', () => {
  log('window-all-closed');
  app.quit();
});
app.whenReady().then(() => {
  log('ready');
  const update = loadManifest();
  const htmlFile = path.join(manifestPath ? path.dirname(manifestPath) : __dirname, 'prompt.html');
  const html = `<!doctype html>
<html><head><meta charset="utf-8"><style>
  html,body{margin:0;height:100%;font-family:Segoe UI,sans-serif;background:#0f141c;color:#e8eef6}
  .wrap{height:100%;box-sizing:border-box;padding:18px 18px 16px;border:1px solid rgba(91,140,255,.35);display:flex;flex-direction:column;gap:10px}
  .kicker{color:#9aeee5;font-size:10px;font-weight:700;letter-spacing:.12em;text-transform:uppercase}
  h1{margin:0;font-size:16px}
  p{margin:0;color:#8aa0b8;font-size:12px;line-height:1.45}
  .row{margin-top:auto;display:flex;justify-content:flex-end;gap:8px}
  button{height:32px;padding:0 12px;border-radius:8px;border:1px solid #243041;background:#171e29;color:#e8eef6;font:inherit;cursor:pointer}
  button.primary{background:linear-gradient(180deg,#45e0d0,#2bb8aa);color:#06221f;border-color:transparent;font-weight:600}
</style></head>
<body>
  <div class="wrap">
    <div class="kicker">Update ready</div>
    <h1>${escapeHtml(update.title)}</h1>
    <p>${escapeHtml(update.notes || '')}</p>
    <div class="row">
      <button id="later" type="button">Later</button>
      <button id="install" class="primary" type="button">Install update</button>
    </div>
  </div>
  <script>
    document.getElementById('later').onclick = () => window.updatePrompt.later();
    document.getElementById('install').onclick = () => {
      document.getElementById('install').disabled = true;
      document.getElementById('install').textContent = 'Installing…';
      window.updatePrompt.install();
    };
  </script>
</body></html>`;
  fs.writeFileSync(htmlFile, html);
  log(`html ${htmlFile}`);
  const win = new BrowserWindow({
    width: 540,
    height: 240,
    resizable: false,
    minimizable: false,
    maximizable: false,
    alwaysOnTop: true,
    frame: true,
    autoHideMenuBar: true,
    title: 'CueTwin update',
    show: true,
    backgroundColor: '#0f141c',
    webPreferences: {
      preload: path.join(__dirname, 'update-prompt-preload.cjs'),
      contextIsolation: true,
      sandbox: false,
    },
  });
  win.setAlwaysOnTop(true, 'screen-saver');
  win.loadFile(htmlFile);
  win.webContents.on('did-fail-load', (_e, code, desc) => log(`fail-load ${code} ${desc}`));
  win.webContents.on('render-process-gone', (_e, details) => log(`gone ${JSON.stringify(details)}`));
  win.on('closed', () => log('closed'));

  ipcMain.on('update-prompt:later', () => app.quit());
  ipcMain.on('update-prompt:install', () => {
    if (applyCmd && fs.existsSync(applyCmd)) {
      const child = spawn('cmd.exe', ['/c', applyCmd, exe, pendingAsar, installAsar, stagedNew], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
      child.unref();
    }
    closeCueTwin();
    setTimeout(() => app.quit(), 400);
  });
});
