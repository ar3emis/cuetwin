/**
 * Background editors, end to end in real Electron with the built renderer.
 *
 * Automation that names a project the user is not looking at must edit it in a
 * hidden editor of its own: open it from disk, run the normal tools, save after
 * every change, keep its own localStorage (the "open project" key decides where
 * voice takes are written), and hand the project back cleanly.
 *
 * Runs against a COPY of a project file; nothing the user has open is touched.
 *   electron tests/automation-worker.electron.cjs <project.cuetwin.json>
 * Needs `npm run build` first (it loads dist/index.html#automation-worker).
 */
const { app, BrowserWindow, ipcMain, session } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cuetwin-worker-test-'));
app.setPath('userData', path.join(dir, 'profile'));
const root = path.resolve(__dirname, '..');
const resultPath = path.join(root, 'scratch-worker-test.result.json');
const log = [];
const note = (m) => { log.push(m); console.log(m); };

function finish(ok, detail) {
  try { fs.writeFileSync(resultPath, JSON.stringify({ ok, detail: String(detail), log, at: new Date().toISOString() }, null, 1)); }
  finally { app.exit(ok ? 0 : 1); }
}
process.on('uncaughtException', (error) => finish(false, error.stack || String(error)));
process.on('unhandledRejection', (error) => finish(false, (error && error.stack) || String(error)));
setTimeout(() => finish(false, 'worker test timed out'), 180000).unref();
const expect = (cond, message) => { if (!cond) throw new Error(message); note(`ok - ${message}`); };

app.whenReady().then(async () => {
  const source = process.argv.find((a) => /\.cuetwin\.json$/i.test(a));
  if (!source || !fs.existsSync(source)) return finish(false, 'pass a .cuetwin.json to copy');
  const project = path.join(dir, 'Copy', 'Copy.cuetwin.json');
  fs.mkdirSync(path.dirname(project), { recursive: true });
  fs.copyFileSync(source, project);
  const before = JSON.parse(fs.readFileSync(project, 'utf8'));

  // The few main-process handlers the worker's boot and these tools use.
  const { writeGuardedFile } = require('../electron/projectWriteGuard.cjs');
  ipcMain.handle('project:openRecent', async (_e, target) => ({ ok: true, path: target, project: JSON.parse(fs.readFileSync(target, 'utf8')) }));
  ipcMain.handle('fs:writeFile', async (_e, filePath, b64) => writeGuardedFile(filePath, Buffer.from(b64, 'base64')));

  // The editor window's storage, as main would copy it into the worker.
  const editorStorage = { cuetwin_selected_voice: 'sameek', cuetwin_opened_path: 'C:/some/other/front.cuetwin.json', cuetwin_project_v1: '{}' };
  const saved = [];
  const pool = require('../electron/automationWorkers.cjs').createWorkerPool({
    BrowserWindow, session, ipcMain,
    preload: path.join(root, 'electron', 'preload.cjs'),
    loadWorker: (win) => win.loadFile(path.join(root, 'dist', 'index.html'), { hash: 'automation-worker' }),
    getEditorStorage: () => editorStorage,
    onSaved: (p) => saved.push(p),
  });
  const frontCalls = [];
  const { createAutomationServer } = require('../electron/automation.cjs');
  const api = await createAutomationServer({
    userData: path.join(dir, 'profile'),
    // The "front" editor: must never be reached by a background command.
    dispatch: (method, body) => { frontCalls.push(`${method}:${body && body.name}`); return { context: { projectPath: 'C:/front.cuetwin.json', revision: 0 } }; },
    route: (p) => pool.lane(p),
  });
  const { url, token, session: sid } = api.discovery;
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const state = async () => {
    const res = await fetch(`${url}/v1/state?project=${encodeURIComponent(project)}`, { headers });
    const body = await res.json();
    if (!res.ok) throw new Error(`state ${res.status}: ${body.error}`);
    return body;
  };
  let n = 0;
  const call = async (name, args, legacy = false) => {
    const st = await state();
    const res = await fetch(`${url}/v1/call`, { method: 'POST', headers, body: JSON.stringify({ name, arguments: args, session: sid, ...(legacy ? {} : { project }), context: st.context, requestId: `worker-test-${++n}-${Date.now()}` }) });
    let job = await res.json();
    if (res.status !== 202) throw new Error(`${name}: HTTP ${res.status} ${job.error}`);
    while (job.status === 'running') {
      await new Promise((r) => setTimeout(r, 200));
      job = await (await fetch(`${url}/v1/jobs/${job.id}`, { headers })).json();
    }
    if (job.status !== 'completed') throw new Error(`${name}: ${job.status} ${job.error || JSON.stringify(job.result)}`);
    return job.result;
  };

  try {
    const t0 = Date.now();
    const opened = await call('open_project', { path: project }, true);
    expect(opened.ok && opened.context.projectPath === project, 'legacy open_project accesses the worker without navigating the front editor');
    const st = await state();
    note(`worker ready in ${Date.now() - t0} ms, lane ${st.lane}`);
    expect(st.lane.startsWith('background:'), 'state for a named project comes from a background lane');
    expect(st.context.projectPath === project, 'the background editor holds the copied project');
    expect(Array.isArray(st.clips) && st.sequences.length === before.sequences.length, `it loaded the whole project (${st.sequences.length} sequences, ${st.clips.length} clips open)`);

    // Storage isolation: the worker's own "open project" key names its project.
    const workerWin = BrowserWindow.getAllWindows().find((w) => !w.isVisible());
    const storage = JSON.parse(await workerWin.webContents.executeJavaScript('JSON.stringify({ open: localStorage.getItem("cuetwin_opened_path"), voice: localStorage.getItem("cuetwin_selected_voice"), autosave: localStorage.getItem("cuetwin_project_v1") })'));
    expect(storage.open === project, 'voice takes would be filed under the background project, not the front tab');
    expect(storage.voice === 'sameek' && storage.autosave === null, 'preferences were copied; the editor autosave slot was not');

    // Pick a section with picture on it.
    const seq = before.sequences.find((s) => (s.clips || []).some((c) => c.kind === 'video') && s.role === 'section') || before.sequences[0];
    await call('switch_sequence', { id: seq.id }, true);
    const open = await state();
    expect(open.context.sequenceId === seq.id, `switched the background editor to ${seq.name}`);
    const clip = open.clips.find((c) => c.kind === 'video');
    const framed = await call('frame_clip', { clip_id: clip.id, crop: { x: 0.2, y: 0.1, width: 0.5, height: 0.5 } });
    expect(framed.ok && framed.scale > 1.9, `frame_clip ran (scale ${framed.scale})`);

    // Saved to disk straight away, without any save call.
    const disk = JSON.parse(fs.readFileSync(project, 'utf8'));
    const onDisk = (disk.sequences.find((s) => s.id === seq.id).clips || []).find((c) => c.id === clip.id) || (disk.clips || []).find((c) => c.id === clip.id);
    expect(onDisk && Math.abs(onDisk.scale - framed.scale) < 1e-6, 'the edit is in the project file on disk');
    expect(saved.length >= 1 && saved.every((p) => p === project), `main heard about ${saved.length} save(s), so a parked tab can refresh`);
    expect(frontCalls.length === 0, 'legacy open, context-only switching, and edits never reached the front editor');

    // A preview-only tool is refused rather than run on a window nobody sees.
    let refused = '';
    try { await call('capture_preview', {}); } catch (e) { refused = e.message; }
    expect(/background/.test(refused), 'capture_preview is refused in the background');

    // Handoff: the editor takes the project back; the worker closes.
    const handed = await pool.handoff(project);
    expect(handed.held === true, 'handoff reports that a background editor held the project');
    expect(pool.list().length === 0 && BrowserWindow.getAllWindows().length === 0, 'the background editor closed');
    expect(pool.claimedByEditor(project), 'the project now routes to the editor window');
    api.close();
    pool.dispose();
    finish(true, 'all checks passed');
  } catch (error) {
    api.close();
    pool.dispose();
    finish(false, error.stack || String(error));
  }
});
