const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const store = require('../electron/modelStore.cjs');
const { createBuiltinRuntime } = require('../electron/builtinRuntime.cjs');
const manifest = require('../electron/builtin-model.json');

const payload = crypto.randomBytes(3 * 1024 * 1024 + 123);
const sha = crypto.createHash('sha256').update(payload).digest('hex');
const spec = (url, extra = {}) => ({ tier: 'lite', label: 'Test', modelFile: 'test.gguf', modelBytes: payload.length, modelSha256: sha, modelUrl: url, ...extra });

/** Range-capable test server with scripted faults. */
function server(script) {
  const log = [];
  const srv = http.createServer((req, res) => {
    const n = log.length;
    const range = /bytes=(\d+)-/.exec(req.headers.range || '');
    log.push({ range: range ? Number(range[1]) : null });
    const fault = script[n] || 'ok';
    if (fault === '503') { res.writeHead(503); res.end(); return; }
    if (fault === '404') { res.writeHead(404); res.end(); return; }
    const start = fault === 'ignore-range' || !range ? 0 : Number(range[1]);
    const body = payload.subarray(start);
    res.writeHead(start ? 206 : 200, { 'Content-Length': body.length, 'Accept-Ranges': 'bytes', ...(start ? { 'Content-Range': `bytes ${start}-${payload.length - 1}/${payload.length}` } : {}) });
    if (fault === 'drop') { res.write(body.subarray(0, 1024 * 1024)); setTimeout(() => res.destroy(), 150); return; }
    res.end(body);
  });
  return new Promise(resolve => srv.listen(0, '127.0.0.1', () => resolve({ srv, log, url: `http://127.0.0.1:${srv.address().port}/m.gguf` })));
}
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'cuetwin-model-store-'));

test('catalog: Lite required, Pro optional, pinned HF revisions, Apache-2.0', () => {
  const items = store.catalog();
  assert.deepEqual(items.map(i => [i.tier, i.required]), [['lite', true], ['pro', false]]);
  for (const i of items) {
    const hf = store.parseHfUrl(i.url);
    assert.ok(hf && /^[0-9a-f]{40}$/.test(hf.revision), i.url);
    assert.equal(i.license, 'Apache-2.0');
    assert.match(i.sha256, /^[0-9a-f]{64}$/);
  }
});

test('download resumes after a dropped connection and a 503, then verifies', async () => {
  const { srv, log, url } = await server(['drop', '503', 'ok']);
  const dir = tmp();
  try {
    const progress = [];
    const file = await store.downloadModel(spec(url), { dir, backoffMs: 1, onProgress: p => progress.push(p) });
    assert.equal(file, path.join(dir, 'test.gguf'));
    assert.equal(crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'), sha);
    assert.ok(!fs.existsSync(`${file}.part`));
    assert.equal(log[0].range, null);
    assert.ok(log[2].range > 0, 'third request resumes from the bytes already on disk');
    assert.ok(progress.some(p => p.verifying));
  } finally { srv.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('server ignoring Range restarts the part from zero instead of corrupting it', async () => {
  const { srv, url } = await server(['drop', 'ignore-range']);
  const dir = tmp();
  try {
    const file = await store.downloadModel(spec(url), { dir, backoffMs: 1 });
    assert.equal(fs.statSync(file).size, payload.length);
    assert.equal(crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'), sha);
  } finally { srv.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('checksum mismatch discards the part; 404 is not retried', async () => {
  const { srv, log, url } = await server(['ok', '404']);
  const dir = tmp();
  try {
    await assert.rejects(store.downloadModel(spec(url, { modelSha256: 'f'.repeat(64) }), { dir, backoffMs: 1 }), /integrity check/);
    assert.ok(!fs.existsSync(path.join(dir, 'test.gguf.part')) && !fs.existsSync(path.join(dir, 'test.gguf')));
    await assert.rejects(store.downloadModel(spec(url), { dir, backoffMs: 1 }), /HTTP 404/);
    assert.equal(log.length, 2);
  } finally { srv.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('pause keeps the partial file and resume finishes it', async () => {
  const { srv, log, url } = await server(['drop', 'ok']);
  const dir = tmp();
  try {
    const controller = new AbortController();
    await assert.rejects(store.downloadModel(spec(url), {
      dir, backoffMs: 1, signal: controller.signal,
      onProgress: p => { if (p.received >= 1024 * 1024) controller.abort(); },
      sleep: () => new Promise(r => setTimeout(r, 50)),
    }), e => e.paused === true);
    const partial = fs.statSync(path.join(dir, 'test.gguf.part')).size;
    assert.ok(partial > 0 && partial < payload.length);
    await store.downloadModel(spec(url), { dir, backoffMs: 1 });
    assert.equal(log.at(-1).range, partial);
    assert.equal(crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, 'test.gguf'))).digest('hex'), sha);
  } finally { srv.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('locator finds downloads, legacy bundle and the pinned HF cache snapshot', () => {
  const root = tmp();
  try {
    const lite = manifest.models.find(m => m.tier === 'lite');
    const small = { ...lite, modelBytes: 16 };
    const hf = store.parseHfUrl(lite.modelUrl);
    const snap = path.join(root, 'hub', `models--${hf.owner}--${hf.repo}`, 'snapshots', hf.revision);
    fs.mkdirSync(snap, { recursive: true });
    fs.writeFileSync(path.join(snap, hf.file), Buffer.alloc(16));
    const env = { HF_HOME: root };
    assert.equal(store.locateModel(small, { dirs: [path.join(root, 'none')], env }), path.join(snap, hf.file));
    const legacy = path.join(root, 'legacy');
    fs.mkdirSync(legacy);
    fs.writeFileSync(path.join(legacy, lite.modelFile), Buffer.alloc(16));
    assert.equal(store.locateModel(small, { dirs: [path.join(root, 'dl'), legacy], env }), path.join(legacy, lite.modelFile));
    fs.writeFileSync(path.join(legacy, lite.modelFile), Buffer.alloc(15));
    assert.equal(store.locateModel(small, { dirs: [legacy], env: {} }) === path.join(legacy, lite.modelFile), false, 'incomplete file is not installed');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('no model downloaded: runtime reports MODEL_NOT_DOWNLOADED without spawning', async () => {
  const root = tmp();
  try {
    fs.mkdirSync(path.join(root, 'bin'));
    fs.writeFileSync(path.join(root, 'bin', 'llama-server.exe'), 'stub');
    const runtime = createBuiltinRuntime({
      app: { getPath: () => root }, root, locateModelImpl: () => null,
      verifyRuntimeImpl: async () => {}, spawnImpl: () => { throw new Error('must not spawn'); },
    });
    const st = runtime.status();
    assert.equal(st.available, false);
    assert.equal(st.modelsMissing, true);
    await assert.rejects(runtime.ensure(), e => e.code === 'MODEL_NOT_DOWNLOADED' && /Help > AI Models/.test(e.message));
    runtime.stop();
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('only the downloaded tier is used (Lite only, big GPU)', async () => {
  const root = tmp();
  let runtime;
  try {
    fs.mkdirSync(path.join(root, 'bin'));
    fs.writeFileSync(path.join(root, 'bin', 'llama-server.exe'), 'stub');
    const seen = [];
    runtime = createBuiltinRuntime({
      app: { getPath: () => root }, root, freeRam: () => 32000, freeVram: async () => 24000,
      locateModelImpl: s => (s.tier === 'lite' ? path.join(root, s.modelFile) : null),
      verifyModelImpl: async (_r, s, _st, file) => { seen.push(file); return file; },
      verifyRuntimeImpl: async () => {}, fetchImpl: async () => ({ ok: true }),
      spawnImpl: () => { const c = new EventEmitter(); c.exitCode = null; c.kill = () => { c.exitCode = 0; c.emit('exit', 0); }; return c; },
    });
    const ep = await runtime.ensure();
    assert.equal(ep.tier, 'lite');
    assert.deepEqual(seen, [path.join(root, 'Qwen3.5-4B-Q4_K_M.gguf')]);
    assert.deepEqual(runtime.status().tiers.map(t => [t.tier, t.installed]), [['pro', false], ['lite', true]]);
  } finally { runtime?.stop(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('createModelStore: status, download to data root, progress events, dismiss', async () => {
  const { srv, url } = await server(['ok']);
  const root = tmp();
  const orig = manifest.models.map(m => ({ ...m }));
  try {
    const lite = manifest.models.find(m => m.tier === 'lite');
    Object.assign(lite, { modelBytes: payload.length, modelSha256: sha, modelUrl: url });
    const events = [];
    const s = store.createModelStore({ app: { getPath: () => path.join(root, 'ud') }, dataRootDir: path.join(root, 'data'), env: {}, emit: e => events.push(e) });
    let st = s.status();
    assert.equal(st.requiredMissing, true);
    assert.equal(st.dismissed, false);
    s.download('assistant-lite');
    for (let i = 0; i < 200 && !events.some(e => e.status === 'installed' || e.status === 'error'); i++) await new Promise(r => setTimeout(r, 25));
    assert.ok(events.some(e => e.status === 'installed'), JSON.stringify(events.at(-1)));
    st = s.status();
    assert.equal(st.requiredMissing, false);
    assert.equal(st.models.find(m => m.id === 'assistant-lite').path, path.join(root, 'data', 'models', 'cuetwin-ai', manifest.bundleId, lite.modelFile));
    s.dismiss();
    assert.equal(s.status().dismissed, true);
    assert.match(fs.readFileSync(s.logFile, 'utf8'), /verified/);
  } finally {
    manifest.models.forEach((m, i) => Object.assign(m, orig[i]));
    srv.close(); fs.rmSync(root, { recursive: true, force: true });
  }
});
