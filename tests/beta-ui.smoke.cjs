// Run with Electron after the production renderer build. Uses an isolated profile.
const { app, BrowserWindow } = require('electron');
process.on('uncaughtException', error => { console.error(error); app.exit(1); });
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const root = path.resolve(__dirname, '..');
fs.mkdirSync(path.join(root, 'scratch'), { recursive: true });
const dir = fs.mkdtempSync(path.join(root, 'scratch', 'beta-ui-'));
const profile = path.join(dir, 'profile');
app.setPath('userData', profile);
process.env.CUETWIN_USER_DATA = profile;
process.env.CUETWIN_DATA_ROOT = path.join(dir, 'data');
Object.defineProperty(app, 'isPackaged', { get: () => true });
process.argv.push('--cuetwin-headless');
const project = path.join(dir, 'Beta UI.cuetwin.json');
fs.writeFileSync(project, JSON.stringify({ version: 1, savedAt: Date.now(), name: 'Beta UI',
  settings: { width: 1920, height: 1080, fps: 30, aspect: '16:9', resolution: '1080p', plan: 'creator' },
  assets: [], clips: [], tracks: [], transitions: [], playhead: 0, zoom: 1, magnet: true, relink: false }));
process.env.CUETWIN_OPEN_PROJECT = project;
process.env.CUETWIN_AUTOMATION_FILE = path.join(profile, 'automation.json');
require('../electron/main.cjs');
const { request } = require('../electron/automation-client.cjs');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const timeout = setTimeout(() => { console.error('Beta UI smoke timed out'); app.exit(1); }, 90000);
app.whenReady().then(async () => {
  try {
    let win;
    for (let i = 0; i < 200; i++) {
      win = BrowserWindow.getAllWindows()[0];
      if (win && await win.webContents.executeJavaScript("!!window.cuetwin && !!document.querySelector('.topbar')").catch(() => false)) break;
      await delay(100);
    }
    assert(win && !win.isVisible());
    win.webContents.setBackgroundThrottling(false);
    let state;
    for (let i = 0; i < 200; i++) {
      try { state = await request('/v1/state'); if (state.context.projectPath === project) break; } catch {}
      await delay(100);
    }
    assert.equal(state?.context.projectPath, project);
    const evaluate = async source => {
      try { return await win.webContents.executeJavaScript(source); }
      catch (error) {
        console.error('Failed UI step:', source);
        console.error(await win.webContents.executeJavaScript("[...document.querySelectorAll('button')].map(b => b.textContent.trim()).join(' | ')"));
        fs.writeFileSync(path.join(dir, 'failure.png'), (await win.webContents.capturePage()).toPNG());
        throw error;
      }
    };
    const clickText = text => evaluate(`(() => { const button = [...document.querySelectorAll('button')].find(b => b.textContent.trim() === ${JSON.stringify(text)}); if (!button) throw new Error('Button missing: ' + ${JSON.stringify(text)}); button.click(); })()`);
    const captureUI = async output => {
      // Wake the hidden compositor before waiting for the DOM changes to paint.
      await win.webContents.capturePage(undefined, { stayHidden: true, stayAwake: true });
      await evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
      fs.writeFileSync(output, (await win.webContents.capturePage(undefined, { stayHidden: true, stayAwake: true })).toPNG());
    };
    await clickText('Free · Setup');
    await delay(300);
    assert.equal(await evaluate("document.querySelector('.license-dialog').open"), true);
    const license = await evaluate("document.querySelector('.license-dialog').textContent");
    assert.match(license, /CueTwin Free/);
    assert.match(license, /exports through 1080p/);
    assert.match(license, /instant voice cloning/);
    assert.match(license, /Paid activation will open when the store is ready/);
    assert.equal(await evaluate("!!document.querySelector('#creator-license')"), false);
    const licensePng = path.join(dir, 'free-setup.png');
    await captureUI(licensePng);
    await evaluate("document.querySelector('[aria-label=\"Close license settings\"]').click()");
    await clickText('Export');
    await delay(300);
    assert.match(await evaluate("document.querySelector('.export-modal').textContent"), /Free: export through 1080p/);
    await evaluate(`(() => { const select = [...document.querySelectorAll('.export-modal select')].find(s => [...s.options].some(o => o.value === '1440p')); select.value = '1440p'; select.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    await delay(100);
    assert.match(await evaluate("document.querySelector('.export-modal').textContent"), /This resolution requires Creator/);
    const exportPng = path.join(dir, 'creator-resolution.png');
    await captureUI(exportPng);
    await clickText('Use free 1080p');
    await delay(100);
    assert.doesNotMatch(await evaluate("document.querySelector('.export-modal').textContent"), /This resolution requires Creator/);
    const report = { ok: true, checks: ['free setup UI', 'paid activation unavailable before store setup', 'resolution explanation', 'one-click return to free 1080p'], screenshots: [licensePng, exportPng] };
    fs.writeFileSync(path.join(dir, 'report.json'), JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report));
    clearTimeout(timeout); app.exit(0);
  } catch (error) { console.error(error); clearTimeout(timeout); app.exit(1); }
});
