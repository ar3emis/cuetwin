/**
 * Local transcription on the GPU, in a warm worker process.
 *
 * transcribeMedia used to shell out to whatever "whisper" was on PATH. On the
 * owner's PC that is the openai-whisper Python CLI with a CPU-only torch, so
 * every call started a fresh FP32 CPU process and reloaded the model: a 130 s
 * voiceover took 228 s (RTF 1.76) while Unreal was busy. The voice runtime
 * already ships faster-whisper + CUDA (ctranslate2) and local Whisper models,
 * so transcription now runs there: one persistent process, model loaded once,
 * VAD on, greedy decode, int8_float16 large-v3 on the GPU (RTF ~0.05 warm).
 *
 * It is a separate process from the voice server on purpose: server.py notes
 * that CUDA-side CTranslate2 hangs beside the synthesizer. Idle models are
 * unloaded so their VRAM goes back to the voice engine and the assistant, but
 * the process itself lives as long as the app: on a loaded machine just
 * importing faster-whisper took 50-73 s (a chat dictation waited 97 s for it
 * after the old 8-minute idle exit). Python cannot read inside app.asar, so
 * the worker source is embedded here and written next to the user's data on
 * first use.
 *
 * Chat dictation is latency-bound, not accuracy-bound like captions: it asks
 * for purpose 'dictation', which picks medium (same words as large-v3 on real
 * chat takes; a 5 s take in 0.7 s warm where large-v3 took 4.6 s), reuses the
 * warm model without probing the card, and is pre-warmed (load + the first
 * CUDA decode, which alone took 8 s) while the user is still talking.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const childProcess = require('child_process');

const WORKER_PY = String.raw`# CueTwin local transcription worker (faster-whisper / CTranslate2).
# One JSON request per stdin line, JSON lines back on stdout. The model stays
# loaded between requests so only the first call pays the load.
import json, os, sys, time, glob, traceback

def emit(obj):
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
    sys.stdout.flush()

def add_cuda_dll_dirs():
    # ctranslate2 needs cuBLAS/cuDNN on Windows. The voice venv ships them
    # inside torch/lib (and sometimes nvidia/*/bin); expose them without
    # paying for an "import torch".
    if os.name != "nt" or not hasattr(os, "add_dll_directory"):
        return
    base = os.path.join(sys.prefix, "Lib", "site-packages")
    dirs = [os.path.join(base, "torch", "lib")] + glob.glob(os.path.join(base, "nvidia", "*", "bin"))
    for d in dirs:
        if os.path.isdir(d):
            try:
                os.add_dll_directory(d)
                os.environ["PATH"] = d + os.pathsep + os.environ.get("PATH", "")
            except OSError:
                pass

add_cuda_dll_dirs()

# Two resident at most - the captions model and the dictation model - so a
# dictation after a caption pass does not reload either. VRAM is shared.
MAX_MODELS = 2
_models = {}  # (path, device, compute) -> model, least recently used first

def load_model(path, device, compute, threads):
    from faster_whisper import WhisperModel
    key = (path, device, compute)
    model = _models.pop(key, None)
    if model is None:
        while len(_models) >= MAX_MODELS:
            _models.pop(next(iter(_models)))
        model = WhisperModel(path, device=device, compute_type=compute,
                             cpu_threads=threads, local_files_only=True)
    _models[key] = model
    return model

def resident():
    return [list(k) for k in _models]

def warm_up(model, language):
    # The first decode on a fresh model pays the CUDA kernel/cuBLAS setup
    # (8 s measured on a shared card). Pay it here, not on the user's take.
    if getattr(model, "_cuetwin_warm", False):
        return 0.0
    import numpy as np
    t0 = time.time()
    segments, _ = model.transcribe(np.zeros(16000, dtype=np.float32), language=language or "en",
                                   beam_size=1, vad_filter=False, condition_on_previous_text=False)
    list(segments)
    model._cuetwin_warm = True
    return time.time() - t0

def attempts_for(req):
    device = req.get("device") or "auto"
    compute = req.get("compute")
    out = []
    if device in ("auto", "cuda"):
        out.append(("cuda", compute or "float16"))
        if (compute or "float16") != "int8_float16":
            out.append(("cuda", "int8_float16"))
    if device in ("auto", "cpu") or req.get("cpuFallback", True):
        out.append(("cpu", "int8"))
    seen, uniq = set(), []
    for a in out:
        if a not in seen:
            seen.add(a); uniq.append(a)
    return uniq

def run_once(req, model):
    rid = req.get("id")
    t0 = time.time()
    segments, info = model.transcribe(
        req["audio"],
        language=req.get("language") or None,
        beam_size=int(req.get("beam") or 1),
        vad_filter=bool(req.get("vad", True)),
        vad_parameters={"min_silence_duration_ms": 500},
        word_timestamps=bool(req.get("words")),
        condition_on_previous_text=False,
    )
    total = float(getattr(info, "duration", 0) or 0)
    out = []
    last = 0.0
    for s in segments:
        item = {"start": round(s.start, 3), "end": round(s.end, 3), "text": s.text.strip()}
        if req.get("words") and s.words:
            item["words"] = [{"start": round(w.start, 3), "end": round(w.end, 3), "word": w.word.strip(),
                              "p": round(float(w.probability), 3)} for w in s.words]
        out.append(item)
        now = time.time()
        if now - last > 0.5:
            last = now
            emit({"id": rid, "type": "progress", "done": s.end, "total": total, "elapsed": round(now - t0, 2)})
    model._cuetwin_warm = True
    return out, info, time.time() - t0

def handle(req, warm_only=False):
    rid = req.get("id")
    errors = []
    for device, compute in attempts_for(req):
        try:
            t_load = time.time()
            emit({"id": rid, "type": "status", "stage": "loading", "device": device, "compute": compute})
            model = load_model(req["model"], device, compute, int(req.get("threads") or 4))
            load_s = time.time() - t_load
            if warm_only:
                warm_s = warm_up(model, req.get("language"))
                emit({"id": rid, "type": "result", "ok": True, "device": device, "compute": compute,
                      "loadSeconds": round(load_s, 2), "warmSeconds": round(warm_s, 2),
                      "fallbacks": errors, "resident": resident()})
                return
            emit({"id": rid, "type": "status", "stage": "transcribing", "device": device, "compute": compute})
            segs, info, took = run_once(req, model)
            emit({"id": rid, "type": "result", "ok": True, "segments": segs,
                  "text": " ".join(s["text"] for s in segs).strip(),
                  "language": getattr(info, "language", None),
                  "duration": float(getattr(info, "duration", 0) or 0),
                  "device": device, "compute": compute, "loadSeconds": round(load_s, 2),
                  "seconds": round(took, 2), "fallbacks": errors, "resident": resident()})
            return
        except Exception as e:  # CUDA OOM / missing DLL / unsupported type -> next attempt
            _models.clear()
            errors.append(f"{device}/{compute}: {type(e).__name__}: {str(e)[:300]}")
    emit({"id": rid, "type": "result", "ok": False, "error": "; ".join(errors) or "no device available",
          "resident": resident()})

def main():
    emit({"type": "ready", "pid": os.getpid()})
    # Importing is most of a cold start (50-73 s on a loaded machine). Pay it
    # as soon as the app starts the worker, not inside the first request.
    try:
        import faster_whisper  # noqa: F401
    except Exception:
        pass  # surfaces as a load error on the first request
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except Exception:
            continue
        cmd = req.get("cmd", "transcribe")
        if cmd == "quit":
            break
        if cmd == "ping":
            emit({"id": req.get("id"), "type": "pong"}); continue
        if cmd == "unload":
            keep = req.get("keep")
            for k in list(_models):
                if list(k) != keep:
                    _models.pop(k)
            emit({"id": req.get("id"), "type": "result", "ok": True, "resident": resident()}); continue
        try:
            handle(req, warm_only=(cmd == "warm"))
        except Exception as e:
            emit({"id": req.get("id"), "type": "result", "ok": False,
                  "error": f"{type(e).__name__}: {e}", "trace": traceback.format_exc()[-800:]})

if __name__ == "__main__":
    main()
`;

/** Idle this long, the captions model (large-v3, ~1.4 GB) is unloaded. */
const IDLE_MS = 8 * 60 * 1000;
/** The dictation model (~0.8 GB) stays warm longer so the chat mic stays instant. */
const DICTATION_IDLE_MS = 30 * 60 * 1000;
/** Dictation models, best first. medium matched large-v3's words on real chat takes at small's GPU speed. */
const DICTATION_GPU_MODELS = ['medium', 'medium.en', 'small', 'small.en', 'distil-large-v3', 'large-v3'];
const DICTATION_CPU_MODELS = ['small', 'small.en', 'base', 'base.en', 'tiny', 'medium'];
/**
 * VRAM a dictation load must leave free for the voice engine. A faster-whisper
 * medium load on a tight card squeezed the resident Qwen voice model onto the
 * CPU on 2026-09-28. releaseGpu() (before every take) returns all but the
 * ~220 MiB CUDA context of a warm process.
 */
const VOICE_VRAM_RESERVE_MIB = 2048;
/** What loading a dictation model costs on the card, CUDA context included (medium measured 1.18 GB, rounded up). */
function dictationNeedMiB(name) {
  if (/large/.test(name)) return 2000;
  if (/medium/.test(name)) return 1500;
  return 1000;
}
/** GPU busier than this (both samples) means the CPU will finish first. */
const GPU_BUSY_PCT = 85;
/** No output at all for this long means the worker is wedged. */
// Cold model initialization and the first segment can take several minutes on
// CPU or while GPU memory is being reclaimed. The UI heartbeat keeps users
// informed during that quiet period, so allow the worker more room to finish.
const STALL_MS = 20 * 60 * 1000;
/** CPU decode threads: half the logical cores, 4..8 (Unreal usually wants the rest). */
const CPU_THREADS = Math.max(4, Math.min(8, Math.floor((require('os').cpus()?.length || 8) / 2)));

function workerScriptPath(dir) {
  const hash = crypto.createHash('sha1').update(WORKER_PY).digest('hex').slice(0, 10);
  const file = path.join(dir, `asr_worker_${hash}.py`);
  if (!fs.existsSync(file)) {
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, WORKER_PY, 'utf8');
    fs.renameSync(tmp, file);
  }
  return file;
}

function snapshotDir(root, repo) {
  const snaps = path.join(root, `models--Systran--${repo}`, 'snapshots');
  try {
    for (const name of fs.readdirSync(snaps)) {
      const dir = path.join(snaps, name);
      if (fs.existsSync(path.join(dir, 'model.bin'))) return dir;
    }
  } catch { /* not downloaded */ }
  return null;
}

/** Local CTranslate2 Whisper models under <voice-runtime>/models/whisper. */
function listLocalModels(modelsRoot) {
  const found = {};
  if (!modelsRoot) return found;
  for (const name of ['large-v3', 'large-v2', 'medium', 'medium.en', 'small', 'small.en', 'base', 'base.en', 'tiny', 'tiny.en', 'distil-large-v3']) {
    const plain = path.join(modelsRoot, name);
    if (fs.existsSync(path.join(plain, 'model.bin'))) { found[name] = plain; continue; }
    const repo = name.startsWith('distil-') ? `faster-distil-whisper-${name.slice(7)}` : `faster-whisper-${name}`;
    const snap = snapshotDir(modelsRoot, repo);
    if (snap) found[name] = snap;
  }
  return found;
}

/** The voice runtime's venv, if it has faster-whisper installed. */
function resolveRuntime(voiceRoot) {
  if (!voiceRoot) return null;
  const win = process.platform === 'win32';
  const python = win
    ? path.join(voiceRoot, 'backend', 'venv', 'Scripts', 'python.exe')
    : path.join(voiceRoot, 'backend', 'venv', 'bin', 'python');
  if (!fs.existsSync(python)) return null;
  if (win && !fs.existsSync(path.join(voiceRoot, 'backend', 'venv', 'Lib', 'site-packages', 'faster_whisper'))) return null;
  const modelsRoot = path.join(voiceRoot, 'models', 'whisper');
  const models = listLocalModels(modelsRoot);
  if (!Object.keys(models).length) return null;
  return { python, modelsRoot, models, voiceRoot };
}

/**
 * Pick model + device for the VRAM that is free and how busy the card is. The card
 * is shared with Unreal, the voice engine and the assistant: large-v3 in
 * float16 on ~5 GB free spilled into shared memory and ran at RTF 0.99, while
 * int8_float16 (about 1.7 GB) ran at 0.05. Requests for the tiny/base CLI
 * models (the speech-trim pass) are a "fast" hint and get small.
 *
 * `gpuUnknown` means the probe timed out rather than found no card: on a
 * saturated machine nvidia-smi missed its 3 s window while the card sat at
 * 15% with 8 GB free, and the CPU fallback turned a 164 s dictation into a
 * 6-minute wait. CUDA is still tried then; the worker falls back to the CPU
 * on its own if the card really is gone.
 */
function pickPlan({ requested, models, freeMiB, busyPct = null, voiceBusy = false, gpuUnknown = false, purpose, env = process.env }) {
  const override = env.CUETWIN_ASR_MODEL;
  const forcedDevice = env.CUETWIN_ASR_DEVICE; // 'cpu' | 'cuda'
  if (purpose === 'dictation' && !override && !requested) {
    return pickDictationPlan({ models, freeMiB, voiceBusy, gpuUnknown, env });
  }
  const want = String(override || requested || '').trim();
  const english = /\.en$/i.test(want);
  const fast = /^(tiny|base)(\.en)?$/i.test(want);
  if (want && path.isAbsolute(want) && fs.existsSync(path.join(want, 'model.bin'))) {
    return { model: want, name: path.basename(want), device: forcedDevice || 'cuda', compute: null, english };
  }
  const has = (name) => (models[name] ? name : null);
  // A saturated card (a voice take rendering, measured at 100%) time-slices
  // so badly that small on the GPU ran at RTF 2.2 while the CPU managed 0.7.
  // A voice take rendering is the same story even when the sampled
  // utilisation dips between chunks (large-v3 ran at RTF 2.6 beside it).
  const saturated = voiceBusy || (busyPct != null && busyPct >= GPU_BUSY_PCT);
  const gpu = forcedDevice !== 'cpu' && freeMiB != null && !saturated;
  const unknownGpu = forcedDevice !== 'cpu' && freeMiB == null && gpuUnknown && !saturated;
  let name = want && models[want] && !fast ? want : null;
  if (!name) {
    if (gpu && freeMiB >= 3000 && !fast) name = has('large-v3') || has('medium') || has('small');
    else name = has('small') || has('small.en') || has('medium') || has('large-v3') || Object.keys(models)[0];
  }
  let device = 'cpu';
  let compute = 'int8';
  if (gpu && freeMiB >= 700) {
    device = 'cuda';
    compute = /large|medium/.test(name) || freeMiB < 1200 ? 'int8_float16' : 'float16';
  } else if (forcedDevice === 'cuda' || unknownGpu) {
    device = 'cuda';
    compute = 'int8_float16';
  }
  return { model: models[name], name, device, compute, english };
}

/**
 * Chat dictation: the user is waiting on every word, so speed and a model
 * that stays warm beat large-v3's last bit of accuracy. The utilisation
 * sample is ignored (a single Unreal frame spike would send a 3 s phrase to
 * the CPU); a voice take rendering still goes to the CPU, as measured above.
 * A model only goes on the card if VOICE_VRAM_RESERVE_MIB is still free after
 * it loads - medium when there is room, else small, else the CPU.
 */
function pickDictationPlan({ models, freeMiB, voiceBusy = false, gpuUnknown = false, env = process.env }) {
  const forcedDevice = env.CUETWIN_ASR_DEVICE;
  const wanted = String(env.CUETWIN_DICTATION_MODEL || '').trim();
  const installed = (names) => names.filter((n) => models[n]);
  const fits = (n) => freeMiB >= dictationNeedMiB(n) + VOICE_VRAM_RESERVE_MIB;
  let name = null;
  if (forcedDevice === 'cuda') {
    name = models[wanted] ? wanted : installed(DICTATION_GPU_MODELS)[0] || null;
  } else if (forcedDevice !== 'cpu' && !voiceBusy) {
    const pool = models[wanted] ? [wanted] : installed(DICTATION_GPU_MODELS);
    if (freeMiB != null) name = pool.find(fits) || null;
    // The probe timed out, so free VRAM is unknown: the lightest model is the
    // one the voice engine will not miss.
    else if (gpuUnknown) name = [...pool].sort((a, b) => dictationNeedMiB(a) - dictationNeedMiB(b))[0] || null;
  }
  if (name) {
    const roomy = freeMiB == null || freeMiB >= 1500 + VOICE_VRAM_RESERVE_MIB;
    const compute = /large|medium/.test(name) || !roomy ? 'int8_float16' : 'float16';
    return { model: models[name], name, device: 'cuda', compute, english: /\.en$/i.test(name), purpose: 'dictation' };
  }
  name = models[wanted] ? wanted : installed(DICTATION_CPU_MODELS)[0] || Object.keys(models)[0];
  return { model: models[name], name, device: 'cpu', compute: 'int8', english: /\.en$/i.test(name), purpose: 'dictation' };
}

function smiSample() {
  return new Promise((resolve) => {
    let out = '';
    let proc;
    try {
      proc = childProcess.spawn('nvidia-smi', ['--query-gpu=memory.free,utilization.gpu', '--format=csv,noheader,nounits'], { windowsHide: true });
    } catch {
      return resolve(null);
    }
    const timer = setTimeout(() => { try { proc.kill(); } catch { /* gone */ } resolve({ timedOut: true }); }, 3000);
    proc.stdout.on('data', (d) => { out += d.toString(); });
    proc.on('error', () => { clearTimeout(timer); resolve(null); });
    proc.on('close', (code) => {
      clearTimeout(timer);
      const [free, util] = (out.split(/\r?\n/).find((l) => l.trim()) || '').split(',').map((v) => Number(v.trim()));
      resolve(code === 0 && Number.isFinite(free) ? { freeMiB: free, utilPct: Number.isFinite(util) ? util : null } : null);
    });
  });
}

/**
 * Free VRAM and how busy the card is, from two samples ~0.4 s apart (util is
 * instantaneous); `samples: 1` when only free VRAM matters. `unknown` marks a
 * probe that timed out, as opposed to a machine without nvidia-smi.
 */
async function gpuStatus({ samples = 2 } = {}) {
  const a = await smiSample();
  if (!a || a.timedOut) return { freeMiB: null, busyPct: null, unknown: !!a?.timedOut };
  let b = null;
  if (samples > 1) {
    await new Promise((r) => setTimeout(r, 400));
    b = await smiSample();
    if (b?.timedOut) b = null;
  }
  const utils = [a.utilPct, b?.utilPct].filter((v) => v != null);
  return { freeMiB: Math.min(a.freeMiB, b?.freeMiB ?? a.freeMiB), busyPct: utils.length ? Math.min(...utils) : null };
}

/** Rough VRAM a loaded model holds (measured: large-v3 int8_float16 ~1.4 GB). */
function residentMiB({ name, compute }) {
  const int8 = /int8/.test(compute || '');
  if (/large/.test(name)) return int8 ? 1400 : 3200;
  if (/medium/.test(name)) return int8 ? 800 : 1600;
  return int8 ? 350 : 600;
}

function createAsrWorker(deps = {}) {
  const spawn = deps.spawn || childProcess.spawn;
  const idleMs = deps.idleMs ?? IDLE_MS;
  const dictationIdleMs = deps.dictationIdleMs ?? DICTATION_IDLE_MS;
  const stallMs = deps.stallMs ?? STALL_MS;
  const getVoiceRoot = deps.getVoiceRoot || (() => require('./voiceRuntime.cjs').getVoiceRoot());
  const resolve = deps.resolveRuntime || resolveRuntime;
  const readGpu = deps.gpuStatus || gpuStatus;
  const voiceBusy = deps.voiceBusy || (() => false);
  const scriptDir = deps.scriptDir || (() => path.join(require('./dataRoot.cjs').appDataCueTwin(), 'asr'));
  const log = deps.log || (() => {});

  let proc = null;
  let procRuntime = null;
  /**
   * Plans the live worker holds loaded, by `model|device|compute`, so its own
   * VRAM is not counted as taken and a warm dictation model is reused as is.
   */
  const held = new Map();
  /** A probe has read the card this session, so a later failed probe means "busy", not "no GPU". */
  let gpuSeen = false;
  let buf = '';
  let nextId = 1;
  let idleTimer = null;
  let dictationIdleTimer = null;
  let chain = Promise.resolve();
  const pending = new Map();

  const keyOf = (p) => `${p.model}|${p.device}|${p.compute}`;

  /** Record what was just used and drop whatever the worker reports it no longer holds. */
  function syncHeld(residentList, used) {
    if (used) held.set(keyOf(used), used);
    if (!Array.isArray(residentList)) return;
    const live = new Set(residentList.map((k) => k.join('|')));
    for (const key of [...held.keys()]) if (!live.has(key)) held.delete(key);
  }

  function heldCudaMiB() {
    let sum = 0;
    for (const p of held.values()) if (p.device === 'cuda') sum += residentMiB(p);
    return sum;
  }

  function clearIdle() {
    clearTimeout(idleTimer);
    clearTimeout(dictationIdleTimer);
    idleTimer = null;
    dictationIdleTimer = null;
  }

  function stop(reason) {
    clearIdle();
    const p = proc;
    proc = null;
    procRuntime = null;
    held.clear();
    buf = '';
    if (p) {
      try { p.stdin.write('{"cmd":"quit"}\n'); } catch { /* closed */ }
      const t = setTimeout(() => { try { p.kill(); } catch { /* gone */ } }, 3000);
      t.unref?.();
    }
    for (const [, entry] of pending) entry.reject(new Error(reason || 'transcription worker stopped'));
    pending.clear();
  }

  /**
   * Idle models go, the process stays: the VRAM is what the voice engine and
   * the assistant need back, while the import is what makes a cold start slow.
   */
  function unloadIdle(keepDictation) {
    const run = async () => {
      if (!proc || pending.size || !held.size) return;
      const keep = keepDictation ? [...held.values()].find((p) => p.purpose === 'dictation') : null;
      if (keep && held.size === 1) return;
      log(keep ? 'asr worker idle - unloading the captions model, dictation stays warm' : 'asr worker idle - unloading models to free VRAM');
      try {
        const msg = await request(procRuntime, { cmd: 'unload', keep: keep ? [keep.model, keep.device, keep.compute] : null });
        if (Array.isArray(msg?.resident)) syncHeld(msg.resident);
        else if (!keep) held.clear();
      } catch { /* the worker went away; nothing is held */ }
    };
    const result = chain.then(run, run);
    chain = result.catch(() => {});
    return result;
  }

  function armIdle() {
    clearIdle();
    if (!proc) return;
    idleTimer = setTimeout(() => { void unloadIdle(true); }, idleMs);
    idleTimer.unref?.();
    dictationIdleTimer = setTimeout(() => { void unloadIdle(false); }, dictationIdleMs);
    dictationIdleTimer.unref?.();
  }

  function onLine(line) {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    const entry = msg.id != null ? pending.get(msg.id) : null;
    if (!entry) return;
    entry.touch();
    if (msg.type === 'result') {
      pending.delete(msg.id);
      entry.resolve(msg);
    } else {
      entry.onEvent?.(msg);
    }
  }

  function ensureProc(runtime) {
    if (proc && proc.__python === runtime.python) return proc;
    if (proc) stop('runtime changed');
    const script = workerScriptPath(scriptDir());
    const env = { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1', PYTHONUNBUFFERED: '1',
      HF_HUB_OFFLINE: '1', HF_HOME: process.env.HF_HOME || path.join(runtime.voiceRoot, 'models', 'hf') };
    const child = spawn(runtime.python, ['-u', script], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env });
    child.__python = runtime.python;
    let errTail = '';
    child.stdout.on('data', (d) => {
      if (proc !== child) return;
      buf += d.toString();
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (line) onLine(line);
      }
    });
    child.stderr?.on('data', (d) => { errTail = (errTail + d.toString()).slice(-2000); });
    const gone = (why) => {
      if (proc !== child) return;
      proc = null;
      procRuntime = null;
      held.clear();
      clearIdle();
      buf = '';
      const tail = errTail.trim().split(/\r?\n/).slice(-3).join(' | ');
      for (const [, entry] of pending) entry.reject(new Error(`transcription worker ${why}${tail ? `: ${tail}` : ''}`));
      pending.clear();
    };
    child.on('error', (e) => gone(`failed to start (${e.message})`));
    child.on('exit', (code) => gone(`exited (${code})`));
    proc = child;
    procRuntime = runtime;
    return child;
  }

  function request(runtime, payload, onEvent) {
    const child = ensureProc(runtime);
    const id = nextId++;
    return new Promise((resolveP, rejectP) => {
      let stallTimer = null;
      const touch = () => {
        clearTimeout(stallTimer);
        stallTimer = setTimeout(() => {
          if (!pending.has(id)) return;
          pending.delete(id);
          rejectP(new Error('transcription worker stalled'));
          stop('stalled');
        }, stallMs);
        stallTimer.unref?.();
      };
      const done = (fn) => (v) => { clearTimeout(stallTimer); fn(v); };
      pending.set(id, { resolve: done(resolveP), reject: done(rejectP), onEvent, touch });
      touch();
      try {
        child.stdin.write(`${JSON.stringify({ id, ...payload })}\n`);
      } catch (e) {
        pending.delete(id);
        clearTimeout(stallTimer);
        rejectP(e);
      }
    });
  }

  /**
   * Transcribe a 16 kHz wav. Resolves { ok, text, segments, words?, engine }
   * or { ok:false, unavailable?:true, error }. Never throws.
   */
  async function transcribe(wavPath, options = {}, onProgress) {
    let runtime = null;
    try { runtime = resolve(getVoiceRoot()); } catch { runtime = null; }
    if (!runtime) return { ok: false, unavailable: true, error: 'voice runtime with faster-whisper not found' };
    const run = async () => {
      clearIdle();
      const busy = readBusy();
      const { plan, note } = await choosePlan(runtime, options, busy);
      log(`asr plan ${plan.name} ${plan.device}/${plan.compute} (${note}${busy ? ', voice take running' : ''})`);
      const language = options.language || (plan.english || !options.model ? 'en' : null);
      onProgress?.(`Transcribing with Whisper ${plan.name} on ${plan.device === 'cuda' ? 'GPU' : 'CPU'}...`);
      let msg;
      let stage = `Loading Whisper ${plan.name} (${plan.device === 'cuda' ? 'GPU' : 'CPU'})`;
      const startedAt = Date.now();
      const heartbeat = setInterval(() => {
        onProgress?.(`${stage} - still working (${Math.floor((Date.now() - startedAt) / 1000)}s)`);
      }, 10000);
      heartbeat.unref?.();
      try {
        msg = await request(runtime, {
          cmd: 'transcribe', audio: wavPath, model: plan.model, device: plan.device, compute: plan.compute,
          language, words: !!options.wordTimestamps, beam: options.beamSize || 1, vad: options.vad !== false,
          threads: CPU_THREADS,
        }, (ev) => {
          if (ev.type === 'status' && ev.stage === 'loading') {
            stage = `Loading Whisper ${plan.name} (${ev.device === 'cuda' ? 'GPU' : 'CPU'})`;
            onProgress?.(`${stage}...`);
          } else if (ev.type === 'status' && ev.stage === 'transcribing') {
            stage = `Transcribing with Whisper ${plan.name}`;
            onProgress?.(`${stage}...`);
          } else if (ev.type === 'progress' && ev.total > 0) {
            const pct = Math.min(99, Math.round((ev.done / ev.total) * 100));
            const rate = ev.elapsed > 0 ? ev.done / ev.elapsed : 0;
            const eta = rate > 0 ? Math.max(0, Math.round((ev.total - ev.done) / rate)) : null;
            stage = `Transcribing ${pct}%${eta != null ? ` - about ${eta}s left` : ''}`;
            onProgress?.(stage);
          }
        });
      } catch (e) {
        return { ok: false, error: e.message };
      } finally {
        clearInterval(heartbeat);
        armIdle();
      }
      if (!msg.ok) {
        if (Array.isArray(msg.resident)) syncHeld(msg.resident); else held.clear();
        return { ok: false, error: msg.error || 'transcription failed' };
      }
      syncHeld(msg.resident, { ...plan, device: msg.device, compute: msg.compute });
      if (msg.device === 'cuda') gpuSeen = true;
      const segments = (msg.segments || []).map((s) => ({ start: s.start, end: s.end, text: s.text, ...(s.words ? { words: s.words } : {}) }));
      const words = options.wordTimestamps
        ? segments.flatMap((s) => (s.words || []).map((w) => ({ start: w.start, end: w.end, text: w.word, probability: w.p })))
        : undefined;
      log(`asr ${plan.name} ${msg.device}/${msg.compute} ${Number(msg.duration || 0).toFixed(1)}s audio in ${msg.seconds}s (+load ${msg.loadSeconds}s)${msg.fallbacks?.length ? ` fallbacks: ${msg.fallbacks.join('; ')}` : ''}`);
      return {
        ok: true,
        text: msg.text || segments.map((s) => s.text).join(' ').trim(),
        segments,
        ...(words ? { words } : {}),
        engine: { model: plan.name, device: msg.device, compute: msg.compute, seconds: msg.seconds, loadSeconds: msg.loadSeconds, duration: msg.duration },
      };
    };
    // One request at a time: the worker is single-threaded and VRAM is shared.
    const result = chain.then(run, run);
    chain = result.catch(() => {});
    return result;
  }

  /**
   * Get ready without transcribing. `processOnly` just starts the worker
   * (it imports faster-whisper straight away, no VRAM yet); otherwise the
   * model for `options` is loaded and given its first CUDA decode. The chat
   * mic calls this when it opens, so the take meets a warm model the moment
   * it ends. Never throws.
   */
  async function warm(options = {}) {
    let runtime = null;
    try { runtime = resolve(getVoiceRoot()); } catch { runtime = null; }
    if (!runtime) return { ok: false, unavailable: true, error: 'voice runtime with faster-whisper not found' };
    if (options.processOnly) {
      try { ensureProc(runtime); } catch (e) { return { ok: false, error: e.message }; }
      return { ok: true, started: true };
    }
    const run = async () => {
      clearIdle();
      const busy = readBusy();
      const { plan, note } = await choosePlan(runtime, options, busy);
      let msg;
      try {
        msg = await request(runtime, {
          cmd: 'warm', model: plan.model, device: plan.device, compute: plan.compute,
          language: options.language || 'en', threads: CPU_THREADS,
        });
      } catch (e) {
        return { ok: false, error: e.message };
      } finally {
        armIdle();
      }
      if (!msg.ok) {
        if (Array.isArray(msg.resident)) syncHeld(msg.resident); else held.clear();
        return { ok: false, error: msg.error || 'could not load the transcription model' };
      }
      syncHeld(msg.resident, { ...plan, device: msg.device, compute: msg.compute });
      if (msg.device === 'cuda') gpuSeen = true;
      if (msg.loadSeconds || msg.warmSeconds) {
        log(`asr warm ${plan.name} ${msg.device}/${msg.compute} (${note}${busy ? ', voice take running' : ''}) load ${msg.loadSeconds}s + first decode ${msg.warmSeconds}s`);
      }
      return { ok: true, model: plan.name, device: msg.device, compute: msg.compute, loadSeconds: msg.loadSeconds, warmSeconds: msg.warmSeconds };
    };
    const result = chain.then(run, run);
    chain = result.catch(() => {});
    return result;
  }

  /**
   * A voice take is about to start: drop whatever this worker holds on the
   * card so the voice engine gets it back. The process and its imports stay,
   * and a CPU model (dictation during takes) is kept. Never throws.
   */
  function releaseGpu() {
    if (!proc) return Promise.resolve({ released: false });
    const run = async () => {
      if (!proc || !procRuntime || ![...held.values()].some((p) => p.device === 'cuda')) return { released: false };
      const keep = [...held.values()].find((p) => p.device !== 'cuda');
      try {
        const msg = await request(procRuntime, { cmd: 'unload', keep: keep ? [keep.model, keep.device, keep.compute] : null });
        if (Array.isArray(msg?.resident)) syncHeld(msg.resident); else held.clear();
      } catch {
        held.clear();
      }
      log('asr released its GPU models for a voice take');
      return { released: true };
    };
    const result = chain.then(run, run);
    chain = result.catch(() => {});
    return result;
  }

  function readBusy() {
    try { return !!voiceBusy(); } catch { return false; }
  }

  /**
   * The plan for a request. A dictation reuses its warm model without
   * probing the card: the probe is two nvidia-smi spawns (~1 s), and it is
   * exactly what timed out on a saturated machine.
   */
  async function choosePlan(runtime, options, busy) {
    const dictation = options.purpose === 'dictation' && !options.model;
    if (dictation) {
      const warmPlan = [...held.values()].find((p) => p.purpose === 'dictation');
      // The CPU was only the choice while a voice take ran; after it, go back to the card.
      if (warmPlan && (warmPlan.device === 'cuda' || busy)) return { plan: warmPlan, note: 'warm' };
    }
    const gpu = await Promise.resolve().then(() => readGpu(dictation ? { samples: 1 } : undefined)).catch(() => null);
    if (gpu?.freeMiB != null) gpuSeen = true;
    const freeMiB = gpu?.freeMiB == null ? null : gpu.freeMiB + heldCudaMiB();
    const plan = pickPlan({
      requested: options.model, models: runtime.models, freeMiB, busyPct: gpu?.busyPct ?? null, voiceBusy: busy,
      gpuUnknown: !!gpu?.unknown || gpuSeen, purpose: options.purpose,
    });
    return { plan, note: `free ${freeMiB ?? '?'} MiB, busy ${gpu?.busyPct ?? '?'}%${gpu?.unknown ? ', probe timed out' : ''}` };
  }

  return { transcribe, warm, releaseGpu, stop, get running() { return !!proc; } };
}

let shared = null;
function sharedWorker() {
  if (!shared) {
    shared = createAsrWorker({
      log: (m) => { try { console.log(`[asr] ${m}`); } catch { /* no console */ } },
      voiceBusy: () => {
        try { return require('./voiceJobs.cjs').hasUnfinished(); } catch { return false; }
      },
    });
  }
  return shared;
}

/** App quit: the worker now outlives idle periods, so it is stopped explicitly. */
function stopSharedWorker() {
  shared?.stop('app quitting');
}

/**
 * Before a voice take: give the card back. Waits at most `timeoutMs` (a long
 * caption pass ahead in the queue must not hold the take up); the unload
 * still happens as soon as that pass ends. Never throws.
 */
async function releaseSharedGpu({ timeoutMs = 3000 } = {}) {
  if (!shared) return { released: false };
  let timer;
  const timeout = new Promise((r) => { timer = setTimeout(() => r({ released: false, queued: true }), timeoutMs); timer.unref?.(); });
  try {
    return await Promise.race([shared.releaseGpu().catch(() => ({ released: false })), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

module.exports = {
  createAsrWorker, sharedWorker, stopSharedWorker, releaseSharedGpu, pickPlan, pickDictationPlan, gpuStatus,
  listLocalModels, resolveRuntime, workerScriptPath, WORKER_PY, GPU_BUSY_PCT, VOICE_VRAM_RESERVE_MIB,
};
