/**
 * Signing in to an assistant CLI without a console window.
 *
 * A stand-in CLI plays the part: it prints an authorize URL, asks for a code on
 * stdin, and reports an account afterwards - the same shape the real Claude,
 * Cursor, Codex and Grok CLIs use.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const agentAuth = require('../electron/agentAuth.cjs');
const { whichSync } = require('../electron/agents.cjs');

const isWin = process.platform === 'win32';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cuetwin-auth-'));

const script = path.join(dir, 'fake-cli.js');
fs.writeFileSync(
  script,
  `const fs = require('fs');
const state = ${JSON.stringify(path.join(dir, 'signed-in.json')).replace(/\\\\/g, '\\\\\\\\')};
const mode = process.argv[2] || '';
if (mode === 'status') {
  const on = fs.existsSync(state);
  process.stdout.write(JSON.stringify({ isAuthenticated: on, email: on ? 'tester@example.com' : '', message: on ? 'ok' : 'Not logged in' }));
  process.exit(0);
}
process.stdout.write('Starting login process...\\n');
process.stdout.write('Open this link: https://example.test/authorize?challenge=abc\\n');
process.stdout.write('Paste code here if prompted > ');
let buf = '';
process.stdin.on('data', (d) => {
  buf += d.toString();
  if (!buf.includes('\\n')) return;
  if (buf.trim() === 'CODE-123') fs.writeFileSync(state, '{}');
  process.stdout.write('\\ndone\\n');
  process.exit(buf.trim() === 'CODE-123' ? 0 : 1);
});
`,
  'utf8',
);

const fakeCli = path.join(dir, 'fake-cli.cmd');
fs.writeFileSync(fakeCli, `@echo off\r\nnode "${script}" %*\r\n`, 'utf8');
const fakeSh = path.join(dir, 'fake-cli.sh');
fs.writeFileSync(fakeSh, `#!/bin/sh\nexec node "${script}" "$@"\n`, 'utf8');
if (!isWin) fs.chmodSync(fakeSh, 0o755);
const BIN = isWin ? fakeCli : fakeSh;

function collect() {
  const events = [];
  const opened = [];
  return { events, opened, onEvent: (e) => events.push(e), openUrl: (u) => opened.push(u) };
}

test('an account check reports who is signed in', async () => {
  const before = await agentAuth.authStatus('cursor', BIN);
  assert.equal(before.available, true);
  assert.equal(before.loggedIn, false, 'the stand-in starts signed out');
  assert.equal(before.ok, true, 'signed out is an answer, not a failure');
});

test('sign-in runs hidden, hands back the link, and takes the code in the app', async () => {
  const sink = collect();
  const done = new Promise((resolve) => {
    const onEvent = (event) => {
      sink.onEvent(event);
      if (event.phase === 'done' || event.phase === 'error') resolve(event);
    };
    agentAuth
      .startSignIn({ backend: 'cursor', binPath: BIN, onEvent, openUrl: sink.openUrl })
      .then((started) => {
        assert.equal(started.ok, true, started.error || '');
        const waitForPrompt = setInterval(() => {
          const prompt = sink.events.find((e) => e.phase === 'prompt');
          if (!prompt) return;
          clearInterval(waitForPrompt);
          agentAuth.submitSignIn(started.sessionId, 'CODE-123');
        }, 50);
      });
  });

  const final = await done;
  const url = sink.events.find((e) => e.phase === 'url');
  assert.ok(url, 'the authorize link is reported');
  assert.match(url.url, /^https:\/\/example\.test\/authorize/);
  assert.deepEqual(sink.opened, [url.url], 'CueTwin opens the link itself - no terminal does it');
  assert.ok(
    sink.events.some((e) => e.phase === 'prompt'),
    'the code prompt is surfaced instead of being typed into a console',
  );
  assert.equal(final.phase, 'done');
  assert.equal(final.loggedIn, true, 'the account is rechecked automatically');
  assert.equal(final.status.account, 'tester@example.com');
});

test('a cancelled sign-in stops the CLI and still reports back', async () => {
  // Start from signed out, so the final report is about this attempt.
  fs.rmSync(path.join(dir, 'signed-in.json'), { force: true });
  const sink = collect();
  const done = new Promise((resolve) => {
    const onEvent = (event) => {
      sink.onEvent(event);
      if (event.phase === 'url') setTimeout(() => agentAuth.cancelSignIn(event.sessionId), 100);
      if (event.phase === 'done' || event.phase === 'error') resolve(event);
    };
    void agentAuth.startSignIn({ backend: 'cursor', binPath: BIN, onEvent, openUrl: sink.openUrl });
  });
  const final = await done;
  assert.equal(final.loggedIn, false, 'cancelling does not claim a sign-in');
  assert.match(final.error, /did not finish/i);
});

test('an unknown assistant is refused rather than spawned', async () => {
  const res = await agentAuth.startSignIn({ backend: 'nope', onEvent() {}, openUrl() {} });
  assert.equal(res.ok, false);
  assert.match(res.error, /Unknown assistant/);
});

test('PATH lookup skips shims Windows cannot execute', { skip: !isWin }, async () => {
  // npm installs both `foo` (a POSIX shell script) and `foo.cmd`; spawning the
  // first fails as "not a valid Win32 application".
  const shimDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cuetwin-path-'));
  fs.writeFileSync(path.join(shimDir, 'cuetwinfake'), '#!/bin/sh\nexit 0\n');
  fs.writeFileSync(path.join(shimDir, 'cuetwinfake.cmd'), '@echo off\r\nexit /b 0\r\n');
  const oldPath = process.env.PATH;
  process.env.PATH = `${shimDir};${oldPath}`;
  try {
    const found = await whichSync('cuetwinfake');
    assert.ok(found, 'the fake is on PATH');
    assert.equal(path.extname(found).toLowerCase(), '.cmd');
  } finally {
    process.env.PATH = oldPath;
    fs.rmSync(shimDir, { recursive: true, force: true });
  }
});

process.on('exit', () => {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* temp dir */ }
});
