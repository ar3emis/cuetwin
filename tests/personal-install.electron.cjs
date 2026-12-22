const { app, safeStorage } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { decryptProfile, verifyVoice } = require('../electron/personalBundle.cjs');
const payload = path.resolve(process.argv[2]);
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cuetwin-personal-install-'));
process.env.CUETWIN_USER_DATA = profile;
process.env.CUETWIN_DATA_ROOT = profile;
app.setName('CueTwin');
app.setPath('userData', profile);
app.disableHardwareAcceleration();
app.whenReady().then(async () => {
  const owner = decryptProfile(JSON.parse(fs.readFileSync(path.join(payload, 'profile.bundle.json'), 'utf8')));
  const { install } = require('../electron/personalInstaller.cjs');
  const result = await install({ app, safeStorage, payload, verifyOnly: true });
  assert.equal(safeStorage.decryptString(fs.readFileSync(path.join(profile, 'elevenlabs-key.bin'))), owner.elevenLabsKey);
  await verifyVoice(path.join(result.voiceRoot, 'voices', 'sameek'), owner.voiceFiles);
  const qwen = JSON.parse(fs.readFileSync(path.join(result.voiceRoot, 'voices', 'sameek', 'qwen3.json')));
  assert.equal(path.isAbsolute(qwen.ref_wav), false);
  assert.equal(path.isAbsolute(qwen.ref_source), false);
  const edited = path.join(result.voiceRoot, 'voices', 'sameek', 'personal-edit.txt');
  fs.writeFileSync(edited, 'preserve edits');
  await install({ app, safeStorage, payload, verifyOnly: true });
  assert.equal(fs.readFileSync(edited, 'utf8'), 'preserve edits');
  const usage = await require('../electron/elevenLabs.cjs').subscription();
  assert.ok(usage.tier);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(profile, 'personal-preferences.json'))), owner.preferences);
  console.log(JSON.stringify({ ok: true, profile, migratedSecureKey: true, elevenLabsAccountVerified: true,
    voiceVersion: result.voiceVersion, trainedVoiceChecksumsVerified: true, reinstallationPreservesEdits: true,
    runtimeDownloadTested: false }));
  app.exit(0);
}).catch(error => { console.error(error.stack || error.message); app.exit(1); });
