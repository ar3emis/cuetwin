const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { reviewBlockers, checkVoicePayload, PRIVATE_PATH } = require('../scripts/check-beta-release.cjs');

test('public release claims need recorded evidence, not only checkboxes', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cuetwin-release-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  assert.equal(reviewBlockers({ signed: false }, root, ['signed']).length, 1);
  assert.equal(reviewBlockers({ signed: true }, root, ['signed']).length, 1);
  assert.equal(reviewBlockers({ signed: true, evidence: { signed: 'missing.txt' } }, root, ['signed']).length, 1);
  fs.writeFileSync(path.join(root, 'signed.txt'), 'Verified artifact SHA-256, signer and timestamp.');
  assert.deepEqual(reviewBlockers({ signed: true, evidence: { signed: 'signed.txt' } }, root, ['signed']), []);
});
test('voice payload cannot be a server-only snapshot', () => {
  assert.ok(checkVoicePayload(path.join(os.tmpdir(), 'cuetwin-no-such-payload')).some(error => error.includes('requirements-qwen.txt')));
});
test('private profiles, credentials, backups and caches are refused', () => {
  for (const name of ['voices/me/reference.wav', 'backend/venv/Scripts/python.exe', '.env', '.env.production',
    'backend/server.py.bak-before-ship', 'backend/__pycache__/x.pyc', 'runtime.json', 'license.json', 'backend/.cuetwin-auth-key']) assert.ok(PRIVATE_PATH.test(name), name);
  for (const name of ['backend/voices.py', 'qwen_adapter.py', 'requirements-qwen.txt']) assert.ok(!PRIVATE_PATH.test(name), name);
});
