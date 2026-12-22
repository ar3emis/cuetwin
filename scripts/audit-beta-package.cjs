const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const asar = require('@electron/asar');
const { checkVoicePayload, noticeBlockers, listFiles, PRIVATE_PATH } = require('./check-beta-release.cjs');

async function sha256(file) {
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}
async function audit(directory) {
  const root = path.resolve(directory);
  const resources = path.join(root, 'resources');
  const archive = path.join(resources, 'app.asar');
  const entries = asar.listPackage(archive).map(file => file.replaceAll('\\', '/').replace(/^\//, ''));
  const appEntries = entries.filter(file => /^(dist|electron|assets)\//.test(file));
  const blockers = appEntries.filter(file => PRIVATE_PATH.test(file)).map(file => `Private app file: ${file}`);
  const voiceDir = path.join(resources, 'voice-runtime');
  blockers.push(...checkVoicePayload(voiceDir));
  const voiceEntries = listFiles(voiceDir);
  blockers.push(...voiceEntries.filter(file => PRIVATE_PATH.test(file)).map(file => `Private voice file: ${file}`));
  blockers.push(...noticeBlockers(path.join(resources, 'THIRD-PARTY-NOTICES.txt')));
  if (!entries.includes('assets/THIRD-PARTY-NOTICES.txt')) blockers.push('app.asar is missing assets/THIRD-PARTY-NOTICES.txt');
  const aiRoot = path.join(resources, 'cuetwin-ai', 'cuetwin-qwen35-v1');
  for (const name of ['LICENSE-runtime.txt', 'LICENSE-Qwen3.5-4B.txt', 'LICENSE-Qwen3.5-9B.txt']) {
    if (!fs.existsSync(path.join(aiRoot, name))) blockers.push(`Packaged AI licence missing: ${name}`);
  }
  const weights = listFiles(resources).filter(file => /\.(?:gguf|safetensors|pt|pth|ckpt|onnx)$/i.test(file));
  blockers.push(...weights.map(file => `Model weights must not ship in the installer: ${file}`));
  const mediaRoot = path.join(resources, 'ffmpeg');
  for (const name of ['LICENSE', 'README.txt', 'manifest.json']) {
    if (!fs.existsSync(path.join(mediaRoot, name))) blockers.push(`Packaged FFmpeg ${name} missing`);
  }
  const media = JSON.parse(fs.readFileSync(path.join(mediaRoot, 'manifest.json'), 'utf8'));
  for (const name of ['ffmpeg.exe', 'ffprobe.exe']) {
    if (await sha256(path.join(mediaRoot, name)) !== media.sha256[name]) blockers.push(`Packaged ${name} checksum mismatch`);
  }
  const packageJson = JSON.parse(asar.extractFile(archive, 'package.json').toString());
  return { checkedAt: new Date().toISOString(), directory: root, version: packageJson.version,
    ok: blockers.length === 0, blockers, appOwnedEntries: appEntries.length, modelWeightFiles: weights.length, voicePayloadFiles: voiceEntries.length,
    asarSha256: await sha256(archive), executableSha256: await sha256(path.join(root, 'CueTwin.exe')),
    publicDistributionApproved: false,
    note: 'Integrity/privacy audit only. Public beta still requires recorded distribution, clean Windows, signing and support acceptance.' };
}
if (require.main === module) {
  if (!process.argv[2]) throw new Error('Usage: node scripts/audit-beta-package.cjs <win-unpacked directory> [report.json]');
  audit(process.argv[2]).then(report => {
    if (process.argv[3]) fs.writeFileSync(path.resolve(process.argv[3]), JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report, null, 2));
    if (!report.ok) process.exitCode = 1;
  }).catch(error => { console.error(error.message); process.exitCode = 1; });
}
module.exports = { audit };
