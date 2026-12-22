// Real production main/preload IPC in a hidden, isolated beta profile.
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const root = path.resolve(__dirname, '..');
fs.mkdirSync(path.join(root, 'scratch'), { recursive: true });
const dir = fs.mkdtempSync(path.join(root, 'scratch', 'entitlements-smoke-'));
app.setPath('userData', path.join(dir, 'profile'));
process.env.CUETWIN_USER_DATA = path.join(dir, 'profile');
process.env.CUETWIN_AUTOMATION_FILE = path.join(dir, 'profile', 'automation.json');
Object.defineProperty(app, 'isPackaged', { get: () => true });
process.argv.push('--cuetwin-headless');
require('../electron/main.cjs');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const timeout = setTimeout(() => { console.error('Entitlement smoke timeout'); app.exit(1); }, 60000);
app.whenReady().then(async () => {
  try {
    let win;
    for (let attempt = 0; attempt < 200; attempt++) {
      win = BrowserWindow.getAllWindows()[0];
      if (win && !win.webContents.isLoading()) {
        if (await win.webContents.executeJavaScript('Boolean(window.cuetwin?.licenseStatus)')) break;
      }
      await delay(100);
    }
    assert.ok(win);
    assert.equal(win.isVisible(), false);
    const execute = script => win.webContents.executeJavaScript(script);
    const status = await execute('window.cuetwin.licenseStatus()');
    assert.equal(status.state, 'beta');
    assert.equal(status.tier, 'free');
    assert.equal(status.canExport, true);
    assert.equal(status.entitlements.professionalVoiceCloning, false);
    assert.equal(status.entitlements.instantVoiceCloning, true);
    const checks = [];
    for (const method of ['renderTimeline', 'enqueueExportJob', 'automationExport']) {
      const outputPath = path.join(dir, `${method}-4k.mp4`);
      const payload = { outputPath, width: 3840, height: 2160, clips: [], jobId: method };
      const response = await execute(`window.cuetwin[${JSON.stringify(method)}](${JSON.stringify(payload)})`);
      assert.equal(response.ok, false, JSON.stringify(response));
      assert.match(response.error, /Creator/);
      assert.equal(fs.existsSync(outputPath), false);
      checks.push(`${method} blocks 4K before output creation`);
    }
    const training = await execute(`window.cuetwin.voiceRequest({ route: '/train', method: 'POST', body: '{}' })`);
    assert.equal(training.ok, false);
    assert.match(training.error, /Creator/);
    checks.push('professional training blocked before backend request');
    console.log(JSON.stringify({ ok: true, profile: dir, tier: status.tier, checks }));
    clearTimeout(timeout); app.exit(0);
  } catch (error) { console.error(error); clearTimeout(timeout); app.exit(1); }
});
