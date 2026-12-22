const path = require('node:path');
const crypto = require('node:crypto');

/**
 * Background editors for automation.
 *
 * An automation client that names a project which is NOT the one in front gets
 * a hidden editor window of its own: the same renderer bundle, booted with
 * #automation-worker, holding only that project. Edits run there and are saved
 * to disk after every command, so the user's window is never switched, locked
 * or blocked by them - and the user's own busy state (a chat task, an export, a
 * recording) never blocks the client either.
 *
 * Each worker gets its own in-memory storage partition. The renderer keys a lot
 * of project state off localStorage (the open project path decides where a
 * generated voice take is written, and autosave falls back to it); sharing the
 * editor's storage is exactly how a take rendered for one project landed in
 * another. The worker is seeded with a copy of the editor's small preference
 * keys (selected voice, voice level, AI settings) and then keeps its own.
 *
 * Exactly one writer per project: the editor window claims a project back with
 * handoff() before it shows it, which waits for the worker's current command
 * to finish (the worker has saved by then) and closes it.
 *
 * The project that IS in front has one more case: a client that wants a
 * timeline of it other than the one the user is viewing. Switching the user's
 * view is never done for a client, so that timeline gets a hidden editor too -
 * a "shadow" - with one difference that keeps the rule above true: the editor
 * window stays the only writer of the file. The shadow is given the project by
 * the editor window instead of reading the file, never saves, and after each
 * command hands the timeline back to the editor window, which merges it into
 * what the user has open and saves (src/ai/shadowHost.ts). Requests for the
 * project keep going to the shadow until it closes: the client goes back to
 * the visible timeline, the user opens the shadow's timeline or leaves the
 * project (the editor window asks for it back with releaseShadow(), which
 * waits for the command in flight and its merge), or it sits idle.
 */
const IDLE_CLOSE_MS = 10 * 60 * 1000;
const READY_TIMEOUT_MS = 60000;
const MAX_WORKERS = 3;
/** A command may run for as long as the worker keeps sending heartbeats. */
const SILENCE_TIMEOUT_MS = 90000;
/** After handing a project to the editor, keep routing it to the editor while the tab switch lands. */
const FRONT_CLAIM_MS = 60000;
/** Preference keys only: the editor's autosave copy can be megabytes and belongs to another project. */
const STORAGE_SKIP = new Set(['cuetwin_project_v1', 'cuetwin_opened_path']);
const STORAGE_MAX_VALUE = 64 * 1024;
const STORAGE_TIMEOUT_MS = 1500;
const SECTION_GONE = 'That section was handed back to the editor window. Read state again.';

function normalizeProjectPath(p) {
  return path.resolve(String(p || '')).replace(/[\\/]+$/, '').toLowerCase();
}

function isProjectFilePath(p) {
  return typeof p === 'string' && path.isAbsolute(p) && /\.(cuetwin|doppelcut|luminacut)\.json$/i.test(p);
}

function createWorkerPool({ BrowserWindow, session, ipcMain, preload, loadWorker, prepareSession, secureWindow, getEditorStorage, onSaved, max = MAX_WORKERS, idleMs = IDLE_CLOSE_MS }) {
  const workers = new Map();
  // An export has already captured its own render payload. Keep its renderer
  // alive after handing the project back, without letting it accept more edits.
  const detachedExports = new Set();
  const claims = new Map();
  /** Commands a shadow lane is running that are not (or not yet) a request inside its window. */
  const laneBusy = new Map();
  let serial = 0;
  /** How the pool reaches the editor window: (method, body) => Promise. Set by attachAutomation. */
  let front = null;
  const askFront = (method, body) => (front
    ? Promise.resolve().then(() => front(method, body))
    : Promise.reject(new Error('The editor window is not available.')));

  const bySender = sender => [...workers.values(), ...detachedExports].find(w => w.win && !w.win.isDestroyed() && w.win.webContents === sender);

  function destroy(worker, reason) {
    const live = workers.get(worker.key) === worker;
    if (live) workers.delete(worker.key);
    detachedExports.delete(worker);
    clearTimeout(worker.idleTimer);
    for (const item of worker.pending.values()) {
      clearTimeout(item.timer);
      item.reject(new Error(reason || 'Background editor closed; read state before retrying.'));
    }
    worker.pending.clear();
    worker.failReady?.(new Error(reason || 'Background editor closed.'));
    try { if (worker.win && !worker.win.isDestroyed()) worker.win.destroy(); } catch { /* already gone */ }
    // The editor window stops treating the timeline as lent out.
    if (live && worker.shadow) askFront('shadowClosed', { projectPath: worker.projectPath }).catch(() => {});
  }

  function armIdle(worker) {
    clearTimeout(worker.idleTimer);
    worker.idleTimer = setTimeout(() => {
      if (!worker.pending.size && !laneBusy.get(worker.key)) destroy(worker, worker.shadow ? 'The hidden section editor closed after being idle. Read state again.' : 'Background editor closed after being idle.');
      else armIdle(worker);
    }, idleMs);
  }

  function spawn(projectPath, shadow = null) {
    const key = normalizeProjectPath(projectPath);
    const partition = `automation-worker-${process.pid}-${++serial}`;
    const ses = session.fromPartition(partition, { cache: false });
    prepareSession?.(ses);
    const win = new BrowserWindow({
      show: false,
      width: 1280,
      height: 720,
      title: 'CueTwin background editor',
      webPreferences: {
        preload,
        partition,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webSecurity: true,
        // Hidden windows are throttled by default; a throttled worker would
        // stall a voice take or a long picture edit for no reason.
        backgroundThrottling: false,
        spellcheck: false,
      },
    });
    secureWindow?.(win);
    const worker = {
      key, projectPath, win, pending: new Map(), ready: null, readySender: null, idleTimer: null, lastUsed: Date.now(), closing: false,
      // gated: id of the command the editor window was told is running on the timeline.
      shadow: shadow ? { sequenceId: shadow.sequenceId, gated: null } : null,
    };
    worker.ready = new Promise((resolve, reject) => {
      worker.resolveReady = resolve;
      worker.failReady = reject;
    });
    worker.ready.catch(() => {});
    const readyTimer = setTimeout(() => {
      worker.failReady(new Error('The background editor did not start within 60 s.'));
      destroy(worker, 'The background editor did not start.');
    }, READY_TIMEOUT_MS);
    worker.ready.finally(() => clearTimeout(readyTimer)).catch(() => {});
    win.webContents.on('render-process-gone', () => destroy(worker, 'Background editor crashed; read state before retrying.'));
    win.on('closed', () => { if (workers.get(key) === worker || detachedExports.has(worker)) destroy(worker); });
    workers.set(key, worker);
    Promise.resolve(loadWorker(win)).catch(error => {
      worker.failReady(error);
      destroy(worker, `Background editor failed to load: ${error.message}`);
    });
    armIdle(worker);
    return worker;
  }

  /** Close the least recently used idle editor when the pool is full. */
  function makeRoom() {
    if (workers.size < max) return;
    const idle = [...workers.values()].filter(w => !w.pending.size && !laneBusy.get(w.key)).sort((a, b) => a.lastUsed - b.lastUsed)[0];
    if (!idle) throw new Error(`${max} background projects are already busy. Retry when one finishes.`);
    destroy(idle, 'Background editor closed to make room for another project.');
  }

  async function acquire(projectPath) {
    if (!isProjectFilePath(projectPath)) throw new Error('project must be an absolute path to a .cuetwin.json file.');
    const key = normalizeProjectPath(projectPath);
    let worker = workers.get(key);
    if (worker?.closing) throw new Error('That project is being handed back to the editor window. Retry in a moment.');
    if (worker?.shadow) {
      // The project left the front without asking for its timeline back first.
      // A shadow has nothing on disk and nowhere left to merge into.
      destroy(worker, 'That project is no longer open in the editor window. Read state again.');
      worker = undefined;
    }
    if (!worker) {
      makeRoom();
      worker = spawn(projectPath);
    }
    await worker.ready;
    worker.lastUsed = Date.now();
    armIdle(worker);
    return worker;
  }

  function dispatchTo(worker, method, body, progress) {
    return new Promise((resolve, reject) => {
      const sender = worker.readySender;
      if (!sender || sender.isDestroyed()) return reject(new Error('Background editor is not running. Read state again.'));
      const id = body.requestId || crypto.randomUUID();
      const item = { resolve, reject, progress, timer: null, method, name: body.name };
      const silence = () => {
        clearTimeout(item.timer);
        item.timer = setTimeout(() => {
          worker.pending.delete(id);
          reject(new Error('Background editor stopped responding.'));
          if (detachedExports.has(worker) && !worker.pending.size) destroy(worker, 'Export stopped responding.');
        }, method === 'call' ? SILENCE_TIMEOUT_MS : 15000);
      };
      item.alive = silence;
      silence();
      worker.pending.set(id, item);
      sender.send('automation:request', { id, method, body });
    });
  }

  /** Resolves once nothing is running in or for this editor (or it is gone). */
  async function drain(worker) {
    while ((worker.pending.size || laneBusy.get(worker.key)) && workers.get(worker.key) === worker) {
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }

  /** Stop taking commands, let the one in flight finish, then close. */
  function closeWhenIdle(worker, reason) {
    if (worker.closing || workers.get(worker.key) !== worker) return;
    worker.closing = true;
    drain(worker).then(() => destroy(worker, reason || SECTION_GONE));
  }

  /** A hidden editor for one timeline of the project in front; spawns it or points it at another timeline. */
  async function ensureShadow(projectPath, sequenceId) {
    if (!isProjectFilePath(projectPath)) throw new Error('project must be an absolute path to a .cuetwin.json file.');
    const key = normalizeProjectPath(projectPath);
    let worker = workers.get(key);
    if (worker && !worker.shadow) throw new Error('That project is being handed back to the editor window. Retry in a moment.');
    if (worker?.closing) throw new Error('That section is being handed back to the editor window. Retry in a moment.');
    if (!worker) {
      makeRoom();
      worker = spawn(projectPath, { sequenceId });
      // Ready means it has the project from the editor window and is on the timeline.
      await worker.ready;
    } else {
      await worker.ready;
      if (worker.shadow.sequenceId !== sequenceId) {
        worker.shadow.sequenceId = sequenceId;
        try { await dispatchTo(worker, 'shadowReload', {}); }
        catch (error) {
          // It may be half way between two timelines now; start clean next time.
          destroy(worker, 'The hidden section editor could not change timeline. Read state again.');
          throw error;
        }
      }
    }
    worker.lastUsed = Date.now();
    armIdle(worker);
    return worker;
  }

  /** The lane for a timeline of the front project that the user is not viewing. */
  function sectionLane(projectPath, visibleSequenceId) {
    const key = normalizeProjectPath(projectPath);
    const current = () => { const w = workers.get(key); return w && w.shadow ? w : null; };
    const usable = async () => {
      const worker = current();
      if (!worker || worker.closing) throw new Error(SECTION_GONE);
      await worker.ready;
      worker.lastUsed = Date.now();
      armIdle(worker);
      return worker;
    };
    const contextOf = async worker => (await dispatchTo(worker, 'state', {})).context;
    const run = async (body, progress) => {
      const name = body.name;
      const args = body.arguments || {};
      if (name === 'switch_sequence') {
        if (typeof args.id !== 'string' || !args.id) throw new Error('switch_sequence needs the id of a sequence.');
        if (args.id === visibleSequenceId) {
          // Back to the timeline the user is viewing: that is the editor window's own lane.
          const worker = current();
          if (worker) destroy(worker, SECTION_GONE);
          const state = await askFront('state', {});
          return { ok: true, context: state.context };
        }
        return { ok: true, context: await contextOf(await ensureShadow(projectPath, args.id)) };
      }
      if (name === 'create_section') {
        // The editor window adds the section (it owns the project) without
        // opening it - under the top timeline of where this client is working,
        // which need not be the one the user is viewing.
        const anchorSequenceId = current()?.shadow.sequenceId || visibleSequenceId;
        const made = await askFront('shadowCreateSection', { projectPath, name: typeof args.name === 'string' ? args.name : undefined, anchorSequenceId });
        if (!made?.ok) throw new Error(made?.error || 'Could not create a section.');
        let worker;
        try { worker = await ensureShadow(projectPath, made.id); }
        catch (error) {
          // It exists now; a retry must not make a second one.
          throw new Error(`The section "${made.name}" was created (id ${made.id}), but a hidden editor could not open it: ${error.message} Do not create it again; call switch_sequence with that id.`);
        }
        return { id: made.id, name: made.name, active: made.id, context: await contextOf(worker) };
      }
      const worker = await usable();
      // Every command for the project comes here while this editor exists. One
      // that carries the context of the timeline the user is viewing was read
      // from the editor window, and would be refused further on as stale;
      // say what is going on instead.
      if (body.context && body.context.sequenceId === visibleSequenceId && visibleSequenceId !== worker.shadow.sequenceId) {
        throw new Error(`A hidden editor holds sequence ${worker.shadow.sequenceId} of this project, so commands for the project go there. Read state with project set to continue in that sequence, or call switch_sequence with ${visibleSequenceId} to edit the timeline the user is viewing.`);
      }
      if (name === 'rename_sequence') {
        const renamed = await askFront('shadowRenameSequence', { projectPath, id: args.id, name: args.name });
        if (!renamed?.ok) throw new Error(renamed?.error || 'Could not rename that sequence.');
        return { ok: true, id: renamed.id, name: renamed.name, context: await contextOf(worker) };
      }
      return dispatchTo(worker, 'call', body, progress).finally(() => {
        const gated = worker.shadow.gated;
        if (gated === null) return;
        worker.shadow.gated = null;
        askFront('shadowEnd', { projectPath, id: gated }).catch(() => {});
      });
    };
    return {
      key: `shadow:${key}`,
      projectPath,
      /** Added to state replies: which timeline this lane holds, and which one the user is viewing. */
      describe: () => {
        const worker = current();
        return worker ? { headless: { sequenceId: worker.shadow.sequenceId, visibleSequenceId } } : {};
      },
      dispatch: async (method, body, progress) => {
        if (method !== 'call') return dispatchTo(await usable(), method, body, progress);
        laneBusy.set(key, (laneBusy.get(key) || 0) + 1);
        try { return await run(body, progress); }
        finally {
          const left = (laneBusy.get(key) || 1) - 1;
          if (left > 0) laneBusy.set(key, left); else laneBusy.delete(key);
        }
      },
      cancel: id => { try { current()?.readySender?.send('automation:cancel', { id }); } catch { /* gone */ } },
    };
  }

  const onReady = event => {
    const worker = bySender(event.sender);
    if (!worker) return;
    worker.readySender = event.sender;
    worker.resolveReady();
  };
  const onReply = (event, message) => {
    const worker = bySender(event.sender);
    const item = worker?.pending.get(message?.id);
    if (!item) return;
    if (message.heartbeat) { item.alive(); return; }
    if (message.progress !== undefined) { item.alive(); item.progress?.(message.progress); return; }
    clearTimeout(item.timer);
    worker.pending.delete(message.id);
    worker.lastUsed = Date.now();
    if (message.error) item.reject(new Error(message.error)); else item.resolve(message.result);
    if (detachedExports.has(worker) && !worker.pending.size) destroy(worker, 'Export finished.');
  };
  const onInit = event => {
    const worker = bySender(event.sender);
    if (!worker) return { ok: false, error: 'Not a background editor.' };
    // Preferences are optional. A front page still loading media must not
    // keep a hidden editor from starting (webContents.executeJavaScript waits
    // for the page's load event).
    let storageTimer;
    const storageRead = Promise.race([
      Promise.resolve().then(() => getEditorStorage?.()),
      new Promise(resolve => { storageTimer = setTimeout(() => resolve({}), STORAGE_TIMEOUT_MS); }),
    ]).catch(() => ({})).finally(() => clearTimeout(storageTimer));
    return storageRead.then(storage => {
      const seeded = {};
      for (const [k, v] of Object.entries(storage || {})) {
        if (!STORAGE_SKIP.has(k) && typeof v === 'string' && v.length <= STORAGE_MAX_VALUE) seeded[k] = v;
      }
      return { ok: true, projectPath: worker.projectPath, storage: seeded, shadow: worker.shadow ? { sequenceId: worker.shadow.sequenceId } : null };
    });
  };
  const onFailed = (event, message) => {
    const worker = bySender(event.sender);
    if (!worker) return;
    const detail = String(message || 'unknown error');
    const error = new Error(worker.shadow ? detail : `Could not open the project in the background: ${detail}`);
    worker.failReady(error);
    destroy(worker, error.message);
  };
  const onWorkerSaved = (event, filePath) => {
    const worker = bySender(event.sender);
    // A shadow never writes the file; the editor window does.
    if (!worker || worker.shadow || normalizeProjectPath(filePath) !== worker.key) return;
    onSaved?.(worker.projectPath);
  };

  /** A shadow's request to the editor window. */
  const relay = async (event, method, body) => {
    const worker = bySender(event.sender);
    if (!worker || !worker.shadow) return { ok: false, gone: true, error: 'Not a hidden section editor.' };
    let res;
    try { res = await askFront(method, { ...body, projectPath: worker.projectPath, sequenceId: worker.shadow.sequenceId }); }
    catch (error) { return { ok: false, error: `The editor window did not answer (${error.message}). Read state again.` }; }
    // The editor window no longer lends this timeline out (the user opened or
    // deleted it, or left the project): the command in flight fails with that
    // reason, then the shadow closes.
    if (res && res.gone) closeWhenIdle(worker, res.error);
    return res || { ok: false, error: 'The editor window sent no answer.' };
  };
  const onSectionSync = (event, payload) => relay(event, 'shadowSync', { have: payload?.have ?? null, stale: payload?.stale === true });
  const onSectionBegin = async (event, payload) => {
    const id = String(payload?.id || '');
    const res = await relay(event, 'shadowBegin', { id, name: String(payload?.name || '') });
    const worker = bySender(event.sender);
    if (res?.ok && worker?.shadow) worker.shadow.gated = id;
    return res;
  };
  const onSectionMerge = (event, payload) => relay(event, 'shadowMerge', {
    baseKey: payload?.baseKey,
    label: payload?.label,
    content: payload?.content,
    assets: payload?.assets,
    assetPatches: payload?.assetPatches,
  });
  const onSectionSave = event => relay(event, 'shadowSave', {});

  ipcMain.on('automation:ready', onReady);
  ipcMain.on('automation:reply', onReply);
  ipcMain.on('automation:workerFailed', onFailed);
  ipcMain.on('automation:workerSaved', onWorkerSaved);
  ipcMain.handle('automation:workerInit', onInit);
  ipcMain.handle('automation:sectionSync', onSectionSync);
  ipcMain.handle('automation:sectionBegin', onSectionBegin);
  ipcMain.handle('automation:sectionMerge', onSectionMerge);
  ipcMain.handle('automation:sectionSave', onSectionSave);

  return {
    /** The lane a background project's commands run on. */
    async lane(projectPath) {
      const worker = await acquire(projectPath);
      return {
        key: `background:${worker.key}`,
        projectPath: worker.projectPath,
        dispatch: (method, body, progress) => {
          if (worker.closing || !workers.has(worker.key)) return Promise.reject(new Error('That project was handed back to the editor window. Read state again.'));
          worker.lastUsed = Date.now();
          armIdle(worker);
          return dispatchTo(worker, method, body, progress);
        },
        cancel: id => { try { worker.readySender?.send('automation:cancel', { id }); } catch { /* gone */ } },
      };
    },
    /** How the pool asks the editor window for a project, a merge or a save: (method, body) => Promise. */
    setFront(request) { front = request; },
    /**
     * Where a request for the project that is open in the editor window runs.
     *
     * null: in the editor window, on the timeline the user is viewing. Otherwise
     * the lane of a hidden editor for another timeline of it - opened by a
     * switch_sequence to a timeline the user is not viewing (or create_section),
     * and from then on used by every request for the project until it closes.
     * That includes a command still carrying the visible timeline's context: a
     * client that switched and then read state without naming the project must
     * be told so, not left to edit the timeline it believes it left.
     *
     * @param visibleSequenceId the timeline the user is viewing
     * @param call the request body of a command; null for a state read
     */
    frontLane(projectPath, visibleSequenceId, call = null) {
      const worker = workers.get(normalizeProjectPath(projectPath));
      if (worker && !worker.shadow) throw new Error('That project is being handed back to the editor window. Retry in a moment.');
      if (worker?.closing) throw new Error('That section is being handed back to the editor window. Retry in a moment.');
      const name = call?.name;
      const opens = name === 'create_section' || (name === 'switch_sequence' && call.arguments?.id !== visibleSequenceId);
      return worker || opens ? sectionLane(projectPath, visibleSequenceId) : null;
    },
    /** The timeline a hidden editor holds for this project while it is in front, if any. */
    shadowInfo(projectPath) {
      const worker = workers.get(normalizeProjectPath(projectPath));
      return worker && worker.shadow && !worker.closing ? { sequenceId: worker.shadow.sequenceId } : null;
    },
    /**
     * The editor window wants a lent-out timeline back: the user opened it, or
     * is leaving the project. A command that may be changing the timeline is
     * let finish - its merge reaches the editor window before this resolves -
     * then the shadow closes. Anything else in flight (a read, a transcription)
     * has nothing to hand back, so the user is not kept waiting for it.
     */
    async releaseShadow(projectPath) {
      const worker = workers.get(normalizeProjectPath(projectPath));
      if (!worker || !worker.shadow) return { ok: true, held: false };
      worker.closing = true;
      if (worker.shadow.gated !== null) await drain(worker);
      destroy(worker, SECTION_GONE);
      return { ok: true, held: true };
    },
    /** True while the editor recently took this project back and is still switching to it. */
    claimedByEditor(projectPath) {
      const at = claims.get(normalizeProjectPath(projectPath));
      return !!at && Date.now() - at < FRONT_CLAIM_MS;
    },
    /**
     * The editor wants to show this project. Let the worker finish the command
     * it is running (it saves after each one), then close it. Resolves with
     * held=true when a worker had the project, so the editor re-reads the file.
     */
    async handoff(projectPath) {
      const key = normalizeProjectPath(projectPath);
      claims.set(key, Date.now());
      const worker = workers.get(key);
      if (!worker) return { ok: true, held: false };
      worker.closing = true;
      const pending = [...worker.pending.values()];
      if (!worker.shadow && pending.length > 0 && pending.every(item => item.method === 'call' && item.name === 'export_timeline')) {
        // Export renders a snapshot and does not change the project. Let the
        // user open the saved file while that render finishes independently.
        workers.delete(key);
        clearTimeout(worker.idleTimer);
        detachedExports.add(worker);
        return { ok: true, held: true };
      }
      await drain(worker);
      destroy(worker, 'Project handed back to the editor window.');
      claims.set(key, Date.now());
      // A shadow wrote nothing to disk: there is no newer file to re-read.
      return { ok: true, held: !worker.shadow };
    },
    list() {
      return [...workers.values()].map(w => ({ projectPath: w.projectPath, busy: w.pending.size > 0 || !!laneBusy.get(w.key), ready: !!w.readySender, shadow: w.shadow ? w.shadow.sequenceId : null }));
    },
    closeAll() {
      for (const worker of [...workers.values()]) destroy(worker, 'CueTwin is closing.');
      for (const worker of [...detachedExports]) destroy(worker, 'CueTwin is closing.');
    },
    dispose() {
      this.closeAll();
      ipcMain.removeListener('automation:ready', onReady);
      ipcMain.removeListener('automation:reply', onReply);
      ipcMain.removeListener('automation:workerFailed', onFailed);
      ipcMain.removeListener('automation:workerSaved', onWorkerSaved);
      ipcMain.removeHandler('automation:workerInit');
      ipcMain.removeHandler('automation:sectionSync');
      ipcMain.removeHandler('automation:sectionBegin');
      ipcMain.removeHandler('automation:sectionMerge');
      ipcMain.removeHandler('automation:sectionSave');
    },
  };
}

module.exports = { createWorkerPool, normalizeProjectPath, isProjectFilePath };
