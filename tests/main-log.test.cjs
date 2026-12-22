const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const mainLog = require('../electron/mainLog.cjs');
const bug = require('../electron/bugReport.cjs');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'mainlog-'));

test('rotates past maxBytes and keeps N old files', () => {
  const dir = tmp();
  const log = mainLog.createMainLog({ dir, maxBytes: 200, keep: 2 });
  for (let i = 0; i < 30; i++) { log.write('info', [`line ${i} ${'x'.repeat(40)}`]); log.flushSync(); }
  const names = fs.readdirSync(dir).sort();
  assert.deepEqual(names, ['main.log', 'main.log.1', 'main.log.2']);
  assert.ok(fs.statSync(path.join(dir, 'main.log')).size <= 200 + 120);
  assert.match(fs.readFileSync(path.join(dir, 'main.log'), 'utf8'), /line 29/);
});

test('install mirrors console, logs rejections/exceptions and renderer errors', async () => {
  const dir = tmp();
  mainLog._resetForTests();
  const printed = [];
  const fakeConsole = { log: (...a) => printed.push(a.join(' ')), info() {}, warn() {}, error: (...a) => printed.push(a.join(' ')), debug() {} };
  const proc = new EventEmitter(); proc.pid = 42;
  const app = new EventEmitter(); app.getVersion = () => '1.2.3';
  const log = mainLog.install({ dir, app, console: fakeConsole, proc, flushMs: 5 });
  fakeConsole.log('hello', { a: 1 });
  fakeConsole.error(new Error('boom'));
  proc.emit('unhandledRejection', new Error('lost promise'));
  proc.emit('uncaughtExceptionMonitor', new Error('fatal'), 'uncaughtException');
  app.emit('child-process-gone', {}, { type: 'GPU', reason: 'crashed', exitCode: 3 });
  const wc = new EventEmitter();
  mainLog.attachRendererConsole(wc, 'renderer', { perMinute: 2 });
  wc.emit('console-message', { level: 'error', message: 'Uncaught TypeError: x', lineNumber: 7, sourceId: 'file:///C:/app/dist/index.js' });
  wc.emit('console-message', {}, 1, 'info noise', 1, 'x.js'); // legacy info: ignored
  wc.emit('console-message', {}, 2, 'legacy warning', 3, 'y.js');
  wc.emit('console-message', { level: 'error', message: 'over the limit' });
  log.flushSync();
  const text = fs.readFileSync(path.join(dir, 'main.log'), 'utf8');
  assert.deepEqual(printed.slice(0, 1), ['hello [object Object]']);
  for (const want of [/main log started pid=42 version=1\.2\.3/, /INFO  hello \{ a: 1 \}/, /ERROR Error: boom/, /\[unhandledRejection\] Error: lost promise/,
    /\[uncaughtException:uncaughtException\] Error: fatal/, /\[child-process-gone\] GPU crashed 3/, /\[renderer\] Uncaught TypeError: x \(index\.js:7\)/, /WARN  \[renderer\] legacy warning/]) {
    assert.match(text, want);
  }
  assert.doesNotMatch(text, /info noise/);
  assert.doesNotMatch(text, /over the limit/);
  mainLog._resetForTests();
});

test('bug reporter picks up main.log and app-health.log', () => {
  const userData = tmp();
  fs.mkdirSync(path.join(userData, 'logs'));
  fs.writeFileSync(path.join(userData, 'logs', 'main.log'), 'x C:\\Users\\Alex\\secret token=abcd1234\n');
  fs.writeFileSync(path.join(userData, 'logs', 'app-health.log'), 'editor ready\n');
  const src = fs.readFileSync(path.join(__dirname, '../electron/bugReport.cjs'), 'utf8');
  assert.match(src, /'logs', 'main\.log'/);
  assert.match(src, /'logs', 'app-health\.log'/);
  const redacted = bug.redact(fs.readFileSync(path.join(userData, 'logs', 'main.log'), 'utf8'), { username: 'Alex' });
  assert.doesNotMatch(redacted, /Alex|abcd1234/);
});
