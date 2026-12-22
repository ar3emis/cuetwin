/**
 * First-run / repair installer for CueTwin's local voice runtime.
 * Target: %APPDATA%\CueTwin\voice-runtime
 *
 * Does NOT copy personal voices/ or recordings. Buyers train their own.
 */
const { spawn, execFile } = require('child_process');

// Async probe: runs on the main process, so a slow `py` launcher or driver
// query must never freeze the window (the old execFileSync calls could block
// the UI for up to ~40 s on a machine with several broken Pythons).
function execText(cmd, args, timeout) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { encoding: 'utf8', windowsHide: true, timeout }, (err, stdout) => (err ? reject(err) : resolve(String(stdout || ''))));
  });
}
const fs = require('fs');
const path = require('path');
const os = require('os');
const dataRoot = require('./dataRoot.cjs');

const DEFAULT_DEST = dataRoot.voiceRuntimeDir(dataRoot.getDataRoot());
// Frozen upstream revisions; model updates require another beta acceptance run.
const QWEN_REVISION = 'fd4b254389122332181a7c3db7f27e918eec64e3';
const WHISPER_REVISION = 'edaa852ec7e145841d8ffdb056a99866b5f0a478';

const SOURCE_FILES = [
  'qwen3_service.py',
  'qwen_adapter.py',
  'design_voice.py',
  'f5_service.py',
  'requirements-backend.txt',
  'requirements-qwen.txt',
  'manifest.json',
];

function exists(p) {
  try { return fs.existsSync(p); } catch { return false; }
}

function ensureDir(p) {
  fs.mkdirSync(p, { recursive: true });
}

function copyFile(src, dest) {
  ensureDir(path.dirname(dest));
  fs.copyFileSync(src, dest);
}


function robocopyDir(src, dest, onProgress) {
  ensureDir(dest);
  return new Promise((resolve, reject) => {
    onProgress?.({ step: 'copy', message: `Robocopy ${path.basename(src)}...` });
    const child = spawn('robocopy', [src, dest, '/E', '/NFL', '/NDL', '/NJH', '/NJS', '/nc', '/ns', '/np'], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.on('error', reject);
    child.on('close', (code) => {
      // robocopy: 0-7 success
      if (code >= 0 && code <= 7) resolve();
      else reject(new Error(`robocopy failed with code ${code} for ${src}`));
    });
  });
}

function copyDirFiltered(src, dest, { skipNames = [] } = {}) {
  if (!exists(src)) return;
  ensureDir(dest);
  for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
    if (skipNames.includes(ent.name)) continue;
    if (ent.name === '.cuetwin-auth-key' || ent.name === '.env' || ent.name.startsWith('.env.')) continue;
    if (ent.name === '__pycache__' || ent.name.endsWith('.pyc') || /\.bak/i.test(ent.name)) continue;
    const a = path.join(src, ent.name);
    const b = path.join(dest, ent.name);
    if (ent.isDirectory()) copyDirFiltered(a, b, { skipNames });
    else copyFile(a, b);
  }
}

function findBundledPayload() {
  // Packaged app: resources/voice-runtime
  // Dev: CueTwin/voice-runtime next to electron/
  const candidates = [
    process.env.CUETWIN_VOICE_PAYLOAD,
    path.join(process.resourcesPath || '', 'voice-runtime'),
    path.join(__dirname, '..', 'voice-runtime'),
    path.join(__dirname, '..', '..', 'voice-runtime'),
  ].filter(Boolean);
  for (const c of candidates) {
    if (exists(path.join(c, 'qwen3_service.py')) || exists(path.join(c, 'backend'))) return c;
  }
  return null;
}

async function findPython311() {
  const candidates = [
    process.env.CUETWIN_PYTHON,
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Python', 'Python311', 'python.exe'),
    'C:\\Python311\\python.exe',
  ].filter(Boolean);
  // The Windows launcher and PATH are both common python.org install layouts.
  for (const [command, prefix] of [['py', ['-3.11']], ['python', []]]) {
    try {
      const exe = (await execText(command, [...prefix, '-c', 'import sys; print(sys.executable)'], 10000)).trim();
      if (exe) candidates.push(exe);
    } catch { /* Try the next discovery route. */ }
  }
  for (const c of candidates) {
    if (!c || !exists(c)) continue;
    try {
      const version = (await execText(c, ['-c', 'import sys, struct; print("%s.%s-%s" % (*sys.version_info[:2], struct.calcsize("P") * 8))'], 10000)).trim();
      if (version === '3.11-64') return c;
    } catch { /* Broken installations must not shadow a working Python. */ }
  }
  return null;
}

function run(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      cwd: opts.cwd,
      env: { ...process.env, ...(opts.env || {}), PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    const onData = (buf) => {
      const s = buf.toString();
      out += s;
      if (opts.onLine) {
        for (const line of s.split(/\r?\n/)) {
          if (line.trim()) opts.onLine(line.trim());
        }
      }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve(out);
      else reject(new Error(`${path.basename(cmd)} exited ${code}: ${out.slice(-800)}`));
    });
  });
}

async function createVenv(python, venvDir, onProgress) {
  if (exists(path.join(venvDir, 'Scripts', 'python.exe'))) {
    onProgress?.({ step: 'venv', message: `Reusing ${path.basename(venvDir)}` });
    return path.join(venvDir, 'Scripts', 'python.exe');
  }
  onProgress?.({ step: 'venv', message: `Creating ${path.basename(venvDir)}...` });
  ensureDir(path.dirname(venvDir));
  await run(python, ['-m', 'venv', venvDir], { onLine: (l) => onProgress?.({ step: 'venv', message: l }) });
  return path.join(venvDir, 'Scripts', 'python.exe');
}

function requirementsForTarget(contents) {
  return contents.split(/\r?\n/).filter(line => !/^\s*(torch|torchaudio|torchvision|nvidia-[\w-]+)\s*[=<>!~]/i.test(line)).join('\n');
}

async function torchTarget() {
  if (process.env.CUETWIN_VOICE_DEVICE === 'cpu') return 'cpu';
  try {
    const result = await execText('nvidia-smi', ['--query-gpu=name', '--format=csv,noheader'], 5000);
    if (result.trim()) return 'cu124';
  } catch { /* Intel/AMD and machines without a GPU use CPU wheels. */ }
  return 'cpu';
}

async function pipInstall(venvPython, requirementsFile, { target = 'cpu', onProgress } = {}) {
  onProgress?.({ step: 'pip', message: 'Upgrading pip...' });
  // WebRTC VAD 2.0.10 still imports pkg_resources; setuptools 81+ removes it.
  await run(venvPython, ['-m', 'pip', 'install', '--upgrade', 'pip', 'wheel', 'setuptools==80.9.0'], {
    onLine: (l) => onProgress?.({ step: 'pip', message: l.slice(0, 160) }),
  });

  {
    onProgress?.({ step: 'pip', message: `Installing ${target === 'cpu' ? 'CPU' : 'CUDA'} PyTorch (large download)...` });
    await run(
      venvPython,
      ['-m', 'pip', 'install', `torch==2.6.0+${target}`, `torchaudio==2.6.0+${target}`, '--index-url', `https://download.pytorch.org/whl/${target}`],
      { onLine: (l) => onProgress?.({ step: 'pip', message: l.slice(0, 160) }) },
    );
  }

  if (requirementsFile && exists(requirementsFile)) {
    onProgress?.({ step: 'pip', message: `Installing from ${path.basename(requirementsFile)}...` });
    const reqPath = path.join(path.dirname(requirementsFile), `.filtered-${path.basename(requirementsFile)}`);
    fs.writeFileSync(reqPath, requirementsForTarget(fs.readFileSync(requirementsFile, 'utf8')));
    try {
      await run(venvPython, ['-m', 'pip', 'install', '--find-links', path.join(path.dirname(requirementsFile), 'wheels'), '-r', reqPath], {
        onLine: (l) => onProgress?.({ step: 'pip', message: l.slice(0, 160) }),
      });
    } finally { fs.rmSync(reqPath, { force: true }); }
  }
}

async function downloadQwenModel(destRoot, onProgress) {
  const modelDir = path.join(destRoot, 'models', 'Qwen3-TTS-12Hz-1.7B-Base');
  const complete = () => require('./voiceRuntime.cjs').inspectVoiceRoot(destRoot).modelReady;
  if (complete()) {
    onProgress?.({ step: 'model', message: 'Qwen3 model already present.' });
    return modelDir;
  }
  onProgress?.({ step: 'model', message: 'Downloading Qwen3-TTS base model (several GB)...' });
  const py = path.join(destRoot, 'qwenvenv', 'Scripts', 'python.exe');
  if (!exists(py)) throw new Error('qwenvenv missing before model download');
  // Use huggingface_hub from the qwen venv
  const script = `
from huggingface_hub import snapshot_download
import os
dest = ${JSON.stringify(modelDir)}
os.makedirs(dest, exist_ok=True)
snapshot_download(repo_id="Qwen/Qwen3-TTS-12Hz-1.7B-Base", revision=${JSON.stringify(QWEN_REVISION)}, local_dir=dest, local_dir_use_symlinks=False)
print("MODEL_OK")
`;
  const tmp = path.join(os.tmpdir(), `cuetwin-hf-dl-${Date.now()}.py`);
  fs.writeFileSync(tmp, script);
  try {
    await run(py, [tmp], {
      onLine: (l) => onProgress?.({ step: 'model', message: l.slice(0, 160) }),
    });
  } finally {
    try { fs.unlinkSync(tmp); } catch {}
  }
  if (!complete()) throw new Error('Model download finished but voice weights or tokenizer files are incomplete.');
  return modelDir;
}

async function downloadWhisperModel(destRoot, onProgress) {
  if (require('./voiceRuntime.cjs').inspectVoiceRoot(destRoot).transcriptionReady) return;
  onProgress?.({ step: 'model', message: 'Downloading speech recognition for instant and professional cloning (several GB)...' });
  const modelDir = path.join(destRoot, 'models', 'whisper', 'large-v3');
  const script = 'from huggingface_hub import snapshot_download\n' +
    `snapshot_download(repo_id="Systran/faster-whisper-large-v3", revision=${JSON.stringify(WHISPER_REVISION)}, local_dir=${JSON.stringify(modelDir)})\n`;
  // JSON string escaping is also valid Python string escaping; do not prefix with r.
  const tmp = path.join(os.tmpdir(), `cuetwin-asr-dl-${Date.now()}.py`);
  fs.writeFileSync(tmp, script);
  try {
    await run(path.join(destRoot, 'qwenvenv', 'Scripts', 'python.exe'), [tmp], {
      onLine: line => onProgress?.({ step: 'model', message: line.slice(0, 160) }),
    });
  } finally { fs.rmSync(tmp, { force: true }); }
  if (!require('./voiceRuntime.cjs').inspectVoiceRoot(destRoot).transcriptionReady) {
    throw new Error('Speech recognition download is incomplete. Retry Install to resume it.');
  }
}

/**
 * Bootstrap from an existing developer VoiceStudio tree (owner machine).
 * Copies code + venvs + base model; strips personal voices/recordings.
 */
async function bootstrapFromExisting(sourceRoot, destRoot, onProgress) {
  onProgress?.({ step: 'copy', message: `Copying runtime from ${sourceRoot}...` });
  ensureDir(destRoot);
  // Source Python
  for (const name of ['qwen3_service.py', 'qwen_adapter.py', 'design_voice.py', 'f5_service.py', 'README.md']) {
    const src = path.join(sourceRoot, name);
    if (exists(src)) copyFile(src, path.join(destRoot, name));
  }
  for (const name of fs.readdirSync(path.join(sourceRoot, 'backend'))) {
    if (/\.py$/i.test(name) && !/^(test|smoke_test)/.test(name)) {
      copyFile(path.join(sourceRoot, 'backend', name), path.join(destRoot, 'backend', name));
    }
  }
  // Copy venvs (large but reliable on owner machine for packaging)
  if (exists(path.join(sourceRoot, 'backend', 'venv'))) {
    await robocopyDir(path.join(sourceRoot, 'backend', 'venv'), path.join(destRoot, 'backend', 'venv'), onProgress);
  }
  if (exists(path.join(sourceRoot, 'qwenvenv'))) {
    await robocopyDir(path.join(sourceRoot, 'qwenvenv'), path.join(destRoot, 'qwenvenv'), onProgress);
  }
  const modelSrc = path.join(sourceRoot, 'models', 'Qwen3-TTS-12Hz-1.7B-Base');
  if (exists(modelSrc)) {
    await robocopyDir(modelSrc, path.join(destRoot, 'models', 'Qwen3-TTS-12Hz-1.7B-Base'), onProgress);
  }
  const whisperSrc = path.join(sourceRoot, 'models', 'whisper', 'large-v3');
  if (exists(whisperSrc)) await robocopyDir(whisperSrc, path.join(destRoot, 'models', 'whisper', 'large-v3'), onProgress);
  ensureDir(path.join(destRoot, 'voices'));
  ensureDir(path.join(destRoot, 'output'));
  ensureDir(path.join(destRoot, 'logs'));
  // Empty voices - buyers create their own
  onProgress?.({ step: 'copy', message: 'Personal voices skipped (buyers train their own).' });
}

/**
 * Fresh install: payload source + pip + HF model download.
 */
async function installFresh(destRoot, payloadDir, onProgress) {
  for (const name of ['backend/server.py', 'qwen3_service.py', 'design_voice.py', 'requirements-backend.txt', 'requirements-qwen.txt']) {
    if (!exists(path.join(payloadDir, name))) throw new Error(`Voice runtime payload is missing ${name}. Reinstall the complete CueTwin beta.`);
  }
  ensureDir(destRoot);
  onProgress?.({ step: 'copy', message: 'Installing voice engine source...' });
  for (const name of SOURCE_FILES) {
    const src = path.join(payloadDir, name);
    if (exists(src)) copyFile(src, path.join(destRoot, name));
  }
  const backendSrc = path.join(payloadDir, 'backend');
  if (exists(backendSrc)) {
    copyDirFiltered(backendSrc, path.join(destRoot, 'backend'), { skipNames: ['venv'] });
  }
  copyDirFiltered(path.join(payloadDir, 'wheels'), path.join(destRoot, 'wheels'));
  // If payload only has flat backend/*.py from snapshot
  if (!exists(path.join(destRoot, 'backend', 'server.py'))) {
    // snapshot layout puts backend py files under voice-runtime/backend/
    throw new Error('Voice runtime payload is missing backend/server.py. Run snapshot-voice-runtime then retry.');
  }

  const python = await findPython311();
  if (!python) {
    throw new Error(
      'Python 3.11 not found. Install Python 3.11 x64 from python.org (check "Add to PATH"), then click Install again.',
    );
  }
  onProgress?.({ step: 'python', message: `Using ${python}` });
  const target = await torchTarget();

  const backendPy = await createVenv(python, path.join(destRoot, 'backend', 'venv'), onProgress);
  await pipInstall(backendPy, path.join(destRoot, 'requirements-backend.txt'), {
    target,
    onProgress,
  });

  const qwenPy = await createVenv(python, path.join(destRoot, 'qwenvenv'), onProgress);
  await pipInstall(qwenPy, path.join(destRoot, 'requirements-qwen.txt'), {
    target,
    onProgress,
  });

  await downloadQwenModel(destRoot, onProgress);
  await downloadWhisperModel(destRoot, onProgress);
  ensureDir(path.join(destRoot, 'voices'));
  ensureDir(path.join(destRoot, 'output'));
  ensureDir(path.join(destRoot, 'logs'));
}

function writeRuntimePointer(destRoot) {
  const base = dataRoot.appDataCueTwin();
  ensureDir(base);
  fs.writeFileSync(path.join(base, 'runtime.json'), JSON.stringify({ voiceRoot: destRoot, installedAt: new Date().toISOString() }, null, 2));
}

/**
 * @param {object} opts
 * @param {'auto'|'bootstrap'|'fresh'} [opts.mode]
 * @param {string} [opts.dest]
 * @param {string} [opts.bootstrapSource] developer VoiceStudio path
 * @param {(ev: object) => void} [opts.onProgress]
 */
async function installVoiceRuntime(opts = {}) {
  const dest = opts.dest || DEFAULT_DEST;
  const onProgress = opts.onProgress || (() => {});
  const payload = findBundledPayload();
  const bootstrapSource =
    opts.bootstrapSource ||
    process.env.CUETWIN_VOICE_BOOTSTRAP ||
    (exists('D:\\Applications\\VoiceStudio\\backend\\server.py') ? 'D:\\Applications\\VoiceStudio' : '');

  let mode = opts.mode || 'auto';
  if (mode === 'auto') {
    // Public builds always install the shipped source. A developer tree may be
    // stale, and copied venv launchers retain their original Python paths.
    mode = 'fresh';
  }

  onProgress({ step: 'start', message: `Installing voice runtime (${mode})  ->  ${dest}` });

  if (mode === 'bootstrap') {
    if (!bootstrapSource) throw new Error('No bootstrap source VoiceStudio found.');
    if (!payload || !exists(path.join(payload, 'backend', 'cuetwin_authorization.py'))) {
      throw new Error('The current CueTwin voice payload is required to update a legacy runtime safely.');
    }
    await bootstrapFromExisting(bootstrapSource, dest, onProgress);
    // Never let a legacy service bypass the current entitlement checks.
    for (const name of SOURCE_FILES) {
      if (exists(path.join(payload, name))) copyFile(path.join(payload, name), path.join(dest, name));
    }
    for (const name of fs.readdirSync(path.join(payload, 'backend'))) {
      if (/\.py$/i.test(name) && !/^(test|smoke_test)/.test(name)) {
        copyFile(path.join(payload, 'backend', name), path.join(dest, 'backend', name));
      }
    }
  } else {
    if (!payload) throw new Error('No bundled voice-runtime payload found next to the app.');
    await installFresh(dest, payload, onProgress);
  }

  const { inspectVoiceRoot } = require('./voiceRuntime.cjs');
  const state = inspectVoiceRoot(dest);
  if (!state.ready) {
    throw new Error(`Install finished but runtime still incomplete: missing ${state.missing.join(', ')}`);
  }
  writeRuntimePointer(dest);
  onProgress({ step: 'done', message: 'Voice runtime ready. Restart CueTwin if generation was already open.' });
  return { ...state, mode, dest };
}

module.exports = {
  installVoiceRuntime,
  DEFAULT_DEST,
  findBundledPayload,
  findPython311,
  requirementsForTarget,
  torchTarget,
};
