const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const crypto = require('node:crypto');
const { runtimeArgs, verifyBundle, verifyRuntime, createBuiltinRuntime, modelSpecs, memoryRequiredMiB, selectModelSpec } = require('../electron/builtinRuntime.cjs');

test('runtime is private, bounded and has no external model launcher', () => {
  const args = runtimeArgs('model.gguf', 23456);
  const value = flag => args[args.indexOf(flag) + 1];
  assert.equal(value('--host'), '127.0.0.1');
  assert.equal(value('--parallel'), '1');
  assert.equal(value('--ctx-size'), '16384');
  assert.equal(value('--fit-target'), '1536');
  assert.ok(Number(value('--threads')) >= 1 && Number(value('--threads')) <= 8);
  assert.ok(args.includes('--no-webui'));
  assert.ok(!args.includes('--agent') && !args.includes('--tools'));
  const cpuArgs = runtimeArgs('m', 12, true);
  assert.equal(cpuArgs[cpuArgs.indexOf('--n-gpu-layers') + 1], '0');
  assert.equal(cpuArgs[cpuArgs.indexOf('--device') + 1], 'none');
  assert.ok(cpuArgs.includes('--no-warmup'));
});

test('16 GB memory policy chooses Lite without NVIDIA and preserves CPU headroom', () => {
  const specs = modelSpecs();
  assert.equal(selectModelSpec(specs, null, 8 * 1024).tier, 'lite');
  assert.equal(selectModelSpec(specs, 16 * 1024, 6 * 1024).tier, 'lite', 'RAM also limits the tier');
  assert.equal(selectModelSpec(specs, 16 * 1024, 12 * 1024).tier, 'pro');
  assert.equal(selectModelSpec(specs, 16 * 1024, 2048), null);
  assert.ok(memoryRequiredMiB(specs.find(s => s.tier === 'lite'), true) < 6 * 1024);
});

test('concurrent starts and upgrades own one engine and keep every request leased', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cuetwin-concurrent-test-'));
  fs.mkdirSync(path.join(root, 'bin'));
  fs.writeFileSync(path.join(root, 'bin', 'llama-server.exe'), 'test stub');
  const oldNow = Date.now;
  let runtime;
  let launches = 0;
  let reads = 0;
  let upgradeReady;
  try {
    runtime = createBuiltinRuntime({
      app: { getPath: () => root }, root, freeRam: () => 16000,
      freeVram: async () => {
        reads++;
        return reads === 1 ? 4500 : new Promise(resolve => { upgradeReady = resolve; });
      },
      verifyModelImpl: async (_, spec) => path.join(root, spec.modelFile),
      locateModelImpl: spec => path.join(root, spec.modelFile),
      verifyRuntimeImpl: async () => {},
      fetchImpl: async () => ({ ok: true }),
      spawnImpl: () => {
        launches++;
        const child = new EventEmitter();
        child.exitCode = null;
        child.kill = () => { child.exitCode = 0; child.emit('exit', 0); };
        return child;
      },
    });
    const first = await Promise.all([runtime.ensure(), runtime.ensure()]);
    assert.equal(first[0], first[1]);
    assert.equal(first[0].tier, 'lite');
    assert.equal(launches, 1);
    assert.equal(runtime.status().busy, 2);
    assert.deepEqual(await runtime.suspendIdle(), { unloaded: false, busy: true });
    assert.equal(runtime.status().running, true, 'speech must not kill an active request');
    runtime.release(); runtime.release();
    Date.now = () => oldNow() + 61000;
    const a = runtime.ensure();
    const b = runtime.ensure();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(reads, 2, 'concurrent callers share one VRAM check');
    upgradeReady(16000);
    const upgraded = await Promise.all([a, b]);
    assert.equal(upgraded[0], upgraded[1]);
    assert.equal(upgraded[0].tier, 'pro');
    assert.equal(launches, 2, 'only one replacement process');
    assert.equal(runtime.status().busy, 2);
    runtime.release(); runtime.release();
    assert.equal(runtime.status().busy, 0);
    assert.deepEqual(await runtime.suspendIdle(), { unloaded: true, busy: false });
    assert.equal(runtime.status().running, false);
    assert.deepEqual(await runtime.suspendIdle(), { unloaded: false, busy: false });
  } finally {
    Date.now = oldNow;
    runtime?.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('runtime integrity rejects tampered, missing, and unexpected engine binaries', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cuetwin-runtime-integrity-'));
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  const bytes = Buffer.from('verified-runtime');
  const files = ['llama-server.exe', 'ggml.dll'].map(file => ({ file, bytes: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex') }));
  try {
    for (const entry of files) fs.writeFileSync(path.join(bin, entry.file), bytes);
    await verifyRuntime(root, { files });
    fs.writeFileSync(path.join(bin, 'ggml.dll'), 'tampered-runtime');
    await assert.rejects(verifyRuntime(root, { files }), /integrity check/);
    fs.writeFileSync(path.join(bin, 'ggml.dll'), bytes);
    fs.writeFileSync(path.join(bin, 'unlisted.dll'), bytes);
    await assert.rejects(verifyRuntime(root, { files }), /Unexpected/);
    fs.unlinkSync(path.join(bin, 'unlisted.dll'));
    fs.unlinkSync(path.join(bin, 'ggml.dll'));
    await assert.rejects(verifyRuntime(root, { files }), /incomplete/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
test('missing bundle reports an installation problem without starting any process', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cuetwin-bundle-test-'));
  try {
    await assert.rejects(verifyBundle(root), /bundled CueTwin AI files are missing/);
    const runtime = createBuiltinRuntime({ app: { getPath: () => root }, root, spawnImpl: () => { throw new Error('must not spawn'); } });
    assert.equal(runtime.status().available, false);
    await assert.rejects(runtime.ensure(), /bundled CueTwin AI files are missing/);
    runtime.stop();
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
