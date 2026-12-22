// Exercise the production renderer's keyboard listener in an isolated project.
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');
const root = path.resolve(__dirname, '..');
const dir = fs.mkdtempSync(path.join(root, 'scratch', 'ripple-delete-smoke-'));
// The normal project loader drops orphan media clips. Use playable fixtures.
const source = path.join(dir, 'source.mp4');
execFileSync(path.join(root, 'bundled-ffmpeg', 'ffmpeg.exe'), [
  '-y', '-f', 'lavfi', '-i', 'color=c=blue:s=32x32:r=30:d=16',
  '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=mono', '-shortest',
  '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', source,
], { windowsHide: true, stdio: 'ignore' });
process.env.CUETWIN_USER_DATA = path.join(dir, 'profile');
process.env.CUETWIN_AUTOMATION_FILE = path.join(dir, 'profile', 'automation.json');
app.setPath('userData', process.env.CUETWIN_USER_DATA);
Object.defineProperty(app, 'isPackaged', { get: () => true });
process.argv.push('--cuetwin-headless');
const tracks = [
  { id: 'a', name: 'Audio', kind: 'audio' },
  { id: 'v', name: 'Video', kind: 'video' },
  { id: 'm', name: 'Magnetic video', kind: 'video', magnet: true },
];
const clips = tracks.flatMap(t => [
  ['before', 100, 100], ['gone', 200, 80], ['next', 280, 40], ['tail', 320, 50], ['island', 400, 60],
].map(([name, startFrame, durationFrames]) => ({
  id: `${t.id}-${name}`, name, kind: t.kind, trackId: t.id,
  src: pathToFileURL(source).href,
  startFrame, durationFrames, trimBefore: 0, volume: 1,
})));
const project = path.join(dir, 'Ripple delete.cuetwin.json');
fs.writeFileSync(project, JSON.stringify({
  version: 1, savedAt: Date.now(), name: 'Ripple delete test',
  settings: { width: 1280, height: 720, fps: 30, aspect: '16:9', resolution: '720p', plan: 'creator' },
  assets: [], tracks, clips, transitions: [], playhead: 0, zoom: 1, magnet: false, relink: false,
  activeSequenceId: 'sequence-root',
  sequences: [{ id: 'sequence-root', name: 'Main', role: 'timeline', tracks, clips, transitions: [], dividers: [] }],
}));
process.env.CUETWIN_OPEN_PROJECT = project;
const { request } = require('../electron/automation-client.cjs');
require('../electron/main.cjs');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const timeout = setTimeout(() => { console.error('Ripple keyboard smoke timed out'); app.exit(1); }, 60000);
app.whenReady().then(async () => {
  try {
    let state;
    for (let i = 0; i < 200; i++) {
      try { state = await request('/v1/state'); if (state.context.projectPath === project) break; } catch {}
      await delay(100);
    }
    assert.equal(state?.context.projectPath, project);
    const win = BrowserWindow.getAllWindows().find(w => !w.isDestroyed());
    assert.equal(win.isVisible(), false);
    let number = 0;
    const call = async (name, args = {}) => {
      const s = await request('/v1/state');
      let job = await request('/v1/call', {
        name, arguments: args, session: s.session, context: s.context,
        requestId: `ripple-smoke-${++number}`,
      });
      for (let i = 0; job.status === 'running' && i < 100; i++) {
        await delay(20); job = await request(`/v1/jobs/${job.id}`);
      }
      assert.equal(job.status, 'completed', JSON.stringify(job));
    };
    for (const tid of ['a', 'v', 'm']) {
      // Exact placement restores a gap even if load-time magnet packing ran.
      await call('place_clips', { clips: clips.filter(c => c.trackId === tid).map(c => ({
        clip_id: c.id, start_seconds: c.startFrame / 30,
      })) });
      await call('select_clips', { clip_ids: [`${tid}-gone`] });
      await win.webContents.executeJavaScript(`
        document.activeElement?.blur();
        window.dispatchEvent(new KeyboardEvent('keydown', {
          key: 'Delete', code: 'Delete', shiftKey: true, bubbles: true, cancelable: true,
        }));
      `);
      let s;
      for (let i = 0; i < 100; i++) {
        s = await request('/v1/state');
        if (!s.clips.some(c => c.id === `${tid}-gone`)) break;
        await delay(20);
      }
      const get = name => s.clips.find(c => c.id === `${tid}-${name}`);
      assert.equal(get('gone'), undefined, `${tid}: Shift+Delete reached deletion`);
      assert.equal(get('before').startFrame, 100);
      assert.equal(get('next').startFrame, 200);
      assert.equal(get('tail').startFrame, 240);
      assert.equal(get('island').startFrame, tid === 'm' ? 290 : 400);
      await call('undo');
      const restored = await request('/v1/state');
      assert.equal(restored.clips.find(c => c.id === `${tid}-gone`).startFrame, 200);
    }
    console.log(JSON.stringify({ ok: true, project, checks: ['production keydown listener', 'audio adjacent chain', 'video magnet off', 'video row magnet on', 'islands stay', 'undo'] }));
    clearTimeout(timeout); app.exit(0);
  } catch (error) { console.error(error); clearTimeout(timeout); app.exit(1); }
});
