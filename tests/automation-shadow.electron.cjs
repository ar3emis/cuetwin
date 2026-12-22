/**
 * Headless editing of a timeline of the project that is OPEN in the editor,
 * end to end in real Electron with the built renderer.
 *
 * A client that switches to a timeline the user is not viewing must get a
 * hidden editor for it: given the project by the editor window (never the
 * file), running the normal tools, and handing the timeline back after every
 * command for the editor window to merge and save. What the user is looking at
 * must not move, and a user who opens that timeline mid-command loses nothing.
 *
 * The hidden editor here is the real renderer. The editor window is played by
 * the same store and merge code (src/ai/shadowHost.ts) bundled into this
 * process, so no second copy of the app is started.
 *
 * Runs against a COPY of a project file; nothing the user has open is touched.
 *   electron tests/automation-shadow.electron.cjs <project.cuetwin.json>
 * Needs `npm run build` first (it loads dist/index.html#automation-worker).
 * The project's open timeline has to hold at least one section with picture.
 */
const { app, BrowserWindow, ipcMain, session } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cuetwin-shadow-test-'));
app.setPath('userData', path.join(dir, 'profile'));
const root = path.resolve(__dirname, '..');
const resultPath = path.join(root, 'scratch-shadow-test.result.json');
const log = [];
const note = (m) => { log.push(m); console.log(m); };

function finish(ok, detail) {
  try { fs.writeFileSync(resultPath, JSON.stringify({ ok, detail: String(detail), log, at: new Date().toISOString() }, null, 1)); }
  finally { app.exit(ok ? 0 : 1); }
}
// The hidden editor is the only window here and closes mid-test; in the app
// the editor window is always there, so that never ends the process.
app.on('window-all-closed', () => {});
process.on('uncaughtException', (error) => finish(false, error.stack || String(error)));
process.on('unhandledRejection', (error) => finish(false, (error && error.stack) || String(error)));
setTimeout(() => finish(false, 'shadow test timed out'), 240000).unref();
const expect = (cond, message) => { if (!cond) throw new Error(`FAILED: ${message}`); note(`ok - ${message}`); };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check, what) {
  for (let i = 0; i < 600; i++) {
    const value = await check();
    if (value) return value;
    await sleep(25);
  }
  throw new Error(`Timed out waiting for ${what}`);
}

/** The editor window's store and merge code, bundled for this process. */
function loadEditor() {
  const { buildSync } = require('esbuild');
  const out = buildSync({
    stdin: {
      contents: `export { useProjectStore } from './src/store/projectStore';
        export { createSectionHost } from './src/ai/shadowHost';
        export { getProjectSnapshot, setAutosavePathGetter, isolateSnapshotForProject, cloneProjectSnapshot } from './src/store/persist';`,
      resolveDir: root,
    },
    bundle: true, platform: 'node', format: 'cjs', write: false,
  });
  const file = path.join(__dirname, 'automation-shadow-editor-lib.cjs');
  const mod = new Module(file, module);
  mod.filename = file;
  mod.paths = Module._nodeModulePaths(__dirname);
  mod._compile(out.outputFiles[0].text, file);
  return mod.exports;
}

app.whenReady().then(async () => {
  const source = process.argv.find((a) => /\.cuetwin\.json$/i.test(a));
  if (!source || !fs.existsSync(source)) return finish(false, 'pass a .cuetwin.json to copy');
  const project = path.join(dir, 'Copy', 'Copy.cuetwin.json');
  fs.mkdirSync(path.dirname(project), { recursive: true });
  fs.copyFileSync(source, project);

  // ---- the editor window (played here) ------------------------------------
  const editor = loadEditor();
  const front = editor.useProjectStore;
  editor.setAutosavePathGetter(() => project);
  front.getState().hydrate(editor.isolateSnapshotForProject(editor.cloneProjectSnapshot(JSON.parse(fs.readFileSync(project, 'utf8'))), project));
  // Stand on a timeline that holds a section with picture, like a user on Main.
  const holds = (clips, sequences) => clips.find((c) => c.kind === 'compound' && c.sequenceId
    && sequences.some((q) => q.id === c.sequenceId && (q.clips || []).some((k) => k.kind === 'video')));
  if (!holds(front.getState().clips, front.getState().sequences)) {
    const parent = front.getState().sequences.find((q) => holds(q.clips || [], front.getState().sequences));
    if (!parent) return finish(false, 'this project has no timeline that holds a section with picture');
    front.getState().switchSequence(parent.id);
  }
  let frontRevision = 0;
  front.subscribe((s, p) => { if (['clips', 'assets', 'tracks', 'transitions', 'settings', 'sequences', 'activeSequenceId'].some((k) => s[k] !== p[k])) frontRevision++; });
  const notices = [];
  const added = [];
  let saves = 0;
  let mergeDelay = 0;
  let pool = null;
  const host = editor.createSectionHost({
    path: () => project,
    // The editor window's own save: the one and only writer of the file.
    save: async () => { fs.writeFileSync(project, JSON.stringify(editor.getProjectSnapshot(), null, 2)); saves++; return { ok: true }; },
    notify: (m) => notices.push(m),
    release: (p) => pool.releaseShadow(p),
    onAssetsAdded: (assets) => added.push(...assets.map((a) => a.id)),
    settle: async () => {},
  }, front);
  const frontState = () => {
    const s = front.getState();
    return { context: { projectPath: project, sequenceId: s.activeSequenceId, revision: frontRevision }, playhead: s.playhead, tracks: s.tracks, clips: s.clips, sequences: s.sequences.map((q) => ({ id: q.id, name: q.name })) };
  };
  const frontCalls = [];
  const frontRequest = async (method, body) => {
    if (method === 'state') return frontState();
    if (method === 'context') return frontState().context;
    if (!host.methods[method]) throw new Error('Unknown automation method.');
    if (method === 'shadowMerge' && mergeDelay) await sleep(mergeDelay);
    return host.methods[method](body);
  };

  // ---- main: the pool and the API, as in the app ---------------------------
  const saved = [];
  pool = require('../electron/automationWorkers.cjs').createWorkerPool({
    BrowserWindow, session, ipcMain,
    preload: path.join(root, 'electron', 'preload.cjs'),
    loadWorker: (win) => win.loadFile(path.join(root, 'dist', 'index.html'), { hash: 'automation-worker' }),
    getEditorStorage: () => ({ cuetwin_selected_voice: 'sameek', cuetwin_opened_path: 'C:/some/other/front.cuetwin.json', cuetwin_project_v1: '{}' }),
    onSaved: (p) => saved.push(p),
  });
  pool.setFront(frontRequest);
  const { createAutomationServer } = require('../electron/automation.cjs');
  const api = await createAutomationServer({
    userData: path.join(dir, 'profile'),
    // A command on the visible timeline would run in the editor window; none is expected here.
    dispatch: (method, body) => { if (method === 'state') return frontState(); frontCalls.push(body && body.name); throw new Error(`unexpected command in the editor window: ${body && body.name}`); },
    route: async (p, call) => (path.resolve(p).toLowerCase() === path.resolve(project).toLowerCase()
      ? pool.frontLane(p, front.getState().activeSequenceId, call)
      : pool.lane(p)),
    describeFront: () => { const held = pool.shadowInfo(project); return held ? { headless: { project, sequenceId: held.sequenceId } } : {}; },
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
  const start = async (name, args, context) => {
    const ctx = context || (await state()).context;
    const res = await fetch(`${url}/v1/call`, { method: 'POST', headers, body: JSON.stringify({ name, arguments: args, session: sid, project, context: ctx, requestId: `shadow-test-${++n}-${Date.now()}` }) });
    const job = await res.json();
    if (res.status !== 202) throw new Error(`${name}: HTTP ${res.status} ${job.error}`);
    return job;
  };
  const settle = async (job) => {
    while (job.status === 'running') {
      await sleep(100);
      job = await (await fetch(`${url}/v1/jobs/${job.id}`, { headers })).json();
    }
    return job;
  };
  const call = async (name, args, context) => {
    const job = await settle(await start(name, args, context));
    if (job.status !== 'completed') throw new Error(`${name}: ${job.status} ${job.error || JSON.stringify(job.result)}`);
    return job.result;
  };
  const refused = async (name, args, context) => {
    const job = await settle(await start(name, args, context));
    if (job.status === 'completed') throw new Error(`${name} was expected to be refused`);
    return job.error || (job.result && job.result.error) || '';
  };
  const span = (clips) => Math.max(1, ...clips.map((c) => c.startFrame + c.durationFrames));
  const view = () => { const s = front.getState(); return { active: s.activeSequenceId, playhead: s.playhead, zoom: s.zoom, selected: s.selectedClipId, past: s.past.length, future: s.future.length }; };
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

  try {
    const main = front.getState().activeSequenceId;
    const holder = holds(front.getState().clips, front.getState().sequences);
    const S = holder.sequenceId;
    const fps = front.getState().settings.fps;
    const sName = front.getState().sequences.find((q) => q.id === S).name;
    // The user has a playhead, a selection and an undo step of their own.
    front.getState().commit('User step');
    front.setState({ playhead: 123, selectedClipId: holder.id, selectedClipIds: [holder.id] });
    const userView = view();
    note(`editor shows ${main}; working headlessly on "${sName}" (${S})`);

    // ---- the loop every client runs: state, switch_sequence, state, tools ---
    const first = await state();
    expect(first.lane === 'front' && first.context.sequenceId === main, 'state for the open project comes from the editor window');
    const t0 = Date.now();
    const switched = await call('switch_sequence', { id: S }, first.context);
    expect(switched.ok && switched.context.sequenceId === S && switched.context.projectPath === project, `switch_sequence to a timeline the user is not viewing is answered by a hidden editor (${Date.now() - t0} ms)`);
    expect(same(view(), userView), 'the editor did not switch, scroll, select or gain an undo step');
    const open = await state();
    expect(open.lane.startsWith('shadow:') && open.context.sequenceId === S, 'later state for the project comes from the hidden editor (sticky)');
    expect(open.headless && open.headless.sequenceId === S && open.headless.visibleSequenceId === main, 'state says which timeline is headless and which one the user is viewing');
    const sClipsBefore = front.getState().sequences.find((q) => q.id === S).clips;
    expect(open.clips.length === sClipsBefore.length && open.assets.length === front.getState().assets.length, `the hidden editor holds the section and the library (${open.clips.length} clips, ${open.assets.length} assets)`);
    const plain = await (await fetch(`${url}/v1/state`, { headers })).json();
    expect(plain.lane === 'front' && plain.context.sequenceId === main && plain.headless && plain.headless.sequenceId === S, 'a plain state read still shows what the user sees, and mentions the hidden editor');
    const lost = await refused('delete_clips', { clip_ids: [holder.id] }, plain.context);
    expect(/hidden editor holds sequence/.test(lost) && front.getState().clips.some((c) => c.id === holder.id), 'a command sent with that plain read\'s context is stopped with the reason, not run on the visible timeline');

    const workerWin = BrowserWindow.getAllWindows().find((w) => !w.isVisible());
    const storage = JSON.parse(await workerWin.webContents.executeJavaScript('JSON.stringify({ open: localStorage.getItem("cuetwin_opened_path"), autosave: localStorage.getItem("cuetwin_project_v1") })'));
    expect(storage.open === project && storage.autosave === null, 'the hidden editor files work under this project and keeps no autosave copy');

    // ---- an edit that keeps the length -------------------------------------
    const clip = open.clips.find((c) => c.kind === 'video');
    const framed = await call('frame_clip', { clip_id: clip.id, crop: { x: 0.2, y: 0.1, width: 0.5, height: 0.5 } });
    expect(framed.ok && framed.scale > 1.9, `frame_clip ran in the hidden editor (scale ${framed.scale})`);
    const inFront = front.getState().sequences.find((q) => q.id === S).clips.find((c) => c.id === clip.id);
    expect(inFront && Math.abs(inFront.scale - framed.scale) < 1e-6, 'the edit is in the editor window\'s copy of the section');
    expect(same(view(), userView), 'the editor still shows the same timeline, playhead, selection and undo steps');
    const disk = JSON.parse(fs.readFileSync(project, 'utf8'));
    const onDisk = (disk.sequences.find((q) => q.id === S).clips || []).find((c) => c.id === clip.id);
    expect(saves >= 1 && onDisk && Math.abs(onDisk.scale - framed.scale) < 1e-6, 'and in the project file, written by the editor window');
    expect(saved.length === 0, 'the hidden editor never wrote the file itself');

    // ---- an edit that makes the section longer ------------------------------
    const mainBefore = front.getState().clips;
    const holderBefore = mainBefore.find((c) => c.id === holder.id);
    const oldEnd = holderBefore.startFrame + holderBefore.durationFrames;
    const sSpan = span(front.getState().sequences.find((q) => q.id === S).clips);
    const text = await call('add_text_clip', { text: 'Shadow lane test', start_seconds: sSpan / fps, duration_seconds: 2 });
    expect(text.ok, 'add_text_clip ran at the end of the section');
    const sAfter = front.getState().sequences.find((q) => q.id === S).clips;
    const grown = span(sAfter) - sSpan;
    expect(grown > 0 && sAfter.some((c) => c.id === text.clip_id), `the section is ${grown} frames longer in the editor window`);
    const mainAfter = front.getState().clips;
    const holderAfter = mainAfter.find((c) => c.id === holder.id);
    expect(holderAfter.durationFrames === span(sAfter) && holderAfter.startFrame === holderBefore.startFrame, 'its holder on the timeline the user is viewing grew to match');
    const followers = mainBefore.filter((c) => c.id !== holder.id && c.startFrame >= oldEnd);
    const delta = holderAfter.durationFrames - holderBefore.durationFrames;
    expect(followers.every((c) => mainAfter.find((k) => k.id === c.id).startFrame === c.startFrame + delta), `the ${followers.length} clip(s) after it moved along by ${delta} frames`);
    expect(mainBefore.filter((c) => c.startFrame < oldEnd && c.id !== holder.id).every((c) => mainAfter.find((k) => k.id === c.id).startFrame === c.startFrame), 'clips before it did not move');
    expect(same(view(), userView), 'still nothing changed about where the user is');

    // ---- undo, in the hidden editor and in the editor window ----------------
    const undone = await call('undo', {});
    expect(undone.ok && undone.undone.length === 1, `undo in the hidden editor stepped back its own command (${undone.undone[0]})`);
    expect(span(front.getState().sequences.find((q) => q.id === S).clips) === sSpan && front.getState().clips.find((c) => c.id === holder.id).durationFrames === holderBefore.durationFrames, 'the section and its holder are back to their length in the editor window');
    await call('redo', {});
    front.getState().undo();
    expect(front.getState().sequences.find((q) => q.id === S).clips.some((c) => c.id === text.clip_id), 'the user\'s own undo on their timeline does not roll the section back');
    front.getState().redo();
    front.setState({ playhead: 123, selectedClipId: holder.id, selectedClipIds: [holder.id] });

    // ---- what a hidden section editor will not do ---------------------------
    expect(/whole project/.test(await refused('set_canvas', { aspect: '9:16' })), 'set_canvas is refused with the reason');
    expect(/hidden editor/.test(await refused('capture_preview', {})), 'capture_preview is refused: there is no preview player');
    expect(/rewrites the timeline/.test(await refused('delete_section', { id: S })), 'delete_section is refused with the way back');

    // ---- the user changes the section while the client holds an old context --
    const stale = (await state()).context;
    front.setState({ sequences: front.getState().sequences.map((q) => (q.id === S ? { ...q, clips: q.clips.map((c, i) => (i === 0 ? { ...c, name: `${c.name} (user)` } : c)) } : q)) });
    const why = await refused('frame_clip', { clip_id: clip.id, reset: true }, stale);
    expect(/Read state/.test(why), `a command on the old copy is refused (${why})`);
    const fresh = await state();
    expect(fresh.clips[0].name.endsWith('(user)') && fresh.context.revision !== stale.revision, 'the hidden editor then shows the user\'s version');
    await call('frame_clip', { clip_id: clip.id, reset: true }, fresh.context);
    expect(front.getState().sequences.find((q) => q.id === S).clips[0].name.endsWith('(user)'), 'and the next command keeps what the user did');

    // ---- the user opens the section while a command is running on it --------
    mergeDelay = 900;
    const before = view();
    const running = await start('frame_clip', { clip_id: clip.id, scale: 1.5 });
    await until(() => host.held() && host.held().busy, 'the command to start in the hidden editor');
    host.open(S);
    expect(front.getState().activeSequenceId === before.active && notices.length === 1, `the click waits and says why ("${notices[0]}")`);
    const done = await settle(running);
    expect(done.status === 'completed' && done.result.scale === 1.5, 'the running command finished normally');
    await until(() => front.getState().activeSequenceId === S, 'the section to open');
    mergeDelay = 0;
    expect(front.getState().clips.find((c) => c.id === clip.id).scale === 1.5, 'the section opened with the command\'s result in it');
    await until(() => pool.list().length === 0, 'the hidden editor to close');
    expect(BrowserWindow.getAllWindows().length === 0, 'the hidden editor closed');
    const handed = await state();
    expect(handed.lane === 'front' && handed.context.sequenceId === S, 'requests for the project are the editor window\'s again');

    // ---- create_section while the user works elsewhere ----------------------
    const where = view();
    const made = await call('create_section', { name: 'Shadow Test Section' }, handed.context);
    expect(made.id && made.name === 'Shadow Test Section' && made.context.sequenceId === made.id, 'create_section added a section and a hidden editor opened it');
    expect(front.getState().activeSequenceId === where.active && front.getState().playhead === where.playhead, 'without opening it in the editor');
    const title = await call('add_text_clip', { text: 'New section', start_seconds: 0, duration_seconds: 3 });
    const madeSeq = front.getState().sequences.find((q) => q.id === made.id);
    expect(madeSeq && madeSeq.clips.some((c) => c.id === title.clip_id), 'an edit in the new section reached the editor window');
    const parent = front.getState().sequences.find((q) => (q.clips || []).some((c) => c.kind === 'compound' && c.sequenceId === made.id));
    expect(parent && parent.clips.find((c) => c.sequenceId === made.id).durationFrames === span(madeSeq.clips), 'its holder on the parent timeline has the section\'s length');
    const diskNow = JSON.parse(fs.readFileSync(project, 'utf8'));
    expect(diskNow.sequences.some((q) => q.id === made.id && q.clips.some((c) => c.id === title.clip_id)), 'and it is in the project file');

    // ---- back to the visible timeline ---------------------------------------
    const back = await call('switch_sequence', { id: front.getState().activeSequenceId });
    expect(back.ok && back.context.sequenceId === front.getState().activeSequenceId, 'switching to the timeline the user is viewing returns to the editor window');
    await until(() => pool.list().length === 0, 'the hidden editor to close');
    expect((await state()).lane === 'front' && frontCalls.length === 0, 'the hidden editor is gone, and no command ran in the editor window');
    expect(saved.length === 0, 'the file was only ever written by the editor window');
    api.close();
    pool.dispose();
    finish(true, 'all checks passed');
  } catch (error) {
    api.close();
    pool.dispose();
    finish(false, error.stack || String(error));
  }
});
