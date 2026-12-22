const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { ownsDiscovery, evaluateDiscovery } = require('./automationDiscovery.cjs');

// Finished jobs are kept only so a client retrying the same requestId gets the
// original outcome instead of running the edit twice. Retries happen within
// seconds - requestTimeout is 15s - so an hour is far past any real one, and
// keeping them forever is what used to end a long session in "restart CueTwin".
const JOB_RETENTION_MS = 60 * 60 * 1000;
const JOB_MAX = 2000;

const FRONT_LANE = 'front';

/**
 * Loopback only. No arbitrary JavaScript, shell execution, or desktop input.
 *
 * Commands run on lanes. The front lane is the editor window the user is
 * looking at. When `route` is given, a request that names a `project` which is
 * not the front one runs on that project's own background lane instead, so
 * clients working on different projects - or on a project the user is not
 * looking at - never wait for each other or for the user. One command at a
 * time per lane.
 *
 * The front project has a second lane: a timeline of it that the user is not
 * viewing is edited in a hidden editor too ("shadow:..."), because a client
 * never switches the user's view. `route(project, body)` gets the command so
 * it can tell (body is null for a state read); a lane may add fields to state
 * replies with `describe()`, and `describeFront(state)` does the same for the
 * front lane.
 */
async function createAutomationServer({ userData, dispatch, cancel = () => {}, port = 0, route = null, describeFront = null, evaluate = evaluateDiscovery }) {
  const discoveryPath = path.join(userData, 'automation.json');
  // Another live CueTwin editor already published its server here. Starting a
  // second one would overwrite that file with a port only we know, and our exit
  // would then delete it: the running editor becomes unreachable.
  let existing = null;
  try { existing = JSON.parse(fs.readFileSync(discoveryPath, 'utf8')); } catch { /* absent or unreadable: ours to write */ }
  const verdict = await evaluate({ existing });
  if (!verdict.replace) {
    console.warn(`[automation] automation.json belongs to the running CueTwin pid ${verdict.pid}; not starting a second automation server.`);
    return { discovery: null, skipped: true, ownerPid: verdict.pid, busy: false, close() {} };
  }
  const token = crypto.randomBytes(32).toString('hex');
  const session = crypto.randomUUID();
  const jobs = new Map();
  const activeByLane = new Map();
  /** null = the front lane. */
  const resolveLane = async (project, call = null) => {
    if (project === undefined || project === null || project === '') return null;
    if (typeof project !== 'string') throw Object.assign(new Error('project must be an absolute .cuetwin.json path.'), { status: 400 });
    if (!route) throw Object.assign(new Error('This CueTwin build cannot edit background projects.'), { status: 501 });
    return route(project, call);
  };
  const finishedAge = (job) => {
    const at = Date.parse(job.finishedAt || job.startedAt || '');
    return Number.isFinite(at) ? Date.now() - at : Infinity;
  };
  /**
   * Drop finished jobs that are past the retry window, oldest first.
   *
   * A running job is never dropped, and neither is a recent one, so retrying a
   * requestId still returns the first outcome rather than repeating the edit.
   */
  const pruneJobs = () => {
    for (const [id, job] of jobs) {
      if (job.status !== 'running' && finishedAge(job) > JOB_RETENTION_MS) jobs.delete(id);
    }
    if (jobs.size < JOB_MAX) return;
    const evictable = [...jobs.values()]
      .filter(job => job.status !== 'running')
      .sort((a, b) => finishedAge(b) - finishedAge(a));
    for (const job of evictable) {
      if (jobs.size <= JOB_MAX * 0.8) break;
      jobs.delete(job.id);
    }
  };
  const reply = (res, status, value) => {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(value));
  };
  const server = http.createServer(async (req, res) => {
    try {
      if (req.headers.origin || req.headers.host !== `127.0.0.1:${server.address().port}`) return reply(res, 403, { error: 'Local clients only.' });
      const supplied = Buffer.from(req.headers.authorization || '');
      const expected = Buffer.from(`Bearer ${token}`);
      if (supplied.length !== expected.length || !crypto.timingSafeEqual(supplied, expected)) return reply(res, 401, { error: 'Authentication required.' });
      const requestUrl = new URL(req.url, 'http://127.0.0.1');
      if (req.method === 'GET' && requestUrl.pathname === '/v1/state') {
        let lane;
        try { lane = await resolveLane(requestUrl.searchParams.get('project')); }
        catch (error) { return reply(res, error.status || 409, { error: error.message }); }
        const state = await (lane ? lane.dispatch : dispatch)('state', {});
        let extra = {};
        try { extra = (lane ? lane.describe?.() : describeFront?.(state)) || {}; } catch { /* a hint, never a reason to fail the read */ }
        return reply(res, 200, { session, lane: lane ? lane.key : FRONT_LANE, ...extra, ...state });
      }
      if (req.method === 'GET' && requestUrl.pathname === '/v1/tools') return reply(res, 200, await dispatch('tools', {}));
      const match = req.url.match(/^\/v1\/jobs\/([a-zA-Z0-9_-]+)$/);
      if (match) {
        const job = jobs.get(match[1]);
        if (!job) return reply(res, 404, { error: 'Unknown job (jobs reset on app restart and expire after an hour).' });
        if (req.method === 'DELETE') { if (job.status === 'running') { (job.cancel || cancel)(job.id); job.cancelRequested = true; } }
        else if (req.method !== 'GET') return reply(res, 405, { error: 'Method not allowed.' });
        return reply(res, 200, job);
      }
      if (req.method !== 'POST' || req.url !== '/v1/call') return reply(res, 404, { error: 'Unknown route.' });
      if (!String(req.headers['content-type']).startsWith('application/json')) return reply(res, 415, { error: 'Use application/json.' });
      const chunks = []; let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 1024 * 1024) return reply(res, 413, { error: 'Request exceeds 1 MiB.' });
        chunks.push(chunk);
      }
      let body;
      try { body = JSON.parse(Buffer.concat(chunks).toString()); } catch { return reply(res, 400, { error: 'Invalid JSON.' }); }
      if (!body || typeof body.name !== 'string' || !/^[a-zA-Z0-9_-]{8,100}$/.test(body.requestId || '')) return reply(res, 400, { error: 'name and unique requestId (8-100 letters/digits/dashes) required.' });
      if (body.session !== session) return reply(res, 409, { error: 'Session changed. Read state again.' });
      const fingerprint = crypto.createHash('sha256').update(JSON.stringify(body)).digest('hex');
      if (jobs.has(body.requestId)) {
        const old = jobs.get(body.requestId);
        return reply(res, old.fingerprint === fingerprint ? 200 : 409, old.fingerprint === fingerprint ? old : { error: 'requestId already used for a different request.' });
      }
      let lane;
      // Legacy clients used open_project to move the visible editor, then
      // omitted project on subsequent calls. Keep their target in the worker
      // lane using the context returned by that open instead.
      const openingProject = body.name === 'open_project';
      const targetProject = openingProject ? body.arguments?.path : (body.project || body.context?.projectPath);
      if (openingProject && (typeof targetProject !== 'string' || !path.isAbsolute(targetProject) || !/\.(cuetwin|doppelcut|luminacut)\.json$/i.test(targetProject))) {
        return reply(res, 400, { error: 'open_project requires an absolute project file path.' });
      }
      if (openingProject && body.project && !sameProjectPath(body.project, targetProject)) {
        return reply(res, 400, { error: 'project and open_project path must match.' });
      }
      if (!openingProject && body.project && body.context?.projectPath && !sameProjectPath(body.project, body.context.projectPath)) {
        return reply(res, 409, { error: 'project and context name different projects. Read state for the target project.' });
      }
      try { lane = await resolveLane(targetProject, openingProject ? null : body); }
      catch (error) { return reply(res, error.status || 409, { error: error.message }); }
      const laneKey = lane ? lane.key : FRONT_LANE;
      if (activeByLane.has(laneKey)) return reply(res, 409, { error: lane ? 'Another command is running on that project.' : 'Another command is running.', jobId: activeByLane.get(laneKey) });
      // Reclaim room from jobs old enough that no client could still be retrying
      // them; only a session that somehow filled up with running work can fail.
      pruneJobs();
      if (jobs.size >= JOB_MAX) return reply(res, 429, { error: 'Too many commands in flight. Retry shortly.' });
      const job = { id: body.requestId, name: body.name, lane: laneKey, fingerprint, status: 'running', startedAt: new Date().toISOString(), progress: [] };
      // Not serialised into replies: the lane's own cancel route.
      Object.defineProperty(job, 'cancel', { value: lane ? lane.cancel : cancel, enumerable: false });
      jobs.set(job.id, job); activeByLane.set(laneKey, job.id);
      const run = lane ? lane.dispatch : dispatch;
      Promise.resolve().then(() => openingProject
        ? Promise.resolve(run('state', {})).then(state => ({ ok: true, context: state.context, project: targetProject, lane: laneKey }))
        : run('call', body, message => {
        job.progress.push(String(message));
        if (job.progress.length > 50) job.progress.shift();
      })).then(result => {
        job.result = result; job.status = result?.ok === false ? 'failed' : 'completed';
      }).catch(error => { job.error = error.message; job.status = 'failed'; })
        .finally(() => { job.finishedAt = new Date().toISOString(); activeByLane.delete(laneKey); });
      reply(res, 202, job);
    } catch (error) { if (!res.headersSent) reply(res, 503, { error: error.message }); else res.end(); }
  });
  server.requestTimeout = 15000;
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
  fs.mkdirSync(userData, { recursive: true });
  const discovery = { version: 1, url: `http://127.0.0.1:${server.address().port}`, token, session, pid: process.pid };
  fs.writeFileSync(discoveryPath, JSON.stringify(discovery, null, 2), { mode: 0o600 });
  return { discovery, get busy() { return activeByLane.size > 0; }, close() {
    server.close(); server.closeAllConnections();
    try { if (ownsDiscovery(JSON.parse(fs.readFileSync(discoveryPath)), session)) fs.unlinkSync(discoveryPath); } catch {}
  } };
}

/** A command may run as long as the renderer keeps sending heartbeats; 90 s of silence fails it. */
const CALL_SILENCE_MS = 90000;
/**
 * Editor-window requests that wait on the user or the disk: a merge holds off
 * until a drag in progress is released, and both end with a project save.
 */
const SLOW_FRONT_METHODS = new Set(['shadowMerge', 'shadowSave', 'shadowCreateSection']);

function sameProjectPath(a, b) {
  const norm = p => path.resolve(String(p || '')).replace(/[\\/]+$/, '').toLowerCase();
  return !!a && !!b && norm(a) === norm(b);
}

/**
 * @param workers optional background editor pool (automationWorkers.cjs). Without
 *   it every command runs in the editor window, as before.
 * @param frontProjectFallback path of the editor's active tab when the window
 *   cannot answer (still loading, or busy for longer than a moment).
 */
function attachAutomation({ app, ipcMain, getWindow, workers = null, frontProjectFallback = () => '' }) {
  const pending = new Map();
  let readySender = null;
  const onReady = event => { if (event.sender === getWindow()?.webContents) readySender = event.sender; };
  const onReply = (event, message) => {
    const item = pending.get(message.id);
    if (!item || event.sender !== item.sender) return;
    if (message.heartbeat) { item.alive?.(); return; }
    if (message.progress !== undefined) { item.alive?.(); item.progress?.(message.progress); return; }
    clearTimeout(item.timer); if (item.hardTimer) clearTimeout(item.hardTimer); pending.delete(message.id);
    if (message.error) item.reject(new Error(message.error)); else item.resolve(message.result);
  };
  ipcMain.on('automation:ready', onReady);
  ipcMain.on('automation:reply', onReply);
  const dispatch = (method, body, progress) => new Promise((resolve, reject) => {
    const sender = getWindow()?.webContents;
    if (!sender || sender.isDestroyed() || sender !== readySender || sender.isLoadingMainFrame()) return reject(new Error('CueTwin project is still loading. Retry shortly.'));
    const id = body.requestId || crypto.randomUUID();
    const item = { sender, resolve, reject, progress, timer: null, hardTimer: null, alive: null };
    item.timer = setTimeout(() => {
      if (method === 'call') progress?.('Still running. Poll this job; cancel if needed.');
      else { pending.delete(id); reject(new Error('Renderer did not respond.')); }
    }, method === 'context' ? 4000 : SLOW_FRONT_METHODS.has(method) ? 60000 : 15000);
    if (method === 'call') {
      // A voice take or an export legitimately runs for minutes. Fail only when
      // the renderer has gone quiet, not after a fixed 90 s: the old hard
      // limit reported "did not respond" while the work carried on and
      // finished, which sent clients to retry edits that had in fact landed.
      item.alive = () => {
        clearTimeout(item.hardTimer);
        item.hardTimer = setTimeout(() => {
          pending.delete(id);
          reject(new Error('Renderer did not respond.'));
        }, CALL_SILENCE_MS);
      };
      item.alive();
    }
    pending.set(id, item);
    sender.send('automation:request', { id, method, body });
  });
  /** Which project and timeline the editor window is showing; null when it cannot say right now. */
  const frontContext = async () => {
    try {
      const ctx = await dispatch('context', {});
      if (ctx && typeof ctx.projectPath === 'string') return ctx;
    } catch { /* fall back to the saved tab session */ }
    return null;
  };
  // The pool reaches the editor window through the same request channel: for
  // the project a hidden section editor starts from, and to merge and save
  // what it did (src/ai/shadowHost.ts).
  workers?.setFront?.((method, body) => dispatch(method, body || {}));
  const route = workers ? async (project, call) => {
    const ctx = await frontContext();
    let frontPath = ctx ? ctx.projectPath : '';
    if (!ctx) { try { frontPath = frontProjectFallback() || ''; } catch { frontPath = ''; } }
    try {
      if (sameProjectPath(project, frontPath)) {
        // Only an editor window that answered can lend a timeline out; while it
        // is loading, the request goes to it and is told to retry, as before.
        return ctx && workers.frontLane ? workers.frontLane(project, ctx.sequenceId, call) : null;
      }
      if (workers.claimedByEditor(project)) return null;
      return await workers.lane(project);
    } catch (error) { throw Object.assign(error, { status: 409 }); }
  } : null;
  /** A plain state read shows what the user sees; say so when a hidden editor holds another timeline of it. */
  const describeFront = workers ? (state) => {
    const projectPath = state?.context?.projectPath;
    const held = projectPath && workers.shadowInfo ? workers.shadowInfo(projectPath) : null;
    return held ? { headless: { project: projectPath, sequenceId: held.sequenceId, hint: 'A hidden editor holds that sequence of this project. Pass project to state to read it.' } } : {};
  } : null;
  const dispose = () => {
    readySender = null;
    for (const item of pending.values()) { clearTimeout(item.timer); if (item.hardTimer) clearTimeout(item.hardTimer); item.reject(new Error('Renderer disconnected; inspect project before retrying.')); }
    pending.clear();
  };
  const bindWindow = (window) => {
    if (!window || window.isDestroyed()) return;
    window.webContents.on('render-process-gone', dispose);
    window.webContents.on('did-start-loading', dispose);
  };
  const existing = getWindow();
  if (existing) bindWindow(existing);
  else app.once('browser-window-created', (_event, window) => bindWindow(window));
  return createAutomationServer({ userData: app.getPath('userData'), dispatch, route, describeFront, cancel: id => getWindow()?.webContents.send('automation:cancel', { id }) });
}
module.exports = { createAutomationServer, attachAutomation };
