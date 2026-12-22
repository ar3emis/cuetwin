const fs = require('fs');
const path = require('path');
const os = require('os');
const dataRoot = require('./dataRoot.cjs');

function appDataBase() {
  return dataRoot.appDataCueTwin();
}

function defaultPortable() {
  return dataRoot.voiceRuntimeDir(dataRoot.getDataRoot());
}

function isReadyRoot(root) {
  return inspectVoiceRoot(root).ready;
}

function hasVoiceProfiles(root) {
  const dir = path.join(root, 'voices');
  if (!fs.existsSync(dir)) return false;
  try {
    return fs.readdirSync(dir).some((name) => fs.existsSync(path.join(dir, name, 'voice.json')));
  } catch {
    return false;
  }
}

/**
 * Prefer a *ready* AppData (or pointed) runtime so buyers never need D:.
 * Incomplete AppData installs must not shadow a working owner/legacy runtime.
 * A runtime with no cloned voices is not used for generation if another
 * install actually has profiles.
 */
function getVoiceRoot() {
  if (process.env.CUETWIN_VOICE_ROOT) return process.env.CUETWIN_VOICE_ROOT;
  if (process.env.DOPPELCUT_VOICE_ROOT) return process.env.DOPPELCUT_VOICE_ROOT;
  // Test/alternate profiles must never discover the owner's legacy voices.
  if (process.env.CUETWIN_USER_DATA) return defaultPortable();

  const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  const withVoices = [];
  const engineOnly = [];
  const incomplete = [];

  const consider = (root) => {
    if (!root || !fs.existsSync(path.join(root, 'backend', 'server.py'))) return;
    if (isReadyRoot(root) && hasVoiceProfiles(root)) withVoices.push(root);
    else if (isReadyRoot(root)) engineOnly.push(root);
    else incomplete.push(root);
  };

  // Preferred data root (A:\\CueTwin when available) before AppData.
  try {
    consider(dataRoot.voiceRuntimeDir(dataRoot.getDataRoot()));
  } catch {}

  for (const name of ['CueTwin', 'CueTwinAI', 'Doppelcut', 'LuminaCut']) {
    const base = path.join(appData, name);
    try {
      const settings = JSON.parse(fs.readFileSync(path.join(base, 'runtime.json'), 'utf8'));
      if (typeof settings.voiceRoot === 'string' && path.isAbsolute(settings.voiceRoot)) {
        consider(settings.voiceRoot);
      }
    } catch {}
    consider(path.join(base, 'voice-runtime'));
  }
  consider('D:\\Applications\\VoiceStudio');

  if (withVoices.length) return withVoices[0];
  if (engineOnly.length) return engineOnly[0];
  if (incomplete.length) return incomplete[0];
  return defaultPortable();
}

function inspectVoiceRoot(root = getVoiceRoot()) {
  const required = [
    'backend/server.py',
    'backend/venv/Scripts/python.exe',
    'backend/venv/pyvenv.cfg',
    'qwen3_service.py',
    'qwenvenv/Scripts/python.exe',
    'qwenvenv/pyvenv.cfg',
  ];
  const missing = required.filter((file) => !fs.existsSync(path.join(root, file)));
  const modelRoot = path.join(root, 'models', 'Qwen3-TTS-12Hz-1.7B-Base');
  const modelFiles = ['config.json', 'model.safetensors', 'tokenizer_config.json', 'vocab.json', 'merges.txt',
    'speech_tokenizer/config.json', 'speech_tokenizer/model.safetensors'];
  const modelMissing = modelFiles.filter(file => {
    try { return !fs.statSync(path.join(modelRoot, file)).size; } catch { return true; }
  });
  const modelOk = modelMissing.length === 0;
  const asrFiles = ['model.bin', 'config.json', 'tokenizer.json'];
  const asrMissing = asrFiles.filter(file => {
    try { return !fs.statSync(path.join(root, 'models/whisper/large-v3', file)).size; } catch { return true; }
  });
  const allMissing = [...missing, ...modelMissing.map(file => `models/Qwen3-TTS-12Hz-1.7B-Base/${file}`),
    ...asrMissing.map(file => `models/whisper/large-v3/${file}`)];
  return {
    root,
    ready: allMissing.length === 0,
    modelReady: modelOk,
    transcriptionReady: asrMissing.length === 0,
    missing: allMissing,
    portableDefault: defaultPortable(),
    legacyOwner: fs.existsSync('D:\\Applications\\VoiceStudio\\backend\\server.py'),
  };
}

function saveVoiceRoot(root) {
  const state = inspectVoiceRoot(root);
  if (!state.ready) {
    throw new Error('Choose a configured voice runtime containing the backend and Qwen Python environments.');
  }
  const base = appDataBase();
  fs.mkdirSync(base, { recursive: true });
  fs.writeFileSync(path.join(base, 'runtime.json'), JSON.stringify({ voiceRoot: root }, null, 2));
  try {
    const parent = path.dirname(root);
    if (path.basename(root).toLowerCase() === 'voice-runtime') {
      dataRoot.ensureDataRoot(parent);
    }
  } catch {}

  return { ...state, restartRequired: true };
}

module.exports = {
  getVoiceRoot,
  inspectVoiceRoot,
  saveVoiceRoot,
  defaultPortable,
};
