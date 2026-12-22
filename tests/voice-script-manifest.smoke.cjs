// Electron integration: real renderer -> preload -> atomic disk write -> file read.
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const { buildSync } = require('esbuild');
const root = path.resolve(__dirname, '..');
fs.mkdirSync(path.join(root, 'scratch'), { recursive: true });
const dir = fs.mkdtempSync(path.join(root, 'scratch', 'script-manifest-'));
app.setPath('userData', path.join(dir, 'profile'));
process.env.CUETWIN_USER_DATA = path.join(dir, 'profile');
process.env.CUETWIN_DATA_ROOT = path.join(dir, 'data');
process.env.CUETWIN_VOICE_ROOT = path.join(dir, 'voice-runtime');
process.env.CUETWIN_AUTOMATION_FILE = path.join(dir, 'profile', 'automation.json');
Object.defineProperty(app, 'isPackaged', { get: () => true });
process.argv.push('--cuetwin-headless');
require('../electron/main.cjs');
const timeout = setTimeout(() => { console.error('Audio Script smoke timeout'); app.exit(1); }, 60000);
app.whenReady().then(async () => {
  try {
    let win;
    for (let n = 0; n < 200; n++) {
      win = BrowserWindow.getAllWindows()[0];
      if (win && await win.webContents.executeJavaScript('Boolean(window.cuetwin?.writeFile)').catch(() => false)) break;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.ok(win);
    const bundle = buildSync({ entryPoints: [path.join(root, 'src/media/voiceGeneration.ts')], bundle: true,
      write: false, platform: 'browser', format: 'iife', globalName: 'ScriptMappingSmoke' });
    await win.webContents.executeJavaScript(bundle.outputFiles[0].text);
    const file = path.join(dir, 'café take.wav');
    fs.writeFileSync(file, Buffer.alloc(44)); // Mapping test only; no synthesis claim.
    const script = 'Café — this clip’s words only. 你好。';
    const voiceGeneration = { kind: 'voice', scriptScope: 'clip', script, scriptSource: 'transcribed', voiceId: 'instant',
      scriptWindow: { startSeconds: 2, durationSeconds: 1 }, createdAt: 0 };
    const asset = { id: 'asset', path: file, url: pathToFileURL(file).href, durationFrames: 300, voiceGeneration };
    const clip = { id: 'clip', assetId: 'asset', trimBefore: 60, durationFrames: 30, voiceGeneration };
    await win.webContents.executeJavaScript(`ScriptMappingSmoke.saveVoiceScriptManifest(${JSON.stringify(asset)}, ${JSON.stringify(clip)})`);
    const saved = JSON.parse(fs.readFileSync(`${file}.script.json`, 'utf8'));
    assert.equal(saved.script, script);
    assert.equal(saved.scriptSource, 'transcribed');
    assert.equal(saved.scriptScope, 'clip');
    assert.deepEqual(saved.scriptWindow, voiceGeneration.scriptWindow);
    const imported = await win.webContents.executeJavaScript(`window.cuetwin.automationMediaFiles([${JSON.stringify(file)}])`);
    assert.equal(imported[0].voiceGeneration.script, script);
    assert.deepEqual(imported[0].voiceGeneration.scriptWindow, voiceGeneration.scriptWindow);
    const projectPath = path.join(dir, 'other-project', 'other.cuetwin.json');
    fs.mkdirSync(path.dirname(projectPath), { recursive: true });
    fs.writeFileSync(projectPath, '{}');
    const adopted = await win.webContents.executeJavaScript(`window.cuetwin.adoptIntoProject(${JSON.stringify({ projectPath, sourcePath: file, kind: 'voiceover' })})`);
    assert.equal(adopted.ok, true, adopted.error);
    assert.equal(adopted.copied, true);
    const recovery = JSON.parse(fs.readFileSync(`${adopted.path}.script.json`, 'utf8'));
    assert.equal(recovery.script, script);
    assert.deepEqual(recovery.scriptWindow, voiceGeneration.scriptWindow);
    assert.equal(recovery.clipId, null);
    assert.equal(recovery.assetId, null);
    const checks = await win.webContents.executeJavaScript(`(() => {
      const asset = ${JSON.stringify(asset)}, clip = ${JSON.stringify(clip)};
      return { same: ScriptMappingSmoke.scriptForClipEditor(clip, [asset], 30),
        afterTrim: ScriptMappingSmoke.scriptForClipEditor({...clip, trimBefore: 61, durationFrames: 29}, [asset], 30),
        needsDetect: ScriptMappingSmoke.clipScriptNeedsDetect({...clip, durationFrames: 15}, [asset], 30) };
    })()`);
    assert.equal(checks.same, script); assert.equal(checks.afterTrim, ''); assert.equal(checks.needsDetect, true);
    console.log(JSON.stringify({ ok: true, electron: process.versions.electron, directory: dir,
      checks: ['real atomic manifest IPC write', 'Unicode script readback', 'transcription label preserved', 'matching source region retained', 'trim/split requires detection', 'file import restores mapping', 'project adoption copies recovery with fresh IDs'] }));
    clearTimeout(timeout); app.exit(0);
  } catch (error) { console.error(error); clearTimeout(timeout); app.exit(1); }
});
