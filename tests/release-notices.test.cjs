const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { noticeBlockers, NOTICE_TERMS } = require('../scripts/check-beta-release.cjs');

const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8'));
const notices = 'assets/THIRD-PARTY-NOTICES.txt';

test('shipped third-party notices acknowledge every bundled or downloaded component', () => {
  assert.deepEqual(noticeBlockers(notices), []);
  const text = fs.readFileSync(notices, 'utf8');
  for (const term of ['MIT', 'Apache License 2.0', 'GPL v3', 'LICENSE-runtime.txt', 'LICENSE-webrtcvad.txt', 'resources/ffmpeg/LICENSE']) {
    assert.ok(text.includes(term), `notices mention ${term}`);
  }
  assert.ok(NOTICE_TERMS.length >= 10);
});

test('a notices file missing a component is a release blocker', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ct-notices-'));
  const file = path.join(dir, 'N.txt');
  fs.writeFileSync(file, 'Electron Remotion FFmpeg GPL llama.cpp Qwen Apache License 2.0 CTranslate2 Whisper webrtcvad');
  assert.deepEqual(noticeBlockers(file), ['Third-party notices do not mention faster-whisper']);
  assert.match(noticeBlockers(path.join(dir, 'missing.txt'))[0], /missing/);
});

test('installer copies the notices next to the app and inside the asar', () => {
  const extra = pkg.build.extraResources.find(entry => entry.to === 'THIRD-PARTY-NOTICES.txt');
  assert.equal(extra?.from, notices);
  assert.ok(pkg.build.files.includes('assets/**/*'));
  const record = JSON.parse(fs.existsSync('beta-release.json') ? fs.readFileSync('beta-release.json', 'utf8') : '{}');
  if (record.version) assert.equal(record.version, pkg.version, 'beta-release.json version tracks package.json');
});
