// In-app bug reporter: what goes public is redacted, the payload matches the
// relay contract, failures are queued, and the endpoint is configurable.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const br = require('../electron/bugReport.cjs');

const identity = { username: 'Alex', hostname: 'DESKTOP-2G4V9CG' };

test('redaction: profile paths, account/host names, emails and credentials', () => {
  const raw = [
    'ffmpeg C:\\Users\\Alex\\AppData\\Local\\CueTwin\\ffmpeg.exe',
    'json "C:\\\\Users\\\\Alex Doe\\\\Videos\\\\a.mp4" and C:/Users/Alex/Desktop/b.mov',
    'mac /Users/sam/Movies linux /home/sam/x',
    'from DESKTOP-2G4V9CG as alex, mail me at me.person+x@example.co.uk',
    'Authorization: Bearer ghp_abcdefghijklmnopqrstuvwxyz0123456789',
    'hf=hf_AbCdEfGhIjKlMnOpQrStUvWxYz123456 key sk-ant-api03-abcdefghijklmnop jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJlLXZhbHVl',
    'api_key=abcd1234efgh password: "hunter22" AKIAABCDEFGHIJKLMNOP xoxb-1234567890-abcdefghij',
    'random Zx9Qm2Lp8Rt4Vw7Ky3Nb6Hc1Jd5Fg0Sa token kept: 4f3c2b1a0e9d8c7b6a5f4e3d2c1b0a9f8e7d6c5b and CueTwinTimelineExportRenderer',
    '-----BEGIN RSA PRIVATE KEY-----\nMIIabc\n-----END RSA PRIVATE KEY-----',
  ].join('\n');
  const out = br.redact(raw, identity);
  for (const leak of ['Alex', 'alex', 'Doe', '/Users/sam', '/home/sam', 'DESKTOP-2G4V9CG', 'example.co.uk', 'ghp_', 'hf_AbC', 'sk-ant',
    'eyJhbGci', 'abcd1234efgh', 'hunter22', 'AKIAABCD', 'xoxb-', 'Zx9Qm2Lp8Rt4', 'MIIabc']) {
    assert.ok(!out.includes(leak), `${leak} leaked:\n${out}`);
  }
  assert.match(out, /C:\\Users\\<user>\\AppData\\Local\\CueTwin\\ffmpeg\.exe/);
  assert.match(out, /C:\/Users\/<user>\/Desktop\/b\.mov/);
  assert.match(out, /C:\\\\Users\\\\<user>\\\\Videos/);
  assert.ok(out.includes('4f3c2b1a0e9d8c7b6a5f4e3d2c1b0a9f8e7d6c5b'), 'plain hashes survive');
  assert.ok(out.includes('CueTwinTimelineExportRenderer'), 'identifiers survive');
});

const context = { identity, appVersion: '1.0.0', os: 'Windows 11 Pro (10.0.26100) x64', cpu: 'AMD Ryzen', gpu: 'NVIDIA RTX', ramGb: 63.94, installId: 'abcd1234-ef56' };

test('payload follows the relay contract and keeps the email private', () => {
  const p = br.buildPayload({ title: '  Export   stalls \n at 97% for C:\\Users\\Alex\\a.mp4 ', description: 'It hangs.', steps: '', contactEmail: 'me@example.com' }, context);
  assert.equal(p.title, 'Export stalls at 97% for C:\\Users\\<user>\\a.mp4');
  assert.equal(p.channel, 'beta');
  assert.equal(p.ramGb, 63.9);
  assert.equal(p.steps, undefined, 'empty optional fields are omitted');
  assert.equal(p.contactEmail, 'me@example.com');
  const preview = br.publicPreview(p);
  assert.equal(preview.title, `[Beta] ${p.title}`);
  assert.ok(!JSON.stringify(preview).includes('me@example.com'), 'the email is never in the public preview');
  assert.match(preview.body, /\| Install ID \| abcd1234 \|/);
  assert.throws(() => br.buildPayload({ title: '', description: 'x' }, context), /title/);
  assert.equal(br.buildPayload({ title: 't', description: 'd', contactEmail: 'not an email' }, context).contactEmail, undefined);
});

test('endpoint: configurable base URL, full-URL override for a local dry run, https only', () => {
  assert.equal(br.endpointFor({}, {}), 'https://cuetwin.netlify.app/api/bug-report');
  assert.equal(br.endpointFor({ bugReportBaseUrl: 'https://cuetwin.com/' }, {}), 'https://cuetwin.com/api/bug-report');
  assert.equal(br.endpointFor({}, { CUETWIN_BUG_REPORT_URL: 'http://127.0.0.1:8899/api/bug-report' }), 'http://127.0.0.1:8899/api/bug-report');
  assert.throws(() => br.endpointFor({ bugReportBaseUrl: 'http://cuetwin.com' }, {}), /HTTPS/);
});

test('send: success, rate limit, not configured and offline', async () => {
  const reply = (status, body, headers = {}) => async () => ({ status, ok: status >= 200 && status < 300, json: async () => body, headers: new Map(Object.entries(headers)) });
  let r = await br.sendPayload({}, { endpoint: 'https://x/api', fetchImpl: reply(200, { ok: true, issueNumber: 42, issueUrl: 'https://github.com/ar3emis/cuetwin/issues/42' }) });
  assert.deepEqual([r.ok, r.issueNumber], [true, 42]);
  r = await br.sendPayload({}, { endpoint: 'https://x/api', fetchImpl: reply(429, { ok: false, error: 'Too many' }, { 'retry-after': '1200' }) });
  assert.deepEqual([r.ok, r.retryable, r.retryAfter], [false, true, 1200]);
  assert.match(r.error, /20 min/);
  r = await br.sendPayload({}, { endpoint: 'https://x/api', fetchImpl: reply(503, { ok: false, error: 'Bug reporting is not configured' }) });
  assert.deepEqual([r.ok, r.retryable], [false, true]);
  r = await br.sendPayload({}, { endpoint: 'https://x/api', fetchImpl: reply(400, { ok: false, error: 'title is required' }) });
  assert.deepEqual([r.ok, r.retryable, r.error], [false, false, 'title is required']);
  r = await br.sendPayload({}, { endpoint: 'https://x/api', fetchImpl: async () => { throw new Error('ENOTFOUND'); } });
  assert.deepEqual([r.ok, r.retryable, r.status], [false, true, 0]);
});

test('logs: newest files first, redacted, capped at 64 KB of UTF-8', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ct-bug-'));
  try {
    const line = (i) => `${i} export ok C:\\Users\\Alex\\Videos\\clip-${i}.mp4 é\n`;
    fs.writeFileSync(path.join(dir, 'export-jobs.log'), Array.from({ length: 6000 }, (_, i) => line(i)).join(''));
    fs.writeFileSync(path.join(dir, 'voice-jobs.log'), 'voice ready token=abcdef123456\n');
    fs.mkdirSync(path.join(dir, 'logs'));
    fs.writeFileSync(path.join(dir, 'logs', 'agent.jsonl'), 'private chat');
    const files = br.logFiles(dir);
    assert.ok(files.every((f) => !/agent\.jsonl/.test(f.file)), 'conversation logs are never included');
    const tail = br.collectLogTail(files, identity);
    assert.ok(Buffer.byteLength(tail, 'utf8') <= br.LOG_TAIL_BYTES);
    assert.ok(tail.includes('5999 export ok'), 'keeps the newest lines');
    assert.ok(!tail.includes('Alex') && !tail.includes('abcdef123456'));
    assert.match(tail, /===== voice-jobs\.log =====/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('install id is random, stable and valid for the relay; queue round-trips', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ct-bug-'));
  try {
    const a = br.installId(dir);
    assert.match(a, /^[A-Za-z0-9_-]{8,128}$/);
    assert.equal(br.installId(dir), a);
    br.queueSave(dir, { id: '11111111-2222', queuedAt: '2026-09-25T00:00:00Z', title: 't', payload: { title: 't' } });
    assert.equal(br.queueList(dir).length, 1);
    br.queueRemove(dir, '11111111-2222');
    assert.equal(br.queueList(dir).length, 0);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
