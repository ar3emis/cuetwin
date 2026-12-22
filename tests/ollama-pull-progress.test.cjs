/**
 * Readable Ollama pull progress + install-button UX.
 * Run: node --test tests/ollama-pull-progress.test.cjs
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const test = require('node:test');

const root = path.join(__dirname, '..');
const pull = require(path.join(root, 'electron/ollamaPull.cjs'));
const picker = fs.readFileSync(path.join(root, 'src/components/ModelPicker.tsx'), 'utf8');
const app = fs.readFileSync(path.join(root, 'src/App.tsx'), 'utf8');

test('strips ANSI garbage from ollama TTY progress', () => {
  const raw =
    '\u001b[?25l\u001b[Kpulling dec52a44569a: 0% \u2595\u2588\u2591\u258F 17 MB/6.6 GB  2.1 MB/s  52m\u001b[K\u001b[?25h';
  const out = pull.formatCliProgress(raw);
  assert.equal(out, 'Downloading 17 MB / 6.6 GB (0%)');
  assert.ok(!out.includes('[K'));
  assert.ok(!out.includes('?25'));
  assert.ok(!out.includes('\u001b'));
});

test('strips leftover CSI when ESC was already dropped', () => {
  const out = pull.formatCliProgress('pulling dec52a44569a: 0%  ||  17 MB/6.6 GB [K[?25h[?25l');
  assert.equal(out, 'Downloading 17 MB / 6.6 GB (0%)');
});

test('formats HTTP pull events without hashes', () => {
  const downloading = pull.formatHttpEvent({
    status: 'pulling sha256:dec52a44569a',
    digest: 'sha256:dec52a44569a',
    total: 6.6 * 1024 * 1024 * 1024,
    completed: 17 * 1024 * 1024,
  });
  assert.match(downloading.message, /Downloading /);
  assert.match(downloading.message, /\(\d+%\)/);
  assert.ok(!downloading.message.includes('dec52'));
  assert.equal(pull.formatHttpEvent({ status: 'pulling manifest' }).message, 'Fetching model info…');
  assert.equal(pull.formatHttpEvent({ status: 'success' }).message, 'Install complete');
});

test('progressFromCliChunk uses the last CR-updated line', () => {
  const chunk = 'pulling manifest\rpulling abc: 40% 1.2 GB/3.0 GB\r';
  assert.equal(pull.progressFromCliChunk(chunk), 'Downloading 1.2 GB / 3.0 GB (40%)');
});

test('model picker shows install before recheck and does not popup', () => {
  assert.ok(!picker.includes('window.confirm'), 'ModelPicker must not use a confirm popup');
  const installAt = picker.search(/className="mp-recheck mp-install"[\s\S]*?>\s*install\s*</);
  const recheckAt = picker.search(/title="Re-detect[\s\S]*?>\s*recheck\s*</);
  assert.ok(installAt >= 0 && recheckAt > installAt, 'install button must come before recheck');
  assert.ok(picker.includes('className="mp-recheck mp-install"'), 'install is a distinct button before recheck');
  assert.ok(!picker.includes('ensureLocalModelInstalled'), 'selecting a model must not auto-start install');
  assert.ok(picker.includes('void startInstall(settings.model)'), 'install starts only from the button');
  assert.ok(!app.includes('Download it with Ollama now?'), 'Settings must not popup to install');
  assert.ok(app.includes('installSettingsModel(aiForm.model)'), 'Settings has an install button');
});
