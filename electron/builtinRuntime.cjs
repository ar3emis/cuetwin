const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const manifest = require('./builtin-model.json');

/** Strongest tier first. ensure() walks down this list until one loads. */
function modelSpecs() {
  return [...manifest.models].sort((a, b) => b.needMiB - a.needMiB);
}
function specByTier(tier) {
  return manifest.models.find(m => m.tier === tier) || null;
}

function bundleRoot(app) {
  return app.isPackaged
    ? path.join(process.resourcesPath, 'cuetwin-ai', manifest.bundleId)
    : path.join(__dirname, '..', 'bundled-ai');
}

const MISSING = 'The bundled CueTwin AI files are missing. Install the complete CueTwin AI update; no separate model application is needed.';
// Recognised by the renderer (code MODEL_NOT_DOWNLOADED) and turned into a "Download model" button.
const MODEL_MISSING = 'The CueTwin AI model is not downloaded yet. Open Help > AI Models... to download it (CueTwin Lite is about 2.7 GB).';
function modelMissingError() {
  const error = new Error(MODEL_MISSING);
  error.code = 'MODEL_NOT_DOWNLOADED';
  return error;
}

function executablePath(root) {
  return path.join(root, 'bin', 'llama-server.exe');
}

async function sha256File(file) {
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

/**
 * Hashing 8 GB of weights costs half a minute, and the first chat message is
 * what pays for it. The digest is still checked in full, but once per file per
 * install: the stamp records the size and mtime that produced a matching hash,
 * and any edit to the file moves both.
 */
function createStampStore(file) {
  let data = {};
  try { data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { data = {}; }
  const key = (target) => path.resolve(target).toLowerCase();
  return {
    trusted(target, stat, sha256) {
      const seen = data[key(target)];
      return !!seen && seen.sha256 === sha256 && seen.size === stat.size && seen.mtimeMs === stat.mtimeMs;
    },
    record(target, stat, sha256) {
      data[key(target)] = { sha256, size: stat.size, mtimeMs: stat.mtimeMs };
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, JSON.stringify(data, null, 2));
      } catch { /* A read-only profile only costs the next start another hash. */ }
    },
  };
}

/** Throws unless this exact model file is present, complete and unmodified. */
async function verifyModel(root, spec, stamps, file = path.join(root, spec.modelFile)) {
  if (!fs.existsSync(executablePath(root))) throw new Error(MISSING);
  if (!file || !fs.existsSync(file)) throw modelMissingError();
  const stat = fs.statSync(file);
  if (stat.size !== spec.modelBytes) throw new Error(`The ${spec.label} model is incomplete. Open Help > AI Models... to finish downloading it.`);
  if (stamps?.trusted(file, stat, spec.modelSha256)) return file;
  if (await sha256File(file) !== spec.modelSha256) throw new Error(`The ${spec.label} model failed its integrity check. Delete it and download it again from Help > AI Models...`);
  stamps?.record(file, stat, spec.modelSha256);
  return file;
}

/** Executable/DLL pins come from the archive whose digest is pinned above. */
async function verifyRuntime(root, { stamps = null, files = manifest.runtimeFiles } = {}) {
  if (!fs.existsSync(executablePath(root))) throw new Error(MISSING);
  if (!Array.isArray(files) || !files.length) throw new Error('CueTwin AI runtime integrity pins are missing. Reinstall the complete update.');
  const expected = new Set(files.map(entry => entry.file.toLowerCase()));
  const unexpected = fs.readdirSync(path.join(root, 'bin')).find(name => /\.(?:dll|exe)$/i.test(name) && !expected.has(name.toLowerCase()));
  if (unexpected) throw new Error(`Unexpected CueTwin AI engine file: ${unexpected}. Reinstall the complete update.`);
  for (const entry of files) {
    const file = path.join(root, 'bin', entry.file);
    let stat;
    try { stat = fs.statSync(file); } catch { throw new Error(`The CueTwin AI engine is incomplete (${entry.file}). Reinstall the complete update.`); }
    if (stat.size !== entry.bytes || (!stamps?.trusted(file, stat, entry.sha256) && await sha256File(file) !== entry.sha256)) {
      throw new Error(`The CueTwin AI engine failed its integrity check (${entry.file}). Reinstall the complete update.`);
    }
    stamps?.record(file, stat, entry.sha256);
  }
}

/** Packaging-time check: every tier in the manifest, hashed in full. */
async function verifyBundle(root, { stamps = null } = {}) {
  const executable = executablePath(root);
  if (!fs.existsSync(executable)) throw new Error(MISSING);
  await verifyRuntime(root, { stamps });
  const models = [];
  for (const spec of modelSpecs()) models.push({ ...spec, path: await verifyModel(root, spec, stamps) });
  return { executable, models };
}

/** `locate` returns a complete (exact-size) copy of the tier or null. */
function installedTiers(root, locate = spec => {
  const file = path.join(root, spec.modelFile);
  try { return fs.statSync(file).size === spec.modelBytes ? file : null; } catch { return null; }
}) {
  return modelSpecs().map(spec => ({ tier: spec.tier, label: spec.label, baseModel: spec.baseModel, installed: !!locate(spec) }));
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close(error => error ? reject(error) : resolve(port));
    });
  });
}

function runtimeArgs(model, port, cpuOnly = false, spec = modelSpecs()[0]) {
  // Leave CPU time for playback and the renderer on entry-level machines.
  const threads = Math.max(1, Math.min(8, Math.floor((os.availableParallelism?.() || os.cpus().length || 2) / 2)));
  return ['--model', model, '--alias', manifest.modelId, '--host', '127.0.0.1', '--port', String(port),
    '--ctx-size', String(spec?.contextSize || 16384), '--parallel', '1', '--jinja',
    '--threads', String(threads), '--threads-batch', String(threads),
    '--chat-template-kwargs', '{"enable_thinking":false}', '--reasoning-budget', '0',
    '--n-gpu-layers', cpuOnly ? '0' : 'auto', '--fit', 'on', '--fit-target', '1536',
    ...(cpuOnly ? ['--device', 'none', '--no-warmup'] : []),
    '--no-webui', '--no-slots'];
}

/** nvidia-smi is the only reading that works across driver versions on Windows. */
function queryFreeVramMiB() {
  return new Promise(resolve => {
    let settled = false;
    const done = value => { if (!settled) { settled = true; resolve(value); } };
    let proc;
    try {
      proc = spawn('nvidia-smi', ['--query-gpu=memory.free', '--format=csv,noheader,nounits'], { windowsHide: true });
    } catch { done(null); return; }
    let out = '';
    const timer = setTimeout(() => { try { proc.kill(); } catch { /* already gone */ } done(null); }, 3000);
    proc.stdout.on('data', chunk => { out += chunk.toString(); });
    proc.on('error', () => { clearTimeout(timer); done(null); });
    proc.on('close', code => {
      clearTimeout(timer);
      const first = Number(String(out).split(/\r?\n/).map(l => l.trim()).filter(Boolean)[0]);
      done(code === 0 && Number.isFinite(first) ? first : null);
    });
  });
}

const UPGRADE_SETTLE_MS = 60_000;
const UPGRADE_HEADROOM_MIB = 512;

/** Policy estimates, not a guarantee: reserve memory for Windows and editing. */
function memoryRequiredMiB(spec, cpuOnly = false) {
  return Math.ceil(spec.modelBytes / (1024 * 1024)) + (cpuOnly ? 3072 : 1536);
}

function selectModelSpec(specs, freeVramMiB, freeRamMiB, bonusVramMiB = 0) {
  const fitting = specs.filter(spec => !Number.isFinite(freeRamMiB) || freeRamMiB >= memoryRequiredMiB(spec));
  if (!fitting.length) return null;
  if (!Number.isFinite(freeVramMiB)) return fitting[fitting.length - 1];
  return fitting.find(spec => freeVramMiB + bonusVramMiB >= spec.needMiB) || fitting[fitting.length - 1];
}

/** Owns only CueTwin's child. Never discovers, stops or depends on Ollama. */
function createBuiltinRuntime({ app, root = bundleRoot(app), spawnImpl = spawn, fetchImpl = fetch, startupMs = 180000, freeVram = queryFreeVramMiB, freeRam = () => os.freemem() / (1024 * 1024), verifyModelImpl = verifyModel, verifyRuntimeImpl = verifyRuntime, forceCpu = false, locateModelImpl = null }) {
  let child = null;
  let endpoint = null;
  let starting = null;
  let suspending = null;
  let stopping = false;
  let loadedAt = 0;
  let leases = 0;
  const verified = new Map();
  const apiKey = crypto.randomBytes(32).toString('hex');
  const userData = app.getPath('userData');
  const logDir = path.join(userData, 'logs');
  const stamps = createStampStore(path.join(userData, 'builtin-ai-verified.json'));
  // Weights are downloaded separately (modelStore.cjs); the legacy bundle folder
  // and the local Hugging Face cache still count, so existing installs keep working.
  const locate = locateModelImpl || (spec => require('./modelStore.cjs').locateModel(spec, {
    dirs: [require('./modelStore.cjs').downloadDir(), root],
  }));
  /** Tiers whose weights are present, strongest first. */
  function installedSpecs() {
    return modelSpecs().filter(spec => !!locate(spec));
  }

  function stop() {
    stopping = true;
    const owned = child;
    child = null;
    endpoint = null;
    if (owned && owned.exitCode === null) owned.kill();
  }

  /** Release only our idle child, and wait until its memory can be reclaimed. */
  async function suspendIdle() {
    if (suspending) return suspending;
    if (leases || starting) return { unloaded: false, busy: true };
    const owned = child;
    if (!owned || owned.exitCode !== null) return { unloaded: false, busy: false };
    suspending = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        owned.removeListener('exit', exited);
        reject(new Error('CueTwin AI is still releasing memory. Retry speech shortly.'));
      }, 30000);
      function exited() { clearTimeout(timer); resolve({ unloaded: true, busy: false }); }
      owned.once('exit', exited);
      stop();
    }).finally(() => { suspending = null; });
    return suspending;
  }

  /** The tier that fits the GPU right now; the smallest one when unreadable. */
  async function pickSpec(bonusMiB = 0) {
    const specs = installedSpecs();
    const free = await freeVram();
    return selectModelSpec(specs, free, freeRam(), bonusMiB);
  }

  async function launch(spec, cpuOnly) {
    if (stopping) throw new Error('CueTwin AI startup was cancelled.');
    const ram = freeRam();
    const need = memoryRequiredMiB(spec, cpuOnly);
    if (Number.isFinite(ram) && ram < need) {
      throw new Error(`${spec.label} needs about ${(need / 1024).toFixed(1)} GB of free system memory${cpuOnly ? ' in CPU mode' : ''}. Free memory in unused applications, then retry.`);
    }
    if (!verified.has(spec.tier)) verified.set(spec.tier, await verifyModelImpl(root, spec, stamps, locate(spec)));
    const model = verified.get(spec.tier);
    if (stopping) throw new Error('CueTwin AI startup was cancelled.');
    const port = await freePort();
    fs.mkdirSync(logDir, { recursive: true });
    const fd = fs.openSync(path.join(logDir, 'builtin-ai.log'), 'a');
    let owned;
    try {
      // Child logs go to a file, never to a launcher's detachable console pipe.
      owned = spawnImpl(executablePath(root), runtimeArgs(model, port, cpuOnly, spec), {
        cwd: path.join(root, 'bin'), windowsHide: true, stdio: ['ignore', fd, fd],
        env: { ...process.env, LLAMA_API_KEY: apiKey },
      });
    } finally { fs.closeSync(fd); }
    child = owned;
    let failed = '';
    owned.once('error', error => { failed = error.message; });
    owned.once('exit', code => {
      failed ||= `CueTwin AI engine exited (${code}).`;
      if (child === owned) { child = null; endpoint = null; }
    });
    const origin = `http://127.0.0.1:${port}`;
    const deadline = Date.now() + startupMs;
    while (Date.now() < deadline && child === owned && !failed && !stopping) {
      try {
        const response = await fetchImpl(`${origin}/health`, {
          headers: { Authorization: `Bearer ${apiKey}` }, signal: AbortSignal.timeout(2000),
        });
        if (response.ok && child === owned && !stopping) {
          loadedAt = Date.now();
          endpoint = { ok: true, baseUrl: `${origin}/v1`, apiKey, model: manifest.modelId,
            contextSize: spec.contextSize, backend: cpuOnly ? 'CPU' : 'automatic',
            tier: spec.tier, label: spec.label, baseModel: spec.baseModel, cpuOnly: !!cpuOnly,
            customFineTuned: !!manifest.customFineTuned };
          return endpoint;
        }
      } catch { /* The model is still loading. */ }
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    if (child === owned) { owned.kill(); child = null; }
    throw new Error(failed || `${spec.label} took too long to load. See logs/builtin-ai.log.`);
  }

  /** Strongest tier that fits, then every smaller one, then CPU. */
  async function start() {
    if (!fs.existsSync(executablePath(root))) throw new Error(MISSING);
    await verifyRuntimeImpl(root, { stamps });
    const available = installedSpecs();
    if (!available.length) throw modelMissingError();
    if (forceCpu) return launch(available.at(-1), true);
    const first = await pickSpec();
    if (!first) throw new Error('CueTwin AI needs more free system memory. Free at least 4.1 GB in unused applications, then retry.');
    const ordered = [first, ...available.filter(spec => spec.needMiB < first.needMiB)];
    let lastError = null;
    for (const spec of ordered) {
      try { return await launch(spec, false); }
      catch (error) { if (stopping) throw error; lastError = error; }
    }
    try { return await launch(ordered[ordered.length - 1], true); }
    catch (error) { throw lastError || error; }
  }

  /**
   * The voice worker is usually what pushed a turn down to the small tier, and
   * it releases its cache when idle. A later turn with the GPU back is allowed
   * to reload the strong model, counting the VRAM this one would hand back.
   */
  async function maybeUpgrade() {
    if (!endpoint || endpoint.cpuOnly) return null;
    const current = specByTier(endpoint.tier);
    const best = installedSpecs()[0];
    if (!current || !best || current.tier === best.tier) return null;
    if (Date.now() - loadedAt < UPGRADE_SETTLE_MS) return null;
    const reclaimed = Math.round(current.modelBytes / (1024 * 1024)) - UPGRADE_HEADROOM_MIB;
    const wanted = await pickSpec(reclaimed);
    if (!wanted || wanted.needMiB <= current.needMiB) return null;
    stop();
    stopping = false;
    return launch(wanted, false)
      .catch(error => { if (stopping) throw error; return launch(current, false); });
  }

  /**
   * Every turn takes a lease and gives it back when it ends. Chat tasks and the
   * automation server can be mid-request at the same time, and reloading a tier
   * kills the child they are talking to - so an upgrade only happens when this
   * caller is the only one holding the engine.
   */
  async function ensure() {
    if (suspending) await suspending;
    // Serialize the entire decision, including the asynchronous VRAM query.
    // Otherwise two callers can both decide to upgrade and kill each other's engine.
    if (!starting) {
      starting = (async () => {
        if (endpoint && child?.exitCode === null) {
          return (leases === 0 ? await maybeUpgrade() : null) || endpoint;
        }
        stopping = false;
        return start();
      })().finally(() => { starting = null; });
    }
    const started = await starting;
    if (stopping || !started) throw new Error('CueTwin AI startup was cancelled.');
    leases++;
    return started;
  }

  function release() {
    if (leases > 0) leases--;
  }

  function status() {
    const tiers = installedTiers(root, locate);
    const engine = fs.existsSync(executablePath(root));
    return {
      available: engine && tiers.some(t => t.installed),
      modelsMissing: engine && !tiers.some(t => t.installed),
      running: !!endpoint, starting: !!starting, busy: leases,
      tier: endpoint?.tier || null, label: endpoint?.label || null,
      baseModel: endpoint?.baseModel || modelSpecs()[0]?.baseModel,
      backend: endpoint?.backend || null,
      customFineTuned: !!manifest.customFineTuned, tiers,
    };
  }
  return { ensure, release, stop, suspendIdle, status };
}

module.exports = { createBuiltinRuntime, MODEL_MISSING, bundleRoot, verifyBundle, verifyModel, verifyRuntime, runtimeArgs, modelSpecs, manifest, memoryRequiredMiB, selectModelSpec };
