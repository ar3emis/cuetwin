/**
 * Transcription runs in a warm faster-whisper worker (voice runtime venv, GPU)
 * instead of spawning the CPU-only openai-whisper CLI for every call.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { createAsrWorker, pickPlan, listLocalModels, workerScriptPath, WORKER_PY } = require('../electron/asrWorker.cjs');

const MODELS = { 'large-v3': '/m/large-v3', small: '/m/small', medium: '/m/medium' };
const noEnv = {};

test('plan follows free VRAM: large-v3 int8_float16 when there is room, small when tight, CPU without a GPU', () => {
  assert.deepEqual(pickPlan({ models: MODELS, freeMiB: 5500, env: noEnv }), { model: '/m/large-v3', name: 'large-v3', device: 'cuda', compute: 'int8_float16', english: false });
  assert.equal(pickPlan({ models: MODELS, freeMiB: 2000, env: noEnv }).name, 'small');
  assert.equal(pickPlan({ models: MODELS, freeMiB: 2000, env: noEnv }).compute, 'float16');
  assert.equal(pickPlan({ models: MODELS, freeMiB: 900, env: noEnv }).compute, 'int8_float16');
  assert.deepEqual(pickPlan({ models: MODELS, freeMiB: null, env: noEnv }), { model: '/m/small', name: 'small', device: 'cpu', compute: 'int8', english: false });
  assert.equal(pickPlan({ models: MODELS, freeMiB: 300, env: noEnv }).device, 'cpu');
});

test('a saturated GPU (voice take rendering) sends transcription to the CPU', () => {
  const plan = pickPlan({ models: MODELS, freeMiB: 6000, busyPct: 100, env: noEnv });
  assert.equal(plan.device, 'cpu');
  assert.equal(plan.name, 'small');
  assert.equal(pickPlan({ models: MODELS, freeMiB: 6000, busyPct: 60, env: noEnv }).device, 'cuda');
  assert.equal(pickPlan({ models: MODELS, freeMiB: 6000, busyPct: 100, env: { CUETWIN_ASR_DEVICE: 'cuda' } }).device, 'cuda');
});

test('tiny/base CLI model names are a fast hint (speech trim) and keep English', () => {
  const plan = pickPlan({ requested: 'tiny.en', models: MODELS, freeMiB: 8000, env: noEnv });
  assert.equal(plan.name, 'small');
  assert.equal(plan.english, true);
  assert.equal(pickPlan({ requested: 'medium', models: MODELS, freeMiB: 8000, env: noEnv }).name, 'medium');
  assert.equal(pickPlan({ models: MODELS, freeMiB: 8000, env: { CUETWIN_ASR_DEVICE: 'cpu' } }).device, 'cpu');
});

test('local models are found as plain folders and HF snapshots', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'asr-models-'));
  fs.mkdirSync(path.join(root, 'large-v3'));
  fs.writeFileSync(path.join(root, 'large-v3', 'model.bin'), 'x');
  const snap = path.join(root, 'models--Systran--faster-whisper-small', 'snapshots', 'abc');
  fs.mkdirSync(snap, { recursive: true });
  fs.writeFileSync(path.join(snap, 'model.bin'), 'x');
  fs.mkdirSync(path.join(root, 'models--Systran--faster-whisper-medium', 'snapshots', 'empty'), { recursive: true });
  const found = listLocalModels(root);
  assert.equal(found['large-v3'], path.join(root, 'large-v3'));
  assert.equal(found.small, snap);
  assert.equal(found.medium, undefined, 'a snapshot without model.bin is not a model');
});

test('the embedded worker source is written once, outside the asar', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asr-script-'));
  const file = workerScriptPath(dir);
  assert.equal(fs.readFileSync(file, 'utf8'), WORKER_PY);
  assert.equal(workerScriptPath(dir), file);
  assert.match(WORKER_PY, /vad_filter=/);
  assert.match(WORKER_PY, /local_files_only=True/);
  assert.match(WORKER_PY, /int8_float16/);
  assert.match(WORKER_PY, /cmd == "warm"/);
  assert.match(WORKER_PY, /import faster_whisper/, 'the import is paid at spawn, not on the first request');
  assert.ok(WORKER_PY.includes('"\\n"'), 'backslashes survive String.raw embedding');
});

/** A stand-in python: answers each JSON request line like asr_worker.py. */
function fakeSpawner(behaviour = {}) {
  const spawned = [];
  const spawn = (cmd, args) => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => { child.killed = true; setImmediate(() => child.emit('exit', null)); };
    const requests = [];
    /** [model, device, compute] the fake holds, like the worker's resident() list. */
    const loaded = [];
    spawned.push({ cmd, args, child, requests, loaded });
    let buf = '';
    child.stdin.on('data', (d) => {
      buf += d.toString();
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        const req = JSON.parse(line);
        requests.push(req);
        if (req.cmd === 'quit') { setImmediate(() => child.emit('exit', 0)); continue; }
        if (behaviour.crash) { child.stderr.write('Traceback: boom\n'); setImmediate(() => child.emit('exit', 1)); continue; }
        const send = (o) => child.stdout.write(`${JSON.stringify({ id: req.id, ...o })}\n`);
        const key = [req.model, req.device, req.compute];
        const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
        if (req.cmd === 'unload') {
          loaded.splice(0, loaded.length, ...loaded.filter((k) => same(k, req.keep)));
          send({ type: 'result', ok: true, resident: loaded });
          continue;
        }
        if (!loaded.some((k) => same(k, key))) loaded.push(key);
        if (req.cmd === 'warm') {
          send({ type: 'result', ok: true, device: req.device, compute: req.compute, loadSeconds: 1, warmSeconds: 1, fallbacks: [], resident: loaded });
          continue;
        }
        send({ type: 'status', stage: 'loading', device: req.device, compute: req.compute });
        send({ type: 'progress', done: 5, total: 10, elapsed: 1 });
        send({ type: 'result', ok: true, device: req.device, compute: req.compute, duration: 10, seconds: 0.5, loadSeconds: 2, fallbacks: [],
          text: 'hello world again',
          segments: [{ start: 0.5, end: 2, text: 'hello world', words: [{ start: 0.5, end: 1, word: 'hello', p: 0.9 }, { start: 1.1, end: 2, word: 'world', p: 0.8 }] },
            { start: 3, end: 4, text: 'again', words: [{ start: 3, end: 4, word: 'again', p: 0.7 }] }] });
      }
    });
    return child;
  };
  return { spawn, spawned };
}

function worker(extra = {}) {
  const fake = fakeSpawner(extra.behaviour);
  const scriptRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'asr-w-'));
  const probes = [];
  const w = createAsrWorker({
    spawn: fake.spawn,
    getVoiceRoot: () => '/voice',
    resolveRuntime: () => ({ python: '/voice/venv/python', modelsRoot: '/voice/models/whisper', models: MODELS, voiceRoot: '/voice' }),
    gpuStatus: async (opts) => {
      probes.push(opts);
      return extra.gpu ? extra.gpu() : { freeMiB: extra.freeMiB ?? 5000, busyPct: extra.busyPct ?? 10 };
    },
    scriptDir: () => scriptRoot,
    idleMs: extra.idleMs ?? 60000,
    dictationIdleMs: extra.dictationIdleMs ?? 120000,
    voiceBusy: () => (typeof extra.voiceBusy === 'function' ? extra.voiceBusy() : !!extra.voiceBusy),
  });
  return { w, fake, probes };
}

test('one warm process serves every request, with GPU plan, VAD and progress', async () => {
  const { w, fake } = worker();
  const progress = [];
  const a = await w.transcribe('/tmp/a.wav', { wordTimestamps: true }, (m) => progress.push(m));
  const b = await w.transcribe('/tmp/b.wav', {}, () => {});
  assert.equal(fake.spawned.length, 1, 'the model process is reused, not respawned per call');
  assert.equal(fake.spawned[0].cmd, '/voice/venv/python');
  const [r1, r2] = fake.spawned[0].requests;
  assert.equal(r1.model, '/m/large-v3');
  assert.equal(r1.device, 'cuda');
  assert.equal(r1.compute, 'int8_float16');
  assert.equal(r1.language, 'en');
  assert.equal(r1.words, true);
  assert.equal(r1.beam, 1);
  assert.equal(r2.words, false);
  assert.equal(r2.vad, true);
  assert.ok(a.ok && b.ok);
  assert.equal(a.text, 'hello world again');
  assert.deepEqual(a.words.map((x) => x.text), ['hello', 'world', 'again']);
  assert.equal(b.words, undefined);
  assert.equal(a.engine.device, 'cuda');
  assert.ok(progress.some((m) => /Loading Whisper large-v3 \(GPU\)/.test(m)), progress.join('|'));
  assert.ok(progress.some((m) => /Transcribing 50% - about 1s left/.test(m)), progress.join('|'));
  w.stop();
});

test('busy card at request time: the worker is asked for CPU int8', async () => {
  const { w, fake } = worker({ busyPct: 97 });
  const res = await w.transcribe('/tmp/a.wav', {}, () => {});
  assert.ok(res.ok);
  assert.equal(fake.spawned[0].requests[0].device, 'cpu');
  assert.equal(fake.spawned[0].requests[0].compute, 'int8');
  w.stop();
});

test('a voice take in progress sends transcription to the CPU even if the sample looks calm', async () => {
  assert.equal(pickPlan({ models: MODELS, freeMiB: 6000, busyPct: 40, voiceBusy: true, env: noEnv }).device, 'cpu');
  const { w, fake } = worker({ voiceBusy: true, busyPct: 30 });
  await w.transcribe('/tmp/a.wav', {}, () => {});
  assert.equal(fake.spawned[0].requests[0].device, 'cpu');
  w.stop();
});

test('the model the worker already holds is not counted against free VRAM', async () => {
  let free = 3300;
  const fake = fakeSpawner();
  const w = createAsrWorker({
    spawn: fake.spawn, getVoiceRoot: () => '/voice', idleMs: 60000,
    resolveRuntime: () => ({ python: 'py', modelsRoot: '/m', models: MODELS, voiceRoot: '/voice' }),
    gpuStatus: async () => ({ freeMiB: free, busyPct: 20 }),
    scriptDir: () => fs.mkdtempSync(path.join(os.tmpdir(), 'asr-r-')),
  });
  await w.transcribe('/tmp/a.wav', {}, () => {});
  free = 1900; // large-v3 int8_float16 now resident
  await w.transcribe('/tmp/b.wav', {}, () => {});
  const [r1, r2] = fake.spawned[0].requests;
  assert.equal(r1.model, '/m/large-v3');
  assert.equal(r2.model, '/m/large-v3', 'no flip to small just because our own model is loaded');
  w.stop();
});

test('idle unloads the models so VRAM goes back, but the process stays warm', async () => {
  const { w, fake } = worker({ idleMs: 20, dictationIdleMs: 40 });
  await w.transcribe('/tmp/a.wav', {}, () => {});
  assert.equal(w.running, true);
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(w.running, true, 'the import is the slow part of a cold start - keep the process');
  const unload = fake.spawned[0].requests.find((r) => r.cmd === 'unload');
  assert.ok(unload, 'the idle model was unloaded');
  assert.equal(unload.keep, null);
  assert.deepEqual(fake.spawned[0].loaded, []);
  assert.ok(!fake.spawned[0].requests.some((r) => r.cmd === 'quit'));
  w.stop();
});

test('idle drops the captions model first and keeps the dictation model warm longer', async () => {
  const { w, fake } = worker({ idleMs: 20, dictationIdleMs: 120 });
  await w.transcribe('/tmp/captions.wav', {}, () => {});
  await w.transcribe('/tmp/take.webm', { purpose: 'dictation' }, () => {});
  assert.equal(fake.spawned[0].loaded.length, 2, 'both models resident');
  await new Promise((r) => setTimeout(r, 60));
  const first = fake.spawned[0].requests.find((r) => r.cmd === 'unload');
  assert.deepEqual(first.keep, ['/m/medium', 'cuda', 'int8_float16']);
  assert.deepEqual(fake.spawned[0].loaded, [['/m/medium', 'cuda', 'int8_float16']]);
  await new Promise((r) => setTimeout(r, 120));
  assert.deepEqual(fake.spawned[0].loaded, [], 'dictation model goes after its own, longer idle');
  assert.equal(w.running, true);
  w.stop();
});

test('dictation plan: medium on the card, small on the CPU during a voice take', () => {
  assert.deepEqual(pickPlan({ purpose: 'dictation', models: MODELS, freeMiB: 6000, env: noEnv }),
    { model: '/m/medium', name: 'medium', device: 'cuda', compute: 'int8_float16', english: false, purpose: 'dictation' });
  assert.equal(pickPlan({ purpose: 'dictation', models: MODELS, freeMiB: 6000, busyPct: 99, env: noEnv }).device, 'cuda',
    'a utilisation spike does not send a short phrase to the CPU');
  const take = pickPlan({ purpose: 'dictation', models: MODELS, freeMiB: 6000, voiceBusy: true, env: noEnv });
  assert.equal(take.device, 'cpu');
  assert.equal(take.name, 'small');
  assert.equal(pickPlan({ purpose: 'dictation', models: { small: '/m/small' }, freeMiB: 6000, env: noEnv }).compute, 'float16');
  assert.equal(pickPlan({ purpose: 'dictation', models: MODELS, freeMiB: 6000, env: { CUETWIN_DICTATION_MODEL: 'large-v3' } }).name, 'large-v3');
  assert.equal(pickPlan({ purpose: 'dictation', requested: 'large-v3', models: MODELS, freeMiB: 6000, env: noEnv }).purpose, undefined,
    'an explicit model is honoured as before');
});

test('a timed-out GPU probe is "unknown", not "no GPU": CUDA is still tried', () => {
  assert.equal(pickPlan({ purpose: 'dictation', models: MODELS, freeMiB: null, gpuUnknown: true, env: noEnv }).device, 'cuda');
  assert.equal(pickPlan({ purpose: 'dictation', models: MODELS, freeMiB: null, env: noEnv }).device, 'cpu', 'no nvidia-smi at all');
  const media = pickPlan({ models: MODELS, freeMiB: null, gpuUnknown: true, env: noEnv });
  assert.deepEqual([media.name, media.device, media.compute], ['small', 'cuda', 'int8_float16']);
  assert.equal(pickPlan({ models: MODELS, freeMiB: null, gpuUnknown: true, voiceBusy: true, env: noEnv }).device, 'cpu');
});

test('probe timing out mid-session keeps dictation on the GPU', async () => {
  let calls = 0;
  const { w, fake } = worker({ gpu: () => (calls++ === 0 ? { freeMiB: 6000, busyPct: 10 } : { freeMiB: null, busyPct: null, unknown: true }) });
  await w.transcribe('/tmp/captions.wav', {}, () => {});
  await w.transcribe('/tmp/take.webm', { purpose: 'dictation' }, () => {});
  assert.equal(fake.spawned[0].requests[1].device, 'cuda');
  assert.equal(fake.spawned[0].requests[1].model, '/m/small', 'unknown free VRAM: the lightest model');
  w.stop();
});

test('dictation leaves VRAM for the voice engine: medium, then small, then the CPU as the card fills', () => {
  const plan = (freeMiB) => pickPlan({ purpose: 'dictation', models: MODELS, freeMiB, env: noEnv });
  assert.equal(plan(4000).name, 'medium');
  assert.equal(plan(4000).device, 'cuda');
  assert.deepEqual([plan(3200).name, plan(3200).device, plan(3200).compute], ['small', 'cuda', 'int8_float16']);
  assert.deepEqual([plan(2500).name, plan(2500).device], ['small', 'cpu'], 'a medium load here squeezed Qwen off the card');
  assert.equal(pickPlan({ purpose: 'dictation', models: MODELS, freeMiB: 1500, env: { CUETWIN_ASR_DEVICE: 'cuda' } }).device, 'cuda');
});

test('a voice take takes the card back: GPU models unloaded, process kept, next dictation on the CPU', async () => {
  let busy = false;
  const { w, fake } = worker({ voiceBusy: () => busy });
  assert.deepEqual(await w.releaseGpu(), { released: false }, 'nothing running, nothing to do');
  await w.warm({ purpose: 'dictation' });
  assert.equal(fake.spawned[0].loaded.length, 1);
  busy = true;
  assert.deepEqual(await w.releaseGpu(), { released: true });
  const unload = fake.spawned[0].requests.at(-1);
  assert.equal(unload.cmd, 'unload');
  assert.equal(unload.keep, null);
  assert.deepEqual(fake.spawned[0].loaded, []);
  assert.equal(w.running, true);
  await w.transcribe('/tmp/take.webm', { purpose: 'dictation' }, () => {});
  assert.equal(fake.spawned[0].requests.at(-1).device, 'cpu', 'the warm GPU model is gone, so no reuse during the take');
  assert.deepEqual(await w.releaseGpu(), { released: false }, 'a CPU model is not in the way');
  w.stop();
});

test('the mic warms the dictation model; the take then reuses it without probing the card', async () => {
  const { w, fake, probes } = worker();
  const warmed = await w.warm({ purpose: 'dictation' });
  assert.ok(warmed.ok);
  assert.equal(warmed.model, 'medium');
  assert.equal(probes.length, 1);
  assert.deepEqual(probes[0], { samples: 1 }, 'dictation reads free VRAM once, not twice');
  const res = await w.transcribe('/tmp/take.webm', { purpose: 'dictation' }, () => {});
  assert.ok(res.ok);
  assert.equal(probes.length, 1, 'warm model reused - no nvidia-smi on the critical path');
  const [warmReq, takeReq] = fake.spawned[0].requests;
  assert.equal(warmReq.cmd, 'warm');
  assert.equal(takeReq.cmd, 'transcribe');
  assert.deepEqual([takeReq.model, takeReq.device, takeReq.compute], [warmReq.model, warmReq.device, warmReq.compute]);
  assert.equal(takeReq.language, 'en');
  w.stop();
});

test('a CPU dictation model from a voice take is replaced once the take is over', async () => {
  let busy = true;
  const { w, fake } = worker({ voiceBusy: () => busy });
  await w.transcribe('/tmp/a.webm', { purpose: 'dictation' }, () => {});
  busy = false;
  await w.transcribe('/tmp/b.webm', { purpose: 'dictation' }, () => {});
  assert.equal(fake.spawned[0].requests[0].device, 'cpu');
  assert.equal(fake.spawned[0].requests[1].device, 'cuda');
  w.stop();
});

test('processOnly warm starts the worker without asking for a model', async () => {
  const { w, fake, probes } = worker();
  const res = await w.warm({ processOnly: true });
  assert.ok(res.ok);
  assert.equal(w.running, true);
  assert.equal(fake.spawned.length, 1);
  assert.equal(fake.spawned[0].requests.length, 0);
  assert.equal(probes.length, 0);
  w.stop();
});

test('a crashed worker is an error result (caller falls back), never a hang', async () => {
  const { w } = worker({ behaviour: { crash: true } });
  const res = await w.transcribe('/tmp/a.wav', {}, () => {});
  assert.equal(res.ok, false);
  assert.match(res.error, /exited \(1\)/);
});

test('no voice runtime means unavailable, so transcribeMedia can use the CLI', async () => {
  const w = createAsrWorker({ getVoiceRoot: () => null, resolveRuntime: () => null });
  const res = await w.transcribe('/tmp/a.wav', {}, () => {});
  assert.equal(res.ok, false);
  assert.equal(res.unavailable, true);
});

test('transcribeMedia prefers the worker and returns source-time segments and words', async (t) => {
  const media = require('../electron/media.cjs');
  if (!(await media.ffmpegPath())) return t.skip('ffmpeg not available');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asr-media-'));
  const src = path.join(dir, 'tone.wav');
  const { spawnSync } = require('node:child_process');
  spawnSync(await media.ffmpegPath(), ['-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=3', src], { windowsHide: true });
  const calls = [];
  media.setAsrWorkerForTest({
    transcribe: async (wav, opts) => {
      calls.push({ wav, opts, exists: fs.existsSync(wav) });
      return { ok: true, text: 'hi there', segments: [{ start: 0.2, end: 1.2, text: ' hi there ' }],
        words: [{ start: 0.2, end: 0.6, text: 'hi' }, { start: 0.7, end: 1.2, text: 'there' }], engine: { device: 'cuda' } };
    },
  });
  try {
    const res = await media.transcribeMedia(src, { startSeconds: 1, durationSeconds: 1.5, wordTimestamps: true, model: 'tiny.en' });
    assert.equal(res.ok, true);
    assert.equal(calls.length, 1);
    assert.ok(calls[0].exists, 'the worker gets the extracted 16 kHz wav');
    assert.equal(calls[0].opts.model, 'tiny.en');
    assert.equal(calls[0].opts.vad, false, 'speech-trim word timings run without VAD');
    assert.deepEqual(res.segments, [{ start: 1.2, end: 2.2, text: 'hi there' }]);
    assert.deepEqual(res.words.map((w) => [w.start, w.text]), [[1.2, 'hi'], [1.7, 'there']]);
    assert.equal(res.engine.device, 'cuda');
  } finally {
    media.setAsrWorkerForTest(undefined);
  }
});
