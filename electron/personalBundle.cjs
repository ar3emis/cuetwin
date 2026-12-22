const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

function encryptProfile(profile) {
  const key = crypto.randomBytes(32);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const bytes = Buffer.concat([cipher.update(JSON.stringify(profile), 'utf8'), cipher.final()]);
  return { version: 1, key: key.toString('base64'), iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'), data: bytes.toString('base64') };
}

function decryptProfile(bundle) {
  if (bundle.version !== 1) throw new Error('Unsupported personal setup bundle.');
  const decipher = crypto.createDecipheriv('aes-256-gcm', Buffer.from(bundle.key, 'base64'), Buffer.from(bundle.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(bundle.tag, 'base64'));
  const profile = JSON.parse(Buffer.concat([decipher.update(Buffer.from(bundle.data, 'base64')), decipher.final()]).toString('utf8'));
  if (!profile.elevenLabsKey || profile.voiceId !== 'sameek') throw new Error('Personal setup profile is incomplete.');
  return profile;
}

function containedFile(root, relative) {
  const file = path.resolve(root, relative);
  const rel = path.relative(path.resolve(root), file);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('Personal voice file escapes its folder.');
  return file;
}

async function sha256(file) {
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

async function verifyVoice(root, files) {
  for (const [relative, expected] of Object.entries(files)) {
    if (await sha256(containedFile(root, relative)) !== expected) throw new Error(`Personal voice checksum failed: ${relative}`);
  }
  const profile = JSON.parse(fs.readFileSync(path.join(root, 'qwen3.json'), 'utf8'));
  for (const relative of [profile.ref_wav, profile.expression_ref_wav, profile.adapter?.weights, profile.adapter?.speaker].filter(Boolean)) {
    if (!fs.statSync(containedFile(root, relative)).size) throw new Error('Personal trained voice is incomplete.');
  }
}

function powershellEnv() {
  return { ...process.env, PSModulePath: path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'Modules') };
}

module.exports = { encryptProfile, decryptProfile, containedFile, sha256, verifyVoice, powershellEnv };
