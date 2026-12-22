'use strict';
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ct-capture-save-'));
app.setPath('userData', path.join(dir, 'profile'));
const capture = require('../electron/capture.cjs');
const { writeGuardedFileAsync } = require('../electron/projectWriteGuard.cjs');

app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, webPreferences: { backgroundThrottling: false } });
  await win.loadURL('data:text/html,<body>recording save regression<script>window.ticks=0;setInterval(()=>{window.ticks++;document.body.textContent=window.ticks},10)</script>');
  const file = path.join(dir, 'Test.cuetwin.json');
  const project = revision => ({ version: 1, revision, clips: Array.from({ length: 30 }, (_, i) => ({ id: 'clip-' + i })) });
  fs.writeFileSync(file, JSON.stringify(project(0)));
  const started = capture.begin({ projectPath: file, name: 'regression', container: 'webm', fps: 60 });
  assert.equal(started.ok, true);
  const originalFsync = fs.fsync;
  // A busy recording drive holds the flush for a quarter second. The native
  // renderer and its IPC must still advance while Stop waits for durability.
  fs.fsync = (fd, callback) => setTimeout(() => originalFsync(fd, callback), 250);
  let beats = 0;
  const timer = setInterval(() => { beats++; }, 10);
  const chunks = Array.from({ length: 12 }, (_, i) => Buffer.alloc(256 * 1024, i));
  const startTicks = await win.webContents.executeJavaScript('window.ticks');
  try {
    const writes = chunks.map(buffer => capture.append(started.id, buffer));
    const saves = [1, 2, 3].map(revision => writeGuardedFileAsync(file, Buffer.from(JSON.stringify(project(revision)))));
    const finishing = capture.finish(started.id, null, { durationSeconds: 2 });
    assert.ok((await Promise.all([...writes, ...saves])).every(result => result.ok));
    const finished = await finishing;
    assert.equal(finished.ok, true);
    assert.deepEqual(fs.readFileSync(finished.path), Buffer.concat(chunks));
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).revision, 3);
    const endTicks = await win.webContents.executeJavaScript('window.ticks');
    assert.ok(beats >= 10, 'main event loop must run during disk flush');
    assert.ok(endTicks - startTicks >= 10, 'renderer must advance during recording and saves');
    const result = { ok: true, bytes: chunks.reduce((n, b) => n + b.length, 0), mainBeats: beats, rendererTicks: endTicks - startTicks };
    fs.writeFileSync(path.join(__dirname, '..', 'scratch', 'capture-save.result.json'), JSON.stringify(result, null, 2));
    console.log(JSON.stringify(result));
  } finally {
    fs.fsync = originalFsync;
    clearInterval(timer);
    win.destroy();
  }
  app.exit(0);
}).catch(error => { console.error(error.stack); app.exit(1); });
