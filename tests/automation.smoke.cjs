// Full production main/preload/renderer, real HTTP + MCP, hidden isolated profile.
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const root = path.resolve(__dirname, '..');
const dir = fs.mkdtempSync(path.join(root, 'scratch', 'automation-smoke-'));
app.setPath('userData', path.join(dir, 'profile'));
process.env.CUETWIN_USER_DATA = path.join(dir, 'profile');
Object.defineProperty(app, 'isPackaged', { get: () => true });
process.argv.push('--cuetwin-headless');
const fixture = {
  version: 1, savedAt: Date.now(), name: 'Automation Test',
  settings: { width: 1920, height: 1080, fps: 30, aspect: '16:9', resolution: '1080p', plan: 'creator' },
  assets: [], clips: [], tracks: [], transitions: [], playhead: 0, zoom: 1, magnet: true, relink: false,
};
const project = path.join(dir, 'Automation Test.cuetwin.json');
fs.writeFileSync(project, JSON.stringify(fixture));
process.env.CUETWIN_OPEN_PROJECT = project;
process.env.CUETWIN_AUTOMATION_FILE = path.join(dir, 'profile', 'automation.json');
const { request } = require('../electron/automation-client.cjs');
require('../electron/main.cjs');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const timeout = setTimeout(() => { console.error('Automation smoke timeout'); app.exit(1); }, 120000);
app.whenReady().then(async () => {
  try {
    let state;
    for (let i = 0; i < 200; i++) { try { state = await request('/v1/state'); if (state.context.projectPath === project) break; } catch {} await delay(100); }
    assert.equal(state?.context.projectPath, project);
    assert.equal(BrowserWindow.getAllWindows()[0].isVisible(), false);
    const catalog = await request('/v1/tools');
    assert(catalog.tools.some(t => t.name === 'generate_voice'));
    let number = 0;
    const call = async (name, args = {}, context = null) => {
      const s = await request('/v1/state');
      const body = { name, arguments: args, session: s.session, context: context || s.context, requestId: `smoke-command-${++number}` };
      let job = await request('/v1/call', body);
      for (let i = 0; job.status === 'running' && i < 500; i++) { await delay(20); job = await request(`/v1/jobs/${job.id}`); }
      assert.notEqual(job.status, 'running'); return { job, body };
    };
    const original = state.clips.length;
    const added = await call('add_text_clip', { text: 'External AI test', start_seconds: 1 });
    assert.equal(added.job.status, 'completed');
    state = await request('/v1/state'); assert.equal(state.clips.length, original + 1);
    await request('/v1/call', added.body); assert.equal((await request('/v1/state')).clips.length, original + 1);
    assert.equal((await call('add_text_clip', { text: 'stale' }, added.body.context)).job.status, 'failed');
    assert.equal((await call('set_playhead', { seconds: 'bad' })).job.status, 'failed');
    assert.equal((await call('unknown_command')).job.status, 'failed');
    assert.equal((await call('undo')).job.status, 'completed');
    assert.equal((await request('/v1/state')).clips.length, original);
    assert.equal((await call('redo')).job.status, 'completed');
    assert.equal((await call('save_project')).job.status, 'completed');
    const saved = JSON.parse(fs.readFileSync(project));
    assert(saved.clips.some(c => c.text === 'External AI test'));
    await call('set_playhead', { seconds: 1.5 });
    await delay(300);
    const shot = await call('capture_preview');
    assert.equal(shot.job.status, 'completed'); assert(fs.statSync(shot.job.result.path).size > 1000);
    assert.equal(BrowserWindow.getAllWindows()[0].isVisible(), false);
    assert.equal((await call('export_timeline', { path: path.join(dir, 'unsupported.mp4') })).job.status, 'failed');
    const other = path.join(dir, 'Second.cuetwin.json'); fs.writeFileSync(other, JSON.stringify(fixture));
    await call('save_project');
    assert.equal((await call('open_project', { path: other })).job.status, 'completed');
    assert.equal((await request('/v1/state')).context.projectPath, other);
    assert.equal((await call('open_project', { path: project })).job.status, 'completed');
    assert((await request('/v1/state')).clips.some(c => c.text === 'External AI test'));
    assert.equal((await call('open_project', { path: other })).job.status, 'completed');
    const source = path.join(dir, 'source.mp4');
    const ffmpeg = await require('../electron/media.cjs').ffmpegPath();
    require('node:child_process').execFileSync(ffmpeg, ['-y', '-f', 'lavfi', '-i', 'color=c=blue:s=320x180:r=30:d=1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', source], { windowsHide: true, stdio: 'ignore' });
    const imported = await call('import_media', { paths: [source] }); assert.equal(imported.job.status, 'completed', JSON.stringify(imported.job));
    assert.equal((await call('add_media_to_timeline', { asset_id: imported.job.result.assetIds[0], start_seconds: 0 })).job.status, 'completed');
    const beforePicture = await request('/v1/state');
    const picture = beforePicture.clips.find(c => c.kind === 'video');
    const pictureArgs = { track_id: picture.trackId, start_frame: 0, end_frame: 30, clip_ids: [picture.id], ripple: false, shots: [
      { name: 'First cue', asset_id: picture.assetId, source_in_seconds: 0, source_out_seconds: 0.5, duration_frames: 15 },
      { name: 'Second cue', asset_id: picture.assetId, source_in_seconds: 0.5, source_out_seconds: 1, duration_frames: 15 },
    ] };
    const previewPicture = await call('replace_picture_range', { ...pictureArgs, dry_run: true });
    assert.equal(previewPicture.job.status, 'completed', JSON.stringify(previewPicture.job));
    assert.deepEqual((await request('/v1/state')).clips, beforePicture.clips);
    assert.equal((await call('replace_picture_range', pictureArgs)).job.status, 'completed');
    assert.equal((await request('/v1/state')).clips.filter(c => c.kind === 'video').length, 2);
    assert.equal((await call('undo')).job.status, 'completed');
    assert.deepEqual((await request('/v1/state')).clips, beforePicture.clips);
    const target = path.join(dir, 'export.mp4');
    const exported = await call('export_timeline', { path: target });
    assert.equal(exported.job.status, 'completed', JSON.stringify(exported.job));
    assert(fs.statSync(target).size > 1000);
    const hash = require('node:crypto').createHash('sha256').update(fs.readFileSync(target)).digest('hex');
    assert.equal((await call('export_timeline', { path: target })).job.status, 'failed');
    assert.equal(require('node:crypto').createHash('sha256').update(fs.readFileSync(target)).digest('hex'), hash);
    await call('save_project'); await call('open_project', { path: project });
    const child = spawn(process.execPath, [path.join(root, 'electron/automation-mcp.cjs')], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true });
    let output = '', errors = ''; child.stdout.on('data', b => { output += b; }); child.stderr.on('data', b => { errors += b; });
    child.stdin.end([
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } } },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'cuetwin_state', arguments: {} } },
    ].map(x => JSON.stringify(x)).join('\n') + '\n');
    await new Promise(resolve => child.on('close', resolve));
    assert.equal(errors, '');
    const messages = output.trim().split('\n').map(line => JSON.parse(line));
    assert.equal(messages.find(m => m.id === 2).result.tools.length, 5);
    assert.equal(JSON.parse(messages.find(m => m.id === 3).result.content[0].text).context.projectPath, project);
    console.log(JSON.stringify({ ok: true, commands: catalog.tools.length, project, screenshot: shot.job.result.path, export: target, checks: ['hidden full app', 'live state', 'edit', 'retry without duplication', 'stale context rejection', 'schema rejection', 'unknown command', 'undo', 'redo', 'disk save readback', 'app-only capture', 'open project and restore existing tab', 'media import', 'export', 'overwrite rejection', 'MCP initialize/list/state'] }));
    clearTimeout(timeout); app.exit(0);
  } catch (error) { console.error(error); clearTimeout(timeout); app.exit(1); }
});
