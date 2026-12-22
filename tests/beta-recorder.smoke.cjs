// Production main/preload/renderer with fake Chromium microphone input.
// Only the voice backend is mocked; recording and saving use real app IPC.
const { app, BrowserWindow, ipcMain } = require('electron');
process.on('uncaughtException', error => { console.error(error); app.exit(1); });
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const root = path.resolve(__dirname, '..');
fs.mkdirSync(path.join(root, 'scratch'), { recursive: true });
const dir = fs.mkdtempSync(path.join(root, 'scratch', 'beta-recorder-'));
const profile = path.join(dir, 'profile');
process.env.CUETWIN_USER_DATA = profile;
process.env.CUETWIN_DATA_ROOT = path.join(dir, 'data');
process.env.CUETWIN_AUTOMATION_FILE = path.join(profile, 'automation.json');
const project = path.join(dir, 'Recorder.cuetwin.json');
fs.writeFileSync(project, JSON.stringify({ version: 1, name: 'Recorder', settings: { width: 1920, height: 1080, fps: 30, aspect: '16:9', resolution: '1080p' }, assets: [], clips: [], tracks: [], transitions: [] }));
process.env.CUETWIN_OPEN_PROJECT = project;
Object.defineProperty(app, 'isPackaged', { get: () => true });
app.disableHardwareAcceleration();
app.commandLine.appendSwitch('use-fake-device-for-media-stream');
app.commandLine.appendSwitch('use-fake-ui-for-media-stream');
const microphone = path.join(dir, 'microphone.wav');
execFileSync(path.join(root, 'bundled-ffmpeg', 'ffmpeg.exe'), ['-y', '-f', 'lavfi', '-i', 'sine=frequency=220:sample_rate=48000:duration=12', '-af', 'volume=4', '-c:a', 'pcm_s16le', microphone], { windowsHide: true, stdio: 'ignore' });
app.commandLine.appendSwitch('use-file-for-fake-audio-capture', microphone);
process.argv.push('--cuetwin-headless');
require('../electron/main.cjs');
ipcMain.removeHandler('voice:ensureRunning');
ipcMain.handle('voice:ensureRunning', () => ({ ok: true }));
ipcMain.removeHandler('voice:request');
ipcMain.handle('voice:request', (_event, payload) => {
  assert.equal(payload.method || 'GET', 'GET', 'Recorder smoke must not call a real clone/training operation');
  const value = payload.route === '/voices' ? { voices: [], default: '' } : { status: 'missing', installed: false, model_ready: false, model_gb: 0 };
  return { ok: true, status: 200, contentType: 'application/json', bodyBase64: Buffer.from(JSON.stringify(value)).toString('base64') };
});
const { request } = require('../electron/automation-client.cjs');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const deadline = setTimeout(() => { console.error('Production recorder smoke timed out'); app.exit(1); }, 120000);
app.whenReady().then(async () => {
  let win;
  try {
    let state;
    for (let attempt = 0; attempt < 300; attempt++) {
      try { state = await request('/v1/state'); if (state.context.projectPath === project) break; } catch {}
      await delay(100);
    }
    assert.equal(state?.context.projectPath, project);
    win = BrowserWindow.getAllWindows()[0];
    assert.equal(win.isVisible(), false);
    assert.equal(win.webContents.getLastWebPreferences().sandbox, true);
    win.webContents.setBackgroundThrottling(false);
    const details = await win.webContents.executeJavaScript(`(async () => {
      const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
      const button = label => [...document.querySelectorAll('button')].find(item => item.textContent.trim() === label);
      const until = async (predicate, label) => { for (let attempt=0; attempt<200; attempt++) { if (predicate()) return; await delay(50); } throw new Error('Waiting for '+label); };
      const click = async label => { await until(() => button(label) && !button(label).disabled, label); button(label).click(); await delay(100); };
      await click('Studio'); await click('Instant clone');
      const originalGet = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
      let stream;
      navigator.mediaDevices.getUserMedia = async options => { stream = await originalGet(options); return stream; };
      for (let take=1; take<=2; take++) {
        await click('Record sample');
        await until(() => button('Stop & add sample'), 'recording');
        await delay(1200);
        await click('Stop & add sample');
        await until(() => document.querySelectorAll('.voice-file-row').length === take && button('Record sample') && !button('Record sample').disabled, 'saved take '+take);
        if (!stream.getTracks().every(track => track.readyState === 'ended')) throw new Error('Microphone left active after saving');
      }
      const audio = document.querySelector('.voice-file-row audio');
      await audio.play(); await delay(250);
      if (audio.paused || audio.currentTime <= 0) throw new Error('Saved sample cannot play');
      audio.pause();
      const files = [...document.querySelectorAll('.voice-file-row audio')].map(item => item.currentSrc || item.src);
      await click('Back to editor');
      return { files, checks: ['production sandbox/preload', 'two microphone takes saved', 'microphone tracks stop', 'saved sample plays', 'return to editor'] };
    })()`);
    const stateAfter = await request('/v1/state');
    assert.equal(stateAfter.clips.length, state.clips.length);
    assert.equal(stateAfter.assets.length, state.assets.length);
    const recordings = fs.readdirSync(path.join(profile, 'recordings'));
    assert.equal(recordings.length, 2);
    assert.notEqual(recordings[0], recordings[1]);
    for (const file of recordings) assert(fs.statSync(path.join(profile, 'recordings', file)).size > 100);
    const report = { ok: true, directory: dir, ...details, checks: [...details.checks, 'unique files on disk', 'timeline and library unchanged'] };
    fs.writeFileSync(path.join(dir, 'report.json'), JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report)); clearTimeout(deadline); app.exit(0);
  } catch (error) {
    console.error(error);
    if (win && !win.isDestroyed()) {
      const content = await win.webContents.executeJavaScript('document.body.innerText').catch(() => 'Renderer unavailable');
      fs.writeFileSync(path.join(dir, 'failure.txt'), String(content));
    }
    clearTimeout(deadline); app.exit(1);
  }
});
