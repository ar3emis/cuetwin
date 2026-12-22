// Full production renderer + real preload/IPC; native dialogs choose isolated fixture paths.
// Run after npm run build: electron tests/project-pack.electron.cjs
const { app, BrowserWindow, dialog, Menu } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');
const root = path.resolve(__dirname, '..');
const appRootIndex = process.argv.indexOf('--app-root');
const appRoot = appRootIndex >= 0 ? path.resolve(process.argv[appRootIndex + 1]) : root;
const dir = fs.mkdtempSync(path.join(root, 'scratch', 'cuepack-ui-'));
const profile = path.join(dir, 'profile'); fs.mkdirSync(profile);
process.env.CUETWIN_USER_DATA = profile;
process.env.CUETWIN_DATA_ROOT = path.join(dir, 'runtime');
process.env.CUETWIN_USE_DIST = '1';
process.argv.push('--cuetwin-headless');
app.setPath('userData', profile);
app.commandLine.appendSwitch('force-device-scale-factor', '1');
fs.writeFileSync(path.join(profile, 'model-setup.json'), JSON.stringify({ dismissed: true }));

const sourceDir = path.join(dir, 'source', 'CuePack Demo');
for (const sub of ['media/Scenes', 'voiceover', 'media/Stills']) fs.mkdirSync(path.join(sourceDir, sub), { recursive: true });
const ffmpeg = path.join(root, 'bundled-ffmpeg', 'ffmpeg.exe');
const video = path.join(sourceDir, 'media', 'Scenes', 'test-pattern.mp4');
const audio = path.join(sourceDir, 'voiceover', 'tone.wav');
const image = path.join(sourceDir, 'media', 'Stills', 'red.png');
const ff = args => execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', ...args], { windowsHide: true });
ff(['-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=30', '-t', '2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', video]);
ff(['-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', audio]);
ff(['-f', 'lavfi', '-i', 'color=c=tomato:s=240x140', '-frames:v', '1', image]);
const script = 'CuePack script metadata survives the transfer.';
const generation = { kind: 'voice', script, scriptScope: 'clip', scriptSource: 'typed', voiceId: 'test' };
fs.writeFileSync(`${audio}.script.json`, JSON.stringify({ version: 1, audioPath: audio, ...generation }));
const assets = [video, audio, image].map((file, index) => ({
  id: `asset-${index}`, name: path.basename(file), path: file, url: pathToFileURL(file).href,
  kind: ['video', 'audio', 'image'][index], durationFrames: 60, width: 320, height: 180, fps: 30,
  hasAudio: index === 1, probed: true, thumbColor: '#3dd6c6', folderId: 'nested',
  ...(index === 1 ? { voiceGeneration: generation } : {}),
}));
const tracks = [{ id: 'v', kind: 'video', name: 'V1', locked: false, muted: false }, { id: 'a', kind: 'audio', name: 'A1', locked: false, muted: true }];
const clips = assets.slice(0, 2).map((asset, index) => ({
  id: `clip-${index}`, assetId: asset.id, kind: asset.kind, trackId: index ? 'a' : 'v', name: asset.name,
  src: asset.url, startFrame: 0, durationFrames: 60, trimBefore: 0, volume: 1, color: asset.thumbColor,
  ...(index ? { voiceGeneration: generation } : {}),
}));
const project = { version: 1, savedAt: Date.now(), name: 'CuePack Demo',
  settings: { width: 1280, height: 720, fps: 30, aspect: '16:9', resolution: '720p', background: '#000000' },
  assets, tracks, clips, transitions: [], dividers: [], playhead: 15, zoom: 2, magnet: false, relink: false,
  mediaFolders: [{ id: 'root', name: 'Sources', parentId: null, order: 0 }, { id: 'nested', name: 'Day 1', parentId: 'root', order: 0 }],
  sequences: [{ id: 'main', name: 'Main', kind: 'timeline', tracks, clips, transitions: [] },
    { id: 'stills', name: 'Stills', kind: 'timeline', tracks, clips: [{ ...clips[0], id: 'still-clip', assetId: 'asset-2', kind: 'image', src: assets[2].url }], transitions: [] }],
  activeSequenceId: 'main', aiMessages: [], dismissedMediaPaths: [], dismissedCaptureIds: [] };
const projectPath = path.join(sourceDir, 'CuePack Demo.cuetwin.json');
fs.writeFileSync(projectPath, JSON.stringify(project));
process.env.CUETWIN_OPEN_PROJECT = projectPath;
const bundlePath = path.join(dir, 'Transfer.CuePack');
const destination = path.join(dir, 'imported'); fs.mkdirSync(destination);
const secondPack = path.join(dir, 'Reexport.CuePack');
const cancelledPack = path.join(dir, 'Cancelled.CuePack');
const failedPack = path.join(dir, 'MissingMedia.CuePack');
const saveTargets = [cancelledPack, bundlePath.replace(/\.CuePack$/, ''), secondPack, failedPack];
const dialogCalls = [];
let releaseFirstDialog;
dialog.showSaveDialog = async (_window, options) => {
  dialogCalls.push(options.title);
  assert.deepEqual(options.filters[0].extensions, ['CuePack']);
  const result = { canceled: false, filePath: saveTargets.shift() };
  if (dialogCalls.length === 1) return new Promise(resolve => { releaseFirstDialog = () => resolve(result); });
  return result;
};
dialog.showOpenDialog = async (_window, options) => {
  dialogCalls.push(options.title);
  return { canceled: false, filePaths: [options.properties.includes('openDirectory') ? destination : bundlePath] };
};

let done = false;
const finish = (ok, detail) => {
  if (done) return; done = true;
  fs.writeFileSync(path.join(dir, 'result.json'), JSON.stringify({ ok, detail, dir }, null, 2));
  console.log(JSON.stringify({ ok, detail, dir }));
  if (!ok || !process.argv.includes('--keep-open')) app.exit(ok ? 0 : 1);
};
const waitFor = async (predicate, label) => {
  for (let i = 0; i < 300; i++) {
    if (await predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error(`Timed out: ${label}`);
};

app.on('browser-window-created', (_event, win) => {
  if (BrowserWindow.getAllWindows().length !== 1) return;
  win.webContents.setBackgroundThrottling(false);
  win.webContents.once('did-finish-load', async () => {
    try {
      const js = code => win.webContents.executeJavaScript(code, true);
      const mouseClick = async selector => {
        const point = await js(`(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return {x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2)}; })()`);
        win.webContents.sendInputEvent({ type: 'mouseDown', button: 'left', clickCount: 1, ...point });
        win.webContents.sendInputEvent({ type: 'mouseUp', button: 'left', clickCount: 1, ...point });
        await new Promise(resolve => setTimeout(resolve, 100));
      };
      await waitFor(() => js(`document.querySelector('.project-pack-menu') && localStorage.getItem('cuetwin_opened_path') === ${JSON.stringify(projectPath)}`), 'project startup');
      win.setSize(1500, 950); win.setTitle('CueTwin — CuePack QA');
      if (process.argv.includes('--keep-open')) win.show();
      await js(`document.querySelector('.project-pack-menu summary').click()`);
      const visible = await js(`(() => {
        const button = document.querySelector('.project-pack-options button');
        const r = button.getBoundingClientRect();
        return button.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
      })()`);
      assert.equal(visible, true, 'Project menu must not be clipped by the toolbar');
      fs.writeFileSync(path.join(dir, 'menu.png'), (await win.webContents.capturePage()).toPNG());
      await js(`(() => {
        document.querySelector('.project-pack-menu').open = false;
        const input = document.querySelector('.topbar-title');
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, 'CuePack unsaved edit');
        input.dispatchEvent(new Event('input', {bubbles:true}));
      })()`);
      await new Promise(resolve => setTimeout(resolve, 100));
      await js(`[...document.querySelectorAll('button')].find(b => b.textContent.trim() === '+ Text').click()`);
      await new Promise(resolve => setTimeout(resolve, 100));
      await js(`void window.cuetwin.onProjectPackProgress(progress => { window.qaPackProgress = progress; })`);
      await mouseClick('.project-pack-menu summary');
      await mouseClick('.project-pack-options button');
      await waitFor(() => js(`window.qaPackProgress?.phase === 'choosing' && document.querySelector('.project-pack-menu summary').textContent.includes('Choose a location')`), 'feedback while Save dialog is pending');
      assert.equal(await js(`document.body.textContent.includes('Choose where to save the CuePack in the Save dialog.')`), true);
      await js(`void (window.qaProgressNode = [...document.querySelectorAll('.toast')].find(t => t.textContent.includes('Exporting project (.CuePack)')))`);
      const jobId = await js(`window.qaPackProgress.jobId`);
      for (const progress of [41, 52, 63]) {
        win.webContents.send('projectPack:progress', { jobId, phase: 'exporting', progress, fileName: 'media/Scenes/test-pattern.mp4', bundleName: 'Transfer.CuePack' });
        await waitFor(() => js(`document.querySelector('.project-pack-menu summary').textContent.includes('${progress}%')`), 'visible transfer percentage');
        assert.equal(await js(`window.qaProgressNode.isConnected`), true, 'Progress must update the same notice without restarting its fade');
      }
      await new Promise(resolve => setTimeout(resolve, 300));
      fs.writeFileSync(path.join(dir, 'progress.png'), (await win.webContents.capturePage(undefined, { stayAwake: true })).toPNG());
      await mouseClick('.project-pack-menu summary');
      await mouseClick('.project-pack-options button:last-child');
      releaseFirstDialog();
      await waitFor(() => js(`document.body.textContent.includes('Project transfer cancelled.') && !document.querySelector('.project-pack-options button').disabled`), 'cancel confirmation and controls recover');
      assert.equal(fs.existsSync(cancelledPack), false);
      await mouseClick('.project-pack-menu summary');
      await mouseClick('.project-pack-options button');
      await waitFor(() => fs.existsSync(bundlePath), 'toolbar export');
      await waitFor(() => js(`document.body.textContent.includes('CuePack ready')`), 'export completion');
      const fileMenu = Menu.getApplicationMenu().items.find(item => item.label === 'File');
      const importItem = fileMenu.submenu.items.find(item => item.label === 'Import Project (.CuePack)...');
      assert.ok(importItem, 'Native File menu exposes import');
      importItem.click();
      await waitFor(() => js(`(localStorage.getItem('cuetwin_opened_path') || '').startsWith(${JSON.stringify(destination + path.sep)})`), 'import opens in a new tab');
      await waitFor(() => js(`document.body.textContent.includes('Project imported')`), 'import completion');
      const importedPath = await js(`localStorage.getItem('cuetwin_opened_path')`);
      const imported = JSON.parse(fs.readFileSync(importedPath, 'utf8'));
      assert.equal(imported.assets.length, 3);
      assert.equal(imported.sequences.length, 2);
      assert.ok(imported.clips.some(clip => clip.text === 'CuePack unsaved edit'), 'Current unsaved edits are included');
      assert.equal(imported.assets[1].voiceGeneration.script, script);
      assert.deepEqual(imported.mediaFolders, project.mediaFolders);
      for (const asset of imported.assets) assert.equal(fs.existsSync(asset.path), true);
      assert.equal(await js(`document.querySelectorAll('.project-tab').length`), 2);
      await waitFor(() => js(`[...document.querySelectorAll('video')].some(v => v.readyState >= 2 && !v.error)`), 'restored video decodes in the preview');
      fs.writeFileSync(path.join(dir, 'imported.png'), (await win.webContents.capturePage()).toPNG());
      const exportItem = fileMenu.submenu.items.find(item => item.label === 'Export Project (.CuePack)...');
      exportItem.click();
      await waitFor(() => fs.existsSync(secondPack), 'native File menu export');
      const audited = await require(path.join(appRoot, 'electron', 'projectPack.cjs')).importProjectPack({ inputPath: secondPack, destination: path.join(dir, 'audit') });
      assert.equal(audited.project.assets.length, 3, 'Live hydrated editor preserves all imported assets');
      assert.ok(audited.project.clips.some(clip => clip.text === 'CuePack unsaved edit'));
      await waitFor(() => js(`!document.querySelector('.project-pack-options button').disabled`), 're-export controls recover');
      const missing = imported.assets[1].path;
      fs.renameSync(missing, `${missing}.test-missing`);
      try {
        exportItem.click();
        await waitFor(() => js(`document.querySelector('.toast-error.toast-persist')?.textContent.includes('Project transfer failed')`), 'persistent missing-media error');
        assert.equal(await js(`document.querySelector('.project-pack-options button').disabled`), false);
        assert.equal(fs.existsSync(failedPack), false);
      } finally { fs.renameSync(`${missing}.test-missing`, missing); }
      finish(true, { fileCount: audited.fileCount, assets: 3, sequences: 2, unsavedEdits: true, previewDecoded: true,
        immediateDialogFeedback: true, stableProgressNotice: true, toolbarPercentage: true, cancellation: true, persistentErrors: true, dialogCalls, importedPath });
    } catch (error) { finish(false, error.stack || error.message); }
  });
});
require(path.join(appRoot, 'electron', 'main.cjs'));
setTimeout(() => finish(false, 'CuePack app test exceeded 90 seconds.'), 90000).unref();
