/**
 * CueTwin AI model store: the assistant's GGUF weights are no longer shipped in
 * the installer. They download on first run (or from Help > AI Models...) from
 * the pinned upstream Hugging Face revisions in builtin-model.json, resume
 * after interruptions, and are verified against the pinned SHA-256 before use.
 *
 * Search order for an installed model (first file with the exact byte size):
 *   1. <data root>/models/cuetwin-ai/<bundleId>/   - where downloads land
 *   2. the legacy bundle folder (resources/cuetwin-ai/<bundleId> or dev bundled-ai)
 *   3. the local Hugging Face cache at the pinned revision (HF_HUB_CACHE, HF_HOME, ...)
 * Integrity (SHA-256) is checked by builtinRuntime before the engine loads a file.
 */
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const manifest = require('./builtin-model.json');

// Lite is what every supported machine can run; Pro is an upgrade for GPUs with room.
const REQUIRED_TIERS = new Set(['lite']);
const LICENSES = { 'Qwen/Qwen3.5-9B': 'Apache-2.0', 'Qwen/Qwen3.5-4B': 'Apache-2.0' };

function parseHfUrl(url) {
  const m = /^https:\/\/huggingface\.co\/([^/]+)\/([^/]+)\/resolve\/([0-9a-f]{40})\/(.+)$/.exec(String(url || ''));
  return m ? { owner: m[1], repo: m[2], revision: m[3], file: decodeURIComponent(m[4]) } : null;
}

function catalog() {
  return [...manifest.models]
    .sort((a, b) => a.needMiB - b.needMiB)
    .map(spec => {
      const hf = parseHfUrl(spec.modelUrl);
      return {
        id: `assistant-${spec.tier}`,
        tier: spec.tier,
        label: String(spec.label || spec.tier).replace(/\u00c2(?=\u00b7)/g, ''),
        feature: spec.tier === 'lite' ? 'CueTwin AI assistant (runs on any supported PC)' : 'CueTwin AI assistant - stronger tier for GPUs with 8 GB+ free VRAM',
        baseModel: spec.baseModel,
        file: spec.modelFile,
        bytes: spec.modelBytes,
        sha256: spec.modelSha256,
        url: spec.modelUrl,
        source: hf ? `huggingface.co/${hf.owner}/${hf.repo}@${hf.revision.slice(0, 7)}` : spec.modelUrl,
        license: LICENSES[spec.baseModel] || 'see license URL',
        licenseUrl: spec.modelLicenseUrl,
        required: REQUIRED_TIERS.has(spec.tier),
      };
    });
}

function specFor(idOrTier) {
  return manifest.models.find(m => m.tier === idOrTier || `assistant-${m.tier}` === idOrTier) || null;
}

function defaultDataRoot() {
  try { return require('./dataRoot.cjs').getDataRoot(); } catch { return null; }
}

/** Where downloads are written. Lives on the chosen data root (user-movable, big-file friendly). */
function downloadDir(dataRootDir = defaultDataRoot()) {
  return path.join(dataRootDir || path.join(os.homedir(), '.cuetwin'), 'models', 'cuetwin-ai', manifest.bundleId);
}

function hfCacheRoots(env = process.env) {
  const roots = [];
  if (env.HF_HUB_CACHE) roots.push(env.HF_HUB_CACHE);
  if (env.HUGGINGFACE_HUB_CACHE) roots.push(env.HUGGINGFACE_HUB_CACHE);
  if (env.HF_HOME) roots.push(path.join(env.HF_HOME, 'hub'), env.HF_HOME);
  if (process.platform === 'win32') roots.push('D:\\HFCache\\hub', 'D:\\HFCache');
  roots.push(path.join(os.homedir(), '.cache', 'huggingface', 'hub'));
  return [...new Set(roots.map(r => path.resolve(r)))];
}

function candidatePaths(spec, { dirs = [], env = process.env } = {}) {
  const out = dirs.filter(Boolean).map(dir => ({ path: path.join(dir, spec.modelFile), where: dir }));
  const hf = parseHfUrl(spec.modelUrl);
  if (hf) {
    for (const root of hfCacheRoots(env)) {
      out.push({ path: path.join(root, `models--${hf.owner}--${hf.repo}`, 'snapshots', hf.revision, hf.file), where: 'huggingface-cache' });
    }
  }
  return out;
}

/** First complete copy (exact size) of this tier, or null. */
function locateModel(spec, opts = {}) {
  for (const c of candidatePaths(spec, opts)) {
    try { if (fs.statSync(c.path).size === spec.modelBytes) return c.path; } catch { /* keep looking */ }
  }
  return null;
}

async function hashFile(file, algorithm = 'sha256', encoding = 'hex') {
  const hash = crypto.createHash(algorithm);
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest(encoding);
}
const sha256File = file => hashFile(file, 'sha256', 'hex');

class PausedError extends Error { constructor() { super('Download paused.'); this.paused = true; } }

/**
 * Resumable, verified download of one model file into `dir`.
 * - Writes <file>.part, resumes with an HTTP Range request; a server that
 *   answers 200 instead of 206 restarts the part from zero.
 * - Retries network errors, 408/429/5xx with exponential backoff.
 * - Verifies SHA-256 before the final rename, so a finished file is always good.
 * - `signal` aborts (pause); the .part is kept for the next resume.
 */
async function downloadModel(spec, opts = {}) {
  return downloadVerified({ url: spec.modelUrl, file: spec.modelFile, bytes: spec.modelBytes, digest: spec.modelSha256 }, opts);
}

/** Generic resumable download with a pinned size and digest (also used for app installers). */
async function downloadVerified(target, { dir, fetchImpl = fetch, signal, onProgress = () => {}, log = () => {}, retries = 8, backoffMs = 2000, sleep = ms => new Promise(r => setTimeout(r, ms)) } = {}) {
  const { url, file: fileName, bytes, digest: expected, algorithm = 'sha256', encoding = 'hex' } = target;
  const spec = { modelFile: fileName, modelUrl: url };
  fs.mkdirSync(dir, { recursive: true });
  const final = path.join(dir, fileName);
  const part = `${final}.part`;
  const total = bytes;
  const partSize = () => { try { return fs.statSync(part).size; } catch { return 0; } };
  let attempt = 0;
  while (true) {
    if (signal?.aborted) throw new PausedError();
    let have = partSize();
    if (have > total) { fs.truncateSync(part, 0); have = 0; }
    if (have < total) {
      try {
        const headers = { 'User-Agent': 'CueTwin-model-downloader' };
        if (have > 0) headers.Range = `bytes=${have}-`;
        const res = await fetchImpl(spec.modelUrl, { headers, signal, redirect: 'follow' });
        if (res.status === 416 && have > 0) {
          // Our part is already complete (or the server disagrees); verify below.
        } else if (res.status === 200 || res.status === 206) {
          if (res.status === 200 && have > 0) { log(`${spec.modelFile}: server ignored Range, restarting`); have = 0; }
          const out = fs.createWriteStream(part, { flags: have > 0 ? 'a' : 'w' });
          let received = have;
          let lastEmit = 0;
          const body = Readable.fromWeb(res.body);
          body.on('data', chunk => {
            received += chunk.length;
            const now = Date.now();
            if (now - lastEmit > 250) { lastEmit = now; onProgress({ received, total }); }
          });
          await pipeline(body, out, { signal });
          onProgress({ received, total });
        } else {
          const retryable = res.status === 408 || res.status === 429 || res.status >= 500;
          const err = new Error(`Download failed: HTTP ${res.status}`);
          err.retryable = retryable;
          throw err;
        }
      } catch (error) {
        if (signal?.aborted) throw new PausedError();
        if (error.retryable === false || attempt >= retries) {
          log(`${spec.modelFile}: giving up - ${error.message}`);
          throw error;
        }
        const wait = Math.min(60000, backoffMs * 2 ** attempt);
        attempt++;
        log(`${spec.modelFile}: ${error.message}; retry ${attempt}/${retries} in ${Math.round(wait / 1000)}s`);
        await sleep(wait);
        continue;
      }
      if (partSize() < total) { attempt++; if (attempt > retries) throw new Error('Download ended early.'); continue; }
    }
    onProgress({ received: total, total, verifying: true });
    const digest = await hashFile(part, algorithm, encoding);
    if (digest !== expected) {
      fs.rmSync(part, { force: true });
      log(`${spec.modelFile}: checksum mismatch (${digest}); part discarded`);
      throw new Error(`${spec.modelFile} failed its integrity check; the partial download was discarded. Try again.`);
    }
    fs.renameSync(part, final);
    log(`${spec.modelFile}: verified ${digest}`);
    return final;
  }
}

/**
 * Per-process manager used by main.cjs: status, download, pause, progress events.
 */
function createModelStore({ app, legacyDir, dataRootDir, fetchImpl = fetch, emit = () => {}, env = process.env } = {}) {
  const userData = app.getPath('userData');
  const dir = downloadDir(dataRootDir || defaultDataRoot() || userData);
  const logFile = path.join(userData, 'model-downloads.log');
  const jobs = new Map();
  const state = new Map();
  const settingsFile = path.join(userData, 'model-setup.json');
  const log = line => {
    try { fs.mkdirSync(userData, { recursive: true }); fs.appendFileSync(logFile, `[${new Date().toISOString()}] ${line}\n`); } catch { /* logging is best-effort */ }
  };
  const searchDirs = () => [dir, legacyDir].filter(Boolean);
  const locate = spec => locateModel(spec, { dirs: searchDirs(), env });

  function readSettings() { try { return JSON.parse(fs.readFileSync(settingsFile, 'utf8')) || {}; } catch { return {}; } }

  function list() {
    return catalog().map(item => {
      const spec = specFor(item.id);
      const found = locate(spec);
      const s = state.get(item.id) || {};
      let partial = 0;
      try { partial = fs.statSync(path.join(dir, `${spec.modelFile}.part`)).size; } catch { partial = 0; }
      return {
        ...item,
        installed: !!found,
        path: found,
        status: found ? 'installed' : (s.status || (partial ? 'paused' : 'missing')),
        received: found ? item.bytes : (s.received ?? partial),
        error: s.error || null,
      };
    });
  }

  function status() {
    const models = list();
    return {
      models,
      downloadDir: dir,
      requiredMissing: models.some(m => m.required && !m.installed),
      dismissed: !!readSettings().dismissed,
    };
  }

  function update(id, patch) {
    state.set(id, { ...(state.get(id) || {}), ...patch });
    emit({ id, ...state.get(id) });
  }

  function download(id) {
    const spec = specFor(id);
    if (!spec) return { ok: false, error: 'Unknown model.' };
    const key = `assistant-${spec.tier}`;
    if (locate(spec)) return { ok: true, installed: true };
    if (jobs.has(key)) return { ok: true, running: true };
    const controller = new AbortController();
    log(`${spec.modelFile}: start from ${spec.modelUrl}`);
    update(key, { status: 'downloading', error: null });
    const job = downloadModel(spec, {
      dir, fetchImpl, signal: controller.signal, log,
      onProgress: ({ received, total, verifying }) => update(key, { status: verifying ? 'verifying' : 'downloading', received, total }),
    }).then(file => { update(key, { status: 'installed', received: spec.modelBytes, path: file }); })
      .catch(error => {
        if (error.paused) { log(`${spec.modelFile}: paused`); update(key, { status: 'paused' }); }
        else update(key, { status: 'error', error: error.message });
      })
      .finally(() => jobs.delete(key));
    jobs.set(key, { controller, job });
    return { ok: true, started: true };
  }

  function pause(id) {
    const spec = specFor(id);
    const key = spec ? `assistant-${spec.tier}` : id;
    const j = jobs.get(key);
    if (j) j.controller.abort();
    return { ok: true };
  }

  function dismiss() {
    try { fs.mkdirSync(userData, { recursive: true }); fs.writeFileSync(settingsFile, JSON.stringify({ ...readSettings(), dismissed: true }, null, 2)); } catch { /* ignore */ }
    return { ok: true };
  }

  function stopAll() { for (const j of jobs.values()) j.controller.abort(); }

  return { list, status, download, pause, dismiss, stopAll, locate, searchDirs, downloadDir: dir, logFile };
}

module.exports = { catalog, specFor, parseHfUrl, downloadDir, hfCacheRoots, candidatePaths, locateModel, downloadModel, downloadVerified, createModelStore, sha256File, hashFile, REQUIRED_TIERS };
