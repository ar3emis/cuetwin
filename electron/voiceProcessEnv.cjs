const fs = require('node:fs');
const path = require('node:path');

function voiceProcessEnv(voiceRoot, parent = process.env, resourcesPath = process.resourcesPath) {
  const env = { ...parent, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1',
    HF_HOME: parent.HF_HOME || path.join(voiceRoot, 'models', 'hf') };
  const candidates = [resourcesPath && path.join(resourcesPath, 'ffmpeg'), path.join(__dirname, '..', 'bundled-ffmpeg')].filter(Boolean);
  const mediaDir = candidates.find(dir => fs.existsSync(path.join(dir, 'ffmpeg.exe')));
  if (mediaDir) {
    const key = Object.keys(env).find(name => name.toLowerCase() === 'path') || 'PATH';
    env[key] = `${mediaDir}${path.delimiter}${env[key] || ''}`;
  }
  return env;
}
module.exports = { voiceProcessEnv };
