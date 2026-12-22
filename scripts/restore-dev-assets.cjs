// Source clones omit executable/model payloads. Reuse the verified laptop install.
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const resources = path.resolve(process.argv[2] || path.join(process.env.LOCALAPPDATA || '', 'Programs', 'CueTwin', 'resources'));
const manifest = require('../electron/builtin-model.json');
async function main() {
  const ai = path.join(resources, 'cuetwin-ai', manifest.bundleId);
  await require('../electron/builtinRuntime.cjs').verifyRuntime(ai);
  const media = path.join(resources, 'ffmpeg');
  const pins = require('../bundled-ffmpeg/manifest.json').sha256;
  const { sha256 } = require('../electron/personalBundle.cjs');
  for (const name of ['ffmpeg.exe', 'ffprobe.exe']) {
    if (await sha256(path.join(media, name)) !== pins[name]) throw new Error(`Installed ${name} differs from source manifest.`);
  }
  fs.cpSync(path.join(ai, 'bin'), path.join(root, 'bundled-ai', 'bin'), { recursive: true });
  for (const name of ['ffmpeg.exe', 'ffprobe.exe']) fs.copyFileSync(path.join(media, name), path.join(root, 'bundled-ffmpeg', name));
  console.log('Verified and restored development runtime binaries. Model weights remain in CueTwin data.');
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
