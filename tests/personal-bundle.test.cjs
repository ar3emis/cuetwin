const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { encryptProfile, decryptProfile, containedFile, sha256, verifyVoice } = require('../electron/personalBundle.cjs');

test('portable profile authenticates its contents and does not contain the plaintext key', () => {
  const profile = { voiceId: 'sameek', elevenLabsKey: 'fixture-api-key', preferences: {} };
  const bundle = encryptProfile(profile);
  assert.deepEqual(decryptProfile(bundle), profile);
  assert.equal(JSON.stringify(bundle).includes(profile.elevenLabsKey), false);
  const bytes = Buffer.from(bundle.data, 'base64'); bytes[0] ^= 1;
  assert.throws(() => decryptProfile({ ...bundle, data: bytes.toString('base64') }));
});

test('voice transfer rejects escaping paths, missing dependencies and altered weights', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cuetwin-personal-voice-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  assert.throws(() => containedFile(root, '../other-voice'));
  assert.throws(() => containedFile(root, 'C:\\other-voice'));
  fs.writeFileSync(path.join(root, 'adapter.safetensors'), 'fixture-weights');
  fs.writeFileSync(path.join(root, 'qwen3.json'), JSON.stringify({ ref_wav: 'ref.wav', adapter: { weights: 'adapter.safetensors' } }));
  const files = { 'adapter.safetensors': await sha256(path.join(root, 'adapter.safetensors')) };
  await assert.rejects(verifyVoice(root, files));
  fs.writeFileSync(path.join(root, 'ref.wav'), 'fixture-reference');
  await verifyVoice(root, files);
  fs.writeFileSync(path.join(root, 'adapter.safetensors'), 'changed-weights');
  await assert.rejects(verifyVoice(root, files), /checksum/);
});
