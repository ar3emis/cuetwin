/**
 * Shared CueTwin data root (models, voice-runtime, preview cache).
 * Honor an explicit/saved location; first installs use the user's app data.
 */
const fs = require('fs');
const path = require('path');
const os = require('os');

const PREFERRED_ROOT = 'A:\\CueTwin';

function appDataCueTwin() {
  if (process.env.CUETWIN_USER_DATA && path.isAbsolute(process.env.CUETWIN_USER_DATA)) {
    return path.resolve(process.env.CUETWIN_USER_DATA);
  }
  return path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'CueTwin');
}

function configPath() {
  return path.join(appDataCueTwin(), 'data-root.json');
}

function driveExists(rootPath) {
  try {
    const parsed = path.parse(path.resolve(rootPath));
    return !!parsed.root && fs.existsSync(parsed.root);
  } catch {
    return false;
  }
}

function readSavedRoot() {
  try {
    const raw = JSON.parse(fs.readFileSync(configPath(), 'utf8'));
    if (raw && typeof raw.root === 'string' && path.isAbsolute(raw.root) && driveExists(raw.root)) {
      return path.resolve(raw.root);
    }
  } catch {}
  return null;
}

function getDataRoot() {
  if (process.env.CUETWIN_DATA_ROOT && path.isAbsolute(process.env.CUETWIN_DATA_ROOT)) {
    return path.resolve(process.env.CUETWIN_DATA_ROOT);
  }
  const saved = readSavedRoot();
  if (saved) return saved;
  return appDataCueTwin();
}

function ensureDataRoot(root = getDataRoot()) {
  const resolved = path.resolve(root);
  fs.mkdirSync(resolved, { recursive: true });
  fs.mkdirSync(path.join(resolved, 'voice-runtime'), { recursive: true });
  fs.mkdirSync(path.join(resolved, 'models'), { recursive: true });
  fs.mkdirSync(path.join(resolved, 'cuetwin-cache'), { recursive: true });
  try {
    const base = appDataCueTwin();
    fs.mkdirSync(base, { recursive: true });
    fs.writeFileSync(configPath(), JSON.stringify({ root: resolved, updatedAt: new Date().toISOString() }, null, 2));
  } catch {}
  return resolved;
}

function voiceRuntimeDir(root = getDataRoot()) {
  return path.join(root, 'voice-runtime');
}

function ollamaModelsDir(root = getDataRoot()) {
  return path.join(root, 'models');
}

function previewCacheDir(root = getDataRoot()) {
  return path.join(root, 'cuetwin-cache');
}

module.exports = {
  PREFERRED_ROOT,
  appDataCueTwin,
  getDataRoot,
  ensureDataRoot,
  voiceRuntimeDir,
  ollamaModelsDir,
  previewCacheDir,
  readSavedRoot,
};
