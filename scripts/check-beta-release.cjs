const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const REVIEW_KEYS = ['thirdPartyDistributionReviewed', 'cleanWindowsCpuTested', 'cleanWindowsGpuTested',
  'signedInstallerTested', 'betaSupportReady'];
const VOICE_FILES = ['qwen3_service.py', 'qwen_adapter.py', 'design_voice.py', 'requirements-backend.txt',
  'requirements-qwen.txt', 'backend/server.py', 'backend/qwen_languages.py', 'backend/cuetwin_authorization.py',
  'wheels/webrtcvad-2.0.10-cp311-cp311-win_amd64.whl', 'wheels/LICENSE-webrtcvad.txt'];
// Components whose licences must be acknowledged in the shipped notices file.
const NOTICE_TERMS = ['Electron', 'Remotion', 'FFmpeg', 'GPL', 'llama.cpp', 'Qwen', 'Apache License 2.0',
  'faster-whisper', 'CTranslate2', 'Whisper', 'webrtcvad'];
const PRIVATE_PATH = /(^|\/)(?:voices|recordings|output|logs|__pycache__|\.git|venv|qwenvenv)(\/|$)|\.bak|\.pyc$|(^|\/)\.env(?:\.|$)|(?:^|\/)\.cuetwin-auth-key$|(?:^|\/)(?:runtime|license|data-root)\.json$/i;

function readJson(file, blockers) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch { blockers.push(`Missing or invalid ${file}`); return {}; }
}
function reviewBlockers(record, root, keys = REVIEW_KEYS) {
  return keys.flatMap(key => {
    if (record[key] !== true) return [`${key}: not verified`];
    const evidence = record.evidence?.[key];
    if (typeof evidence !== 'string' || !evidence.trim()) return [`${key}: evidence file required`];
    try {
      if (fs.statSync(path.resolve(root, evidence)).isFile() && fs.statSync(path.resolve(root, evidence)).size > 0) return [];
    } catch { /* An unchecked claim is not release evidence. */ }
    return [`${key}: evidence file missing or empty`];
  });
}
function noticeBlockers(file) {
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch { return [`Third-party notices missing: ${file}`]; }
  return NOTICE_TERMS.filter(term => !text.includes(term)).map(term => `Third-party notices do not mention ${term}`);
}
function listFiles(root, prefix = '') {
  if (!fs.existsSync(root)) return [];
  return fs.readdirSync(root, { withFileTypes: true }).flatMap(entry => {
    const relative = prefix + entry.name;
    if (entry.isSymbolicLink()) throw new Error(`Payload symlink refused: ${relative}`);
    return entry.isDirectory() ? listFiles(path.join(root, entry.name), `${relative}/`) : [relative];
  });
}
function checkVoicePayload(root) {
  const blockers = [];
  for (const file of VOICE_FILES) {
    try { if (fs.statSync(path.join(root, file)).size > 0) continue; } catch {}
    blockers.push(`Voice payload missing ${file}`);
  }
  const manifest = readJson(path.join(root, 'manifest.json'), blockers);
  for (const file of VOICE_FILES) {
    try {
      const hash = crypto.createHash('sha256').update(fs.readFileSync(path.join(root, file))).digest('hex');
      if (manifest.files?.[file] !== hash) blockers.push(`Voice payload checksum missing/mismatched: ${file}`);
    } catch { /* Missing required files were reported above. */ }
  }
  for (const [file, expected] of Object.entries(manifest.files || {})) {
    if (PRIVATE_PATH.test(file) || file.includes('..') || path.isAbsolute(file)) {
      blockers.push(`Unsafe voice manifest entry: ${file}`);
      continue;
    }
    try {
      const hash = crypto.createHash('sha256').update(fs.readFileSync(path.join(root, file))).digest('hex');
      if (hash !== expected) blockers.push(`Voice payload checksum mismatched: ${file}`);
    } catch { blockers.push(`Voice manifest file missing: ${file}`); }
  }
  return blockers;
}
async function checkRelease({ root = path.resolve(__dirname, '..'), reviews = true } = {}) {
  const blockers = [];
  const pkg = readJson(path.join(root, 'package.json'), blockers);
  const config = readJson(path.join(root, 'electron/commerce.config.json'), blockers);
  const record = readJson(path.join(root, 'beta-release.json'), blockers);
  if (!['beta', 'commercial'].includes(config.mode)) blockers.push('Commerce mode must enforce the free tier (beta or commercial), never internal preview');
  if (record.version !== pkg.version) blockers.push('Beta evidence version does not match package version');
  if (reviews) blockers.push(...reviewBlockers(record, root));
  blockers.push(...checkVoicePayload(path.join(root, 'voice-runtime')));
  const mediaRoot = path.join(root, 'bundled-ffmpeg');
  const media = readJson(path.join(mediaRoot, 'manifest.json'), blockers);
  for (const file of ['ffmpeg.exe', 'ffprobe.exe']) {
    try {
      const digest = crypto.createHash('sha256').update(fs.readFileSync(path.join(mediaRoot, file))).digest('hex');
      if (media.sha256?.[file] !== digest) blockers.push(`${file}: recorded SHA-256 missing or mismatched`);
    } catch { blockers.push(`Bundled ${file} missing; clean PCs cannot rely on developer PATH`); }
  }
  if (!media.sourceUrl || !media.license || !media.configure) blockers.push('FFmpeg distribution metadata needs sourceUrl, license, and configure');
  if (!listFiles(mediaRoot).some(file => /^(?:LICENSE|COPYING)/i.test(file))) blockers.push('Bundled FFmpeg license notice missing');
  blockers.push(...noticeBlockers(path.join(root, 'assets/THIRD-PARTY-NOTICES.txt')));
  if (!(pkg.build?.extraResources || []).some(entry => entry?.to === 'THIRD-PARTY-NOTICES.txt')) {
    blockers.push('Installer must copy assets/THIRD-PARTY-NOTICES.txt to resources/');
  }
  const spec = readJson(path.join(root, 'electron/builtin-model.json'), blockers);
  const aiRoot = path.join(root, 'bundled-ai');
  for (const file of ['LICENSE-runtime.txt', ...(spec.models || []).map(model => model.licenseFile)]) {
    if (!fs.existsSync(path.join(aiRoot, file))) blockers.push(`Bundled AI license missing: ${file}`);
  }
  // The installer ships the engine only; the model weights download on first
  // run from pinned Hugging Face revisions (electron/modelStore.cjs).
  try { await require(path.join(root, 'electron/builtinRuntime.cjs')).verifyRuntime(aiRoot); }
  catch (error) { blockers.push(`Bundled AI engine integrity: ${error.message}`); }
  for (const model of spec.models || []) {
    if (!/^https:\/\/huggingface\.co\/[^/]+\/[^/]+\/resolve\/[0-9a-f]{40}\//.test(model.modelUrl || '') || !/^[0-9a-f]{64}$/.test(model.modelSha256 || '')) {
      blockers.push(`Model ${model.modelFile}: download URL must be pinned to a Hugging Face revision with a SHA-256`);
    }
  }
  return { version: pkg.version, channel: 'beta', checkedAt: new Date().toISOString(), ok: !blockers.length, blockers };
}
async function main() {
  const report = await checkRelease({ reviews: !process.argv.includes('--payload-only') });
  const idx = process.argv.indexOf('--report');
  if (idx >= 0) {
    if (!process.argv[idx + 1]) throw new Error('--report requires an output filename');
    const output = path.resolve(process.argv[idx + 1]);
    fs.mkdirSync(path.dirname(output), { recursive: true });
    fs.writeFileSync(output, JSON.stringify(report, null, 2));
  }
  console.log(report.ok ? 'Beta release checks passed.' : `Beta release blocked:\n- ${report.blockers.join('\n- ')}`);
  if (!report.ok) process.exitCode = 1;
}
if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });
module.exports = { checkRelease, reviewBlockers, checkVoicePayload, noticeBlockers, listFiles, PRIVATE_PATH, NOTICE_TERMS };
