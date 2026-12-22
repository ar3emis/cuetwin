const { app, BrowserWindow, shell } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const root = path.resolve(__dirname, '..');
fs.mkdirSync(path.join(root, 'scratch'), { recursive: true });
const dir = fs.mkdtempSync(path.join(root, 'scratch', 'renderer-security-'));
app.setPath('userData', path.join(dir, 'profile'));
process.env.CUETWIN_USER_DATA = path.join(dir, 'profile');
process.env.CUETWIN_DATA_ROOT = path.join(dir, 'data');
process.env.CUETWIN_VOICE_ROOT = path.join(dir, 'data', 'voice-runtime');
process.env.CUETWIN_AUTOMATION_FILE = path.join(dir, 'profile', 'automation.json');
Object.defineProperty(app, 'isPackaged', { get: () => true });
process.argv.push('--cuetwin-headless');
const external = [];
shell.openExternal = async url => { external.push(url); };
require('../electron/main.cjs');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const timeout = setTimeout(() => { console.error('Renderer security smoke timed out'); app.exit(1); }, 90000);
const server = http.createServer((req, res) => {
  if (req.url === '/allowed') res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Content-Type', 'application/json');
  res.end('{"ok":true}');
});
app.whenReady().then(async () => {
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    let win;
    for (let attempt = 0; attempt < 300; attempt++) {
      win = BrowserWindow.getAllWindows()[0];
      if (win && await win.webContents.executeJavaScript('Boolean(window.cuetwin?.licenseStatus && document.querySelector(".topbar"))').catch(() => false)) break;
      await delay(100);
    }
    assert.ok(win);
    const prefs = win.webContents.getLastWebPreferences();
    assert.equal(prefs.sandbox, true);
    assert.equal(prefs.webSecurity, true);
    assert.equal(prefs.contextIsolation, true);
    const evaluate = code => win.webContents.executeJavaScript(code);
    assert.equal(await evaluate('typeof require'), 'undefined');
    assert.equal((await evaluate('window.cuetwin.licenseStatus()')).tier, 'free');
    const base = `http://127.0.0.1:${server.address().port}`;
    assert.equal(await evaluate(`fetch(${JSON.stringify(base+'/allowed')}).then(r=>r.json()).then(r=>r.ok)`), true);
    // Electron file documents retain special origin privileges. Record this
    // limitation instead of mistaking webSecurity=true for full origin isolation.
    const fileOriginReadsWithoutCors = await evaluate(`fetch(${JSON.stringify(base+'/blocked')}).then(()=>true,()=>false)`);
    const wav = path.join(dir, 'silence.wav');
    const header = Buffer.alloc(44);
    header.write('RIFF'); header.writeUInt32LE(36+48000,4); header.write('WAVEfmt ',8); header.writeUInt32LE(16,16);
    header.writeUInt16LE(1,20); header.writeUInt16LE(1,22); header.writeUInt32LE(24000,24); header.writeUInt32LE(48000,28);
    header.writeUInt16LE(2,32); header.writeUInt16LE(16,34); header.write('data',36); header.writeUInt32LE(48000,40);
    fs.writeFileSync(wav, Buffer.concat([header, Buffer.alloc(48000)]));
    const fileUrl = pathToFileURL(wav).href;
    const fileBytes = await evaluate(`fetch(${JSON.stringify(fileUrl)}).then(r=>r.arrayBuffer()).then(b=>b.byteLength)`);
    assert.equal(fileBytes, 48044);
    const seconds = await evaluate(`new Promise((resolve,reject)=>{const a=new Audio();a.onloadedmetadata=()=>resolve(a.duration);a.onerror=()=>reject(new Error('Local audio failed'));a.src=${JSON.stringify(fileUrl)};})`);
    assert.equal(seconds, 1);
    const entry = win.webContents.getURL();
    await evaluate(`window.open('https://example.test/cuetwin-help'); window.open('file:///C:/Windows/notepad.exe');`);
    await delay(100);
    assert.equal(BrowserWindow.getAllWindows().length, 1);
    assert.deepEqual(external, ['https://example.test/cuetwin-help']);
    await evaluate(`location.href = 'file:///C:/Windows/notepad.exe'`).catch(() => undefined);
    await delay(100);
    assert.equal(win.webContents.getURL(), entry);
    const report = { ok: true, electron: process.versions.electron, fileOriginReadsWithoutCors, checks: ['sandbox', 'web security enabled', 'isolated preload IPC', 'allowed model CORS', 'local file fetch', 'local audio metadata', 'external browser URL validation', 'popup denial', 'navigation denial'], directory: dir };
    fs.writeFileSync(path.join(dir, 'report.json'), JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report));
    clearTimeout(timeout); server.close(); app.exit(0);
  } catch (error) { console.error(error); clearTimeout(timeout); server.close(); app.exit(1); }
});
