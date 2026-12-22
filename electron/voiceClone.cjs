/**
 * Voice clone engine bridge - the same F5-TTS backend that used to run inside
 * the standalone VoiceStudio app (removed; its trained voice and inference
 * server live on at D:\Applications\VoiceStudio and are now driven from here).
 *
 * CueTwin owns process lifecycle only. Generation itself is a plain HTTP
 * call from the renderer straight to 127.0.0.1:7717 - same pattern as the
 * Ollama calls in ai/config.ts - so this module's only job is "is the
 * server up, and if not, start it."
 */
const { spawn } = require('child_process');
const net = require('net');
const path = require('path');
const fs = require('fs');

function voiceRoot() { return require('./voiceRuntime.cjs').getVoiceRoot(); }
function BACKEND_PY() { return path.join(voiceRoot(), 'backend', 'venv', 'Scripts', 'python.exe'); }
function SERVER_PY() { return path.join(voiceRoot(), 'backend', 'server.py'); }
function F5_PY() { return path.join(voiceRoot(), 'f5venv', 'Scripts', 'python.exe'); }
function F5_SERVICE() { return path.join(voiceRoot(), 'f5_service.py'); }
function SOVITS_DIR() { return path.join(voiceRoot(), 'gptsovits', 'GPT-SoVITS-v2pro-20250604'); }
function SOVITS_PY() { return path.join(SOVITS_DIR(), 'runtime', 'python.exe'); }
function SOVITS_API() { return path.join(SOVITS_DIR(), 'api_v2.py'); }
function QWEN_PY() { return path.join(voiceRoot(), 'qwenvenv', 'Scripts', 'python.exe'); }
function QWEN_SERVICE() { return path.join(voiceRoot(), 'qwen3_service.py'); }

const BACKEND_URL = 'http://127.0.0.1:7717';
const F5_URL = 'http://127.0.0.1:9881';
const SOVITS_URL = 'http://127.0.0.1:9880';
const QWEN_URL = 'http://127.0.0.1:9882';

/** Backend refusals that mean "a voice job owns the GPU right now" - surfaced, not skipped. */
const DESIGN_BUSY_RE = /before generating|before training|current (voice )?job/i;

/** How long a quiet port gets to answer /health before we conclude nobody is there. */
const ADOPT_PROBE_MS = 5000;

let backendProc = null;
let f5Proc = null;
let sovitsProc = null;
let qwenProc = null;

/** Voice-engine state exposed to the editor Audio tab. */
const state = {
  status: 'idle', // idle | starting | ready | error
  message: '',
  error: null,
  backendUrl: BACKEND_URL,
};
const listeners = new Set();

function setState(patch) {
  Object.assign(state, patch);
  for (const fn of [...listeners]) {
    try {
      fn({ ...state });
    } catch {
      /* a dead renderer must not break the others */
    }
  }
}

function onState(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function getState() {
  return { ...state };
}

/** In-flight starts, so concurrent callers share one attempt. */
let starting = null;
let startingBackend = null;

async function alive(url) {
  try {
    const res = await fetch(`${url}/health`, { signal: AbortSignal.timeout(4000) });
    return res.status < 500;
  } catch {
    return false;
  }
}

async function waitReady(url, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await alive(url)) return true;
    await new Promise((r) => setTimeout(r, 800));
  }
  return false;
}

/** Services found already answering, so the "adopted" line prints once per launch, not per Generate. */
const adopted = new Set();

function noteAdopted(url, label) {
  if (adopted.has(url)) return;
  adopted.add(url);
  console.log(`[voice] adopted ${label} already running at ${url}`);
}

/**
 * TCP-level "is anything listening" check. A bound port whose /health stays
 * silent is a service still loading its model, or another app's copy - either
 * way a second python.exe would only fail to bind and take the GPU with it.
 */
function portBound(url) {
  const port = Number(new URL(url).port);
  return new Promise((resolve) => {
    const sock = net.connect({ host: '127.0.0.1', port });
    const finish = (bound) => {
      sock.destroy();
      resolve(bound);
    };
    sock.setTimeout(1500);
    sock.once('connect', () => finish(true));
    sock.once('timeout', () => finish(true));
    sock.once('error', () => finish(false));
  });
}

/**
 * Work out whether `label` needs spawning at all. Anything that answers
 * /health within the probe window is adopted as-is: it may belong to an earlier
 * CueTwin instance, a manual launch, or a batch job, and it is never ours to
 * stop. Returns 'ready' (answering), 'bound' (listening, not healthy yet) or
 * 'free' (nothing there - safe to spawn).
 */
async function probeService(url, label) {
  if (await waitReady(url, ADOPT_PROBE_MS)) {
    noteAdopted(url, label);
    return 'ready';
  }
  if (await portBound(url)) {
    console.log(`[voice] ${label}: ${url} is bound but not answering /health yet - waiting instead of spawning`);
    return 'bound';
  }
  console.log(`[voice] ${label}: nothing on ${url} - spawning`);
  return 'free';
}

async function startBackend() {
  if (!fs.existsSync(BACKEND_PY()) || !fs.existsSync(SERVER_PY())) {
    throw new Error(`Voice engine not found at ${voiceRoot()}. Was it moved or deleted?`);
  }
  const probe = await probeService(BACKEND_URL, 'voice engine');
  if (probe === 'ready') return;
  if (probe === 'bound') {
    if (await waitReady(BACKEND_URL, 180000)) {
      noteAdopted(BACKEND_URL, 'voice engine');
      return;
    }
    throw new Error(`Voice engine port ${new URL(BACKEND_URL).port} is in use but not answering. Close the other copy or check backend.log.`);
  }
  assertPythonEnv(BACKEND_PY(), 'Voice engine');
  backendProc = spawnPy(BACKEND_PY(), ['-u', SERVER_PY()], path.join(voiceRoot(), 'backend'), 'backend.log', true);
  backendProc.on('exit', () => {
    backendProc = null;
  });
  const backend = await waitUntilHealthy(BACKEND_URL, 180000, backendProc, 'backend.log', 'Voice engine');
  if (!backend.ok) throw new Error(backend.error);
}

async function ensureBackend(onProgress) {
  if (await alive(BACKEND_URL)) {
    noteAdopted(BACKEND_URL, 'voice engine');
    return;
  }
  onProgress?.('Starting local voice services...');
  if (!startingBackend) {
    startingBackend = startBackend().finally(() => {
      startingBackend = null;
    });
  }
  await startingBackend;
}

async function pauseDesignModel() {
  try {
    const res = await fetch(`${BACKEND_URL}/design/pause`, {
      method: 'POST', signal: AbortSignal.timeout(15000),
    });
    if (res.ok || res.status === 404) return true;
    let detail = await res.text();
    try { detail = JSON.parse(detail).detail || detail; } catch { /* plain backend error */ }
    if (DESIGN_BUSY_RE.test(String(detail))) {
      setState({ status: 'error', message: '', error: detail || 'Could not pause the local design model.' });
      return false;
    }
    console.warn('[voice] design pause skipped:', detail);
    return true;
  } catch (error) {
    // Nothing listening yet is fine - generation can still load.
    console.warn('[voice] design pause skipped:', error instanceof Error ? error.message : error);
    return true;
  }
}

async function resolveVoiceEngine(voiceId = '') {
  let engine = await defaultVoiceEngine(voiceId);
  for (let i = 0; !engine && i < 8; i++) {
    await new Promise((r) => setTimeout(r, 400));
    engine = await defaultVoiceEngine(voiceId);
  }
  if (engine) return engine;
  if (fs.existsSync(QWEN_PY())) return 'qwen3';
  if (fs.existsSync(SOVITS_PY())) return 'gptsovits';
  if (fs.existsSync(F5_PY())) return 'f5';
  return '';
}

async function defaultVoiceEngine(voiceId = '') {
  try {
    const res = await fetch(`${BACKEND_URL}/voices`, { signal: AbortSignal.timeout(4000) });
    if (!res.ok) return '';
    const payload = await res.json();
    const target = voiceId || payload.default;
    const voice = (payload.voices || []).find((item) => item.id === target);
    return String(voice?.engine || '').toLowerCase();
  } catch {
    return '';
  }
}

async function blockingVoiceWorkActive() {
  try {
    const res = await fetch(`${BACKEND_URL}/voices`, { signal: AbortSignal.timeout(4000) });
    if (!res.ok) return false;
    const payload = await res.json();
    return (payload.voices || []).some((voice) =>
      voice.mode !== 'designed' && voice.training &&
      (voice.training.status === 'queued' || voice.training.status === 'running')
    );
  } catch {
    return false;
  }
}


async function hasPausedDesign() {
  try {
    const res = await fetch(`${BACKEND_URL}/voices`, { signal: AbortSignal.timeout(4000) });
    if (!res.ok) return false;
    const payload = await res.json();
    return (payload.voices || []).some((voice) =>
      voice.mode === 'designed' && voice.training?.status === 'paused'
    );
  } catch {
    return false;
  }
}

async function designModelPaused() {
  try {
    const res = await fetch(`${BACKEND_URL}/design/runtime`, { signal: AbortSignal.timeout(4000) });
    if (!res.ok) return false;
    const runtime = await res.json();
    return runtime.worker_status === 'paused';
  } catch {
    return false;
  }
}

const LOG_DIR = path.join(voiceRoot(), 'logs');

function pythonEnvCfg(pyExe) {
  return path.normalize(path.join(path.dirname(pyExe), '..', 'pyvenv.cfg'));
}

function assertPythonEnv(pyExe, label) {
  if (!fs.existsSync(pyExe)) {
    throw new Error(`${label} is missing (${pyExe}).`);
  }
  if (path.basename(path.dirname(pyExe)).toLowerCase() !== 'scripts') return;
  const cfg = pythonEnvCfg(pyExe);
  if (!fs.existsSync(cfg)) {
    throw new Error(`${label} cannot start: its Python environment is broken (missing ${cfg}).`);
  }
}

function lastLogLines(logName) {
  try {
    const text = fs.readFileSync(path.join(LOG_DIR, logName), 'utf8').trim();
    if (!text) return '';
    const lines = text.split(/\r?\n/).filter((line) => line.trim() && !/^--- launched /.test(line));
    return lines.slice(-6).join(' ').replace(/\s+/g, ' ').slice(0, 400);
  } catch {
    return '';
  }
}

function waitUntilHealthy(url, timeoutMs, proc, logName, label) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (ok, error) => {
      if (done) return;
      done = true;
      proc.removeListener('exit', onExit);
      resolve(ok ? { ok: true } : { ok: false, error });
    };
    const onExit = (code) => {
      const detail = lastLogLines(logName);
      finish(
        false,
        `${label} stopped before it was ready${code == null ? '' : ` (exit ${code})`}.${detail ? ` ${detail}` : ''}`,
      );
    };
    if (proc.exitCode != null) {
      onExit(proc.exitCode);
      return;
    }
    proc.once('exit', onExit);
    waitReady(url, timeoutMs)
      .then((ready) => {
        if (ready) finish(true);
        else {
          const detail = lastLogLines(logName);
          finish(
            false,
            `${label} did not finish loading in time.${detail ? ` ${detail}` : ` Check ${path.join(LOG_DIR, logName)}.`}`,
          );
        }
      })
      .catch((error) => finish(false, error instanceof Error ? error.message : String(error)));
  });
}

/** python.exe is a console app. A GUI parent (CueTwin) plus Node's
 *  `detached: true` allocates a new terminal - the VoiceStudio window.
 *  pythonw.exe is the windowless twin; fall back to python.exe if missing. */
function windowsPython(pyExe) {
  if (process.platform !== 'win32') return pyExe;
  const exe = String(pyExe || '');
  if (/pythonw\.exe$/i.test(exe)) return exe;
  if (/python\.exe$/i.test(exe)) {
    const hidden = exe.replace(/python\.exe$/i, 'pythonw.exe');
    if (fs.existsSync(hidden)) return hidden;
  }
  return exe;
}

function spawnPy(pyExe, args, cwd, logName, persistent = false) {
  let logFd;
  if (persistent) {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    logFd = fs.openSync(path.join(LOG_DIR, logName), 'a');
    fs.writeSync(logFd, `\n--- launched ${new Date().toISOString()} ---\n`);
  }
  const proc = spawn(windowsPython(pyExe), args, {
    cwd,
    stdio: persistent ? ['ignore', logFd, logFd] : ['ignore', 'pipe', 'pipe'],
    // Detached python.exe on Windows always gets its own console - the
    // VoiceStudio terminal on CueTwin launch. Stay attached here; a
    // --cuetwin-voice-worker process keeps generation alive after quit.
    detached: persistent && process.platform !== 'win32',
    windowsHide: true,
    env: require('./voiceProcessEnv.cjs').voiceProcessEnv(voiceRoot()),
  });
  if (persistent) {
    fs.closeSync(logFd);
    if (process.platform !== 'win32') proc.unref();
    return proc;
  }
  // Discarding this output is exactly what made the earlier startup deadlock
  // invisible - a silent hang looks identical to a silent crash without it.
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    const stream = fs.createWriteStream(path.join(LOG_DIR, logName), { flags: 'a' });
    stream.write(`\n--- launched ${new Date().toISOString()} ---\n`);
    proc.stdout.pipe(stream);
    proc.stderr.pipe(stream);
  } catch {
    proc.stdout.on('data', () => {});
    proc.stderr.on('data', () => {});
  }
  return proc;
}

/**
 * Starts the default voice's services if they are not already answering, then
 * waits for that route to report healthy. Idempotent - safe to call before every generation,
 * the way the composer opens it, since a repeat call just finds them already
 * up and returns immediately. Concurrent callers (the launch warm-up and a
 * fast user pressing Generate) share the single in-flight attempt rather than
 * racing to spawn duplicate servers that cannot bind the port.
 */
function engineUrl(engine) {
  if (engine === 'chatterbox') return BACKEND_URL;
  if (engine === 'f5') return F5_URL;
  if (engine === 'qwen3') return QWEN_URL;
  return SOVITS_URL;
}

async function ensureRunning(voiceId = '', onProgress) {
  if (builtinHandoff) return { ok: false, error: 'CueTwin is releasing an idle voice model for AI. Retry speech when that reply finishes.' };
  // Backward-compatible with the old ensureRunning(progress) call shape.
  if (typeof voiceId === 'function') {
    onProgress = voiceId;
    voiceId = '';
  }
  const off = onProgress ? onState((s) => s.message && onProgress(s.message)) : null;
  try {
    if ((await alive(BACKEND_URL)) && (await blockingVoiceWorkActive())) {
      return { ok: false, error: 'Finish the current voice creation job before generating audio.' };
    }
    const selectedEngine = await resolveVoiceEngine(voiceId);
    const selectedReady = await alive(engineUrl(selectedEngine));
    if ((await alive(BACKEND_URL)) && selectedReady) {
      noteAdopted(BACKEND_URL, 'voice engine');
      noteAdopted(engineUrl(selectedEngine), `${selectedEngine || 'voice'} service`);
      if (!(await pauseDesignModel())) {
        return { ok: false, error: state.error || 'Could not prepare the current voice design for audio.' };
      }
      setState({ status: 'ready', message: '', error: null });
      return { ok: true, backendUrl: BACKEND_URL };
    }
    if (!starting) {
      starting = startEngines(voiceId).finally(() => {
        starting = null;
      });
    }
    let result = await starting;
    // A launch warm-up and a fast request for another engine can overlap. The
    // second pass starts only the newly requested engine.
    const required = await resolveVoiceEngine(voiceId);
    const ready = await alive(engineUrl(required));
    if (result.ok && !ready) {
      if (!starting) {
        starting = startEngines(voiceId).finally(() => {
          starting = null;
        });
      }
      result = await starting;
    }
    return result;
  } finally {
    off?.();
  }
}

async function startEngines(voiceId = '') {
  const notify = (m) => setState({ status: 'starting', message: m, error: null });
  const fail = (error) => {
    setState({ status: 'error', message: '', error });
    return { ok: false, error };
  };

  try {
    await ensureBackend(notify);
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }

  // Qwen VoiceDesign stays resident after launch. Audio generation gets the
  // GPU by asking the local worker to release it before GPT-SoVITS/F5 starts.
  if (!(await pauseDesignModel())) {
    return { ok: false, error: state.error || 'Could not free the local design model.' };
  }

  const selectedEngine = await resolveVoiceEngine(voiceId);

  // GPT-SoVITS is the engine the user's own voice actually generates on (the
  // fully trained v2ProPlus fine-tune - voices/sameek/voice.json routes to
  // it). Skipping it here was the "doesn't sound like me + background noise"
  // bug: with 9880 down, generation silently fell through to the interrupted
  // F5 fine-tune, which is markedly worse.
  // Each engine goes through the same gate: adopt what already answers, wait
  // on a port something else is still bringing up, and only spawn into a free
  // port. A worker we did not start is never on our kill list either.
  const bringUp = async ({ url, label, logName, timeoutMs, spawnProc }) => {
    const probe = await probeService(url, label);
    if (probe === 'ready') return null;
    if (probe === 'bound') {
      if (await waitReady(url, timeoutMs)) {
        noteAdopted(url, label);
        return null;
      }
      return `${label} at ${url} is in use but never answered. Close the other copy or check ${path.join(LOG_DIR, logName)}.`;
    }
    const proc = spawnProc();
    const result = await waitUntilHealthy(url, timeoutMs, proc, logName, label);
    return result.ok ? null : result.error;
  };

  if (selectedEngine === 'qwen3' && fs.existsSync(QWEN_PY())) {
    notify('Loading your voice...');
    try {
      assertPythonEnv(QWEN_PY(), 'Qwen voice engine');
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error));
    }
    // Model load is ~10 s warm, longer on a cold disk; the first clone prompt
    // is built on the first request. If Python dies immediately (broken venv),
    // fail now instead of waiting out the timeout with a fake "still loading".
    const error = await bringUp({
      url: QWEN_URL,
      label: 'Voice model',
      logName: 'qwen3.log',
      timeoutMs: 240000,
      spawnProc: () => {
        const owned = spawnPy(QWEN_PY(), ['-u', QWEN_SERVICE(), '-p', '9882', '--warm'], voiceRoot(), 'qwen3.log', true);
        qwenProc = owned;
        owned.on('exit', () => {
          if (qwenProc === owned) qwenProc = null;
        });
        return owned;
      },
    });
    if (error) return fail(error);
  }

  if (selectedEngine !== 'f5' && selectedEngine !== 'qwen3' && selectedEngine !== 'chatterbox' && fs.existsSync(SOVITS_PY())) {
    notify('Loading your trained voice...');
    // api_v2 has no /health route; a 404 still means it's serving. alive()
    // treats any non-5xx as up, same as the backend's own probe.
    const error = await bringUp({
      url: SOVITS_URL,
      label: 'Trained voice',
      logName: 'sovits.log',
      timeoutMs: 180000,
      spawnProc: () => {
        sovitsProc = spawnPy(
          SOVITS_PY(),
          [SOVITS_API(), '-a', '127.0.0.1', '-p', '9880', '-c', 'GPT_SoVITS/configs/tts_infer.yaml'],
          SOVITS_DIR(),
          'sovits.log',
          true,
        );
        sovitsProc.on('exit', () => {
          sovitsProc = null;
        });
        return sovitsProc;
      },
    });
    if (error) return fail(error);
  }

  // The owner's trained voice is GPT-SoVITS. Starting the unused F5 model here
  // occupies the GPU and previously blocked the Voice Clone UI for its entire
  // cold-load timeout before it could send a GPT-SoVITS job.
  // Never silently switch a trained voice to F5 on low VRAM - the backend's
  // gpu_profile() lowers chunk/candidates instead of changing engine.
  if (selectedEngine === 'f5' && fs.existsSync(F5_PY())) {
    notify('Loading the voice model...');
    // First load pulls the checkpoint onto the GPU - slower than the backend.
    const error = await bringUp({
      url: F5_URL,
      label: 'Voice model',
      logName: 'f5.log',
      timeoutMs: 180000,
      spawnProc: () => {
        f5Proc = spawnPy(F5_PY(), ['-u', F5_SERVICE(), '-p', '9881'], voiceRoot(), 'f5.log', true);
        f5Proc.on('exit', () => {
          f5Proc = null;
        });
        return f5Proc;
      },
    });
    if (error) return fail(error);
  }

  setState({ status: 'ready', message: '', error: null });
  return { ok: true, backendUrl: BACKEND_URL };
}

async function shutdown({ keepEngines = false } = {}) {
  // The backend is shared by app instances. Closing one editor must not
  // disconnect another editor's generation or audio download.
  if (keepEngines) {
    setState({ status: 'idle', message: '', error: null });
    return;
  }
  await stopOwnedVoiceProcesses();
  backendProc = null;
  f5Proc = null;
  sovitsProc = null;
  qwenProc = null;
  setState({ status: 'idle', message: '', error: null });
}

async function releaseModels() {
  // An already-running local worker may belong to an earlier app instance.
  // Ask it to release model allocations before stopping our own process trees.
  try {
    const response = await fetch(`${QWEN_URL}/unload`, { method: 'POST', signal: AbortSignal.timeout(15000) });
    if (response.status === 409) throw new Error('Finish the current voice generation before training.');
    if (!response.ok && response.status !== 404) throw new Error(await response.text());
  } catch (error) {
    if (error.message?.includes('before training')) throw error;
    if (!(error instanceof TypeError)) throw error;
  }
  await stopOwnedVoiceProcesses();
  setState({ status: 'idle', message: 'Voice models paused for voice creation...', error: null });
  return { ok: true };
}

let builtinHandoff = null;
async function suspendIdleForBuiltin() {
  // A 16 GB PC cannot keep the CPU voice model and the editor's LLM resident.
  // Only a process launched by this app may be asked to release its model.
  if (require('os').freemem() >= 8 * 1024 ** 3) return { unloaded: false, busy: false };
  if (starting) return { unloaded: false, busy: true };
  if (!qwenProc || qwenProc.exitCode !== null) return { unloaded: false, busy: false };
  if (builtinHandoff) return builtinHandoff;
  const owned = qwenProc;
  builtinHandoff = (async () => {
    const response = await fetch(`${QWEN_URL}/unload?handoff=true`, { method: 'POST', signal: AbortSignal.timeout(15000) });
    // The worker checks its generation lock before changing any model state.
    if (response.status === 409) return { unloaded: false, busy: true };
    if (!response.ok) throw new Error('Could not pause the idle voice model before starting CueTwin AI.');
    if ((await response.json()).handoff !== true) throw new Error('Update the voice runtime before switching from speech to CueTwin AI on a low-memory PC.');
    // Windows' CPU allocator retains most model RAM after model=None. The
    // reservation prevents a new take from starting between /unload and exit.
    await stopQwenForBuiltin(owned);
    if (qwenProc === owned) qwenProc = null;
    setState({ status: 'idle', message: '', error: null });
    return { unloaded: true, busy: false };
  })().finally(() => { builtinHandoff = null; });
  return builtinHandoff;
}

async function stopQwenForBuiltin(owned) {
  if (owned.exitCode !== null) return;
  await new Promise((resolve, reject) => {
    let exited = false, killed = process.platform !== 'win32';
    const finish = error => {
      if (!error && !(exited && killed)) return;
      clearTimeout(timer);
      owned.removeListener('exit', onExit);
      error ? reject(error) : resolve();
    };
    const onExit = () => { exited = true; finish(); };
    const timer = setTimeout(() => finish(new Error('The owned voice worker did not release its memory within 30 seconds.')), 30000);
    owned.once('exit', onExit);
    if (process.platform !== 'win32') { owned.kill(); return; }
    const killer = spawn('taskkill', ['/PID', String(owned.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    killer.once('error', finish);
    killer.once('exit', code => {
      if (code !== 0 && !exited) return finish(new Error('Could not stop the owned idle voice worker.'));
      killed = true; finish();
    });
  });
}

async function stopOwnedVoiceProcesses() {
  // Only handles from our own spawnPy calls live in these variables. A worker
  // that was adopted over /health has no handle here and is left running.
  await Promise.all([f5Proc, sovitsProc, qwenProc].filter(Boolean).map((proc) => new Promise((resolve, reject) => {
    if (proc.exitCode !== null) return resolve();
    if (process.platform !== 'win32') { proc.kill(); return resolve(); }
    const killer = spawn('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    killer.once('error', reject);
    killer.once('exit', () => resolve());
  })));
  f5Proc = null;
  sovitsProc = null;
  qwenProc = null;
}

async function finishVoiceGeneration(resumeDesign = false) {
  // Keep the trained voice in VRAM so the next Generate / Generate preview
  // starts synthesizing immediately. Only a paused prompt-design job needs
  // the GPU back - idle Qwen warmup used to steal it after every take and
  // force "Loading your trained voice..." on the following click.
  //
  // Handing it back is now the caller's decision rather than "whenever a
  // paused design exists". A parked design job stays paused indefinitely, so
  // keying off its mere existence evicted the trained voice after EVERY
  // generation in the editor - the reload the user actually sees. Only the
  // Voice Design studio, where the design job is the thing being worked on,
  // asks for the GPU back.
  if (!resumeDesign) return { ok: true, resumed: false };
  const resumeJob = await hasPausedDesign();
  if (!resumeJob) return { ok: true, resumed: false };
  await releaseModels();
  await new Promise((resolve) => setTimeout(resolve, 800));
  try {
    const res = await fetch(`${BACKEND_URL}/design/resume`, {
      method: 'POST', signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) throw new Error(await res.text());
    const result = await res.json();
    const resumed = Boolean(result.resumed);
    setState({
      status: resumed ? 'idle' : 'ready',
      message: resumed ? 'Voice design resumed locally...' : '',
      error: null,
    });
    return { ok: true, resumed };
  } catch (error) {
    return { ok: false, resumed: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Start the backend and the default trained voice as soon as CueTwin opens
 * so the first chat / Generate click does not wait on a cold GPU load.
 * Goes through ensureRunning so a prompt that arrives mid-warmup shares
 * the same in-flight start instead of spawning a second server.
 */
function warmUp(voiceId = '') {
  setState({ status: 'starting', message: 'Starting voice engine...', error: null });
  void (async () => {
    try {
      await ensureBackend((message) => {
        if (message) setState({ status: 'starting', message, error: null });
      });
      const result = await ensureRunning(voiceId);
      if (!result?.ok) {
        setState({
          status: 'error',
          message: '',
          error: result?.error || 'Could not start the voice engine.',
        });
      }
    } catch (error) {
      setState({
        status: 'error',
        message: '',
        error: error instanceof Error ? error.message : String(error),
      });
    }
  })();
}

module.exports = {
  ensureBackend,
  ensureRunning,
  warmUp,
  shutdown,
  releaseModels,
  suspendIdleForBuiltin,
  finishVoiceGeneration,
  onState,
  getState,
  BACKEND_URL,
  DESIGN_BUSY_RE,
  ADOPT_PROBE_MS,
};
