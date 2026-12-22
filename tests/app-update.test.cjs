const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pendingDir, readStatus, copyFileProgress, createAppUpdate } = require('../electron/appUpdate.cjs');

function mockUpdates(userData, packaged) {
  return createAppUpdate({
    app: { isPackaged: packaged, getPath: () => userData },
    BrowserWindow: { getAllWindows: () => [] },
    isDev: !packaged,
  });
}

test('pending update is ignored until manifest and payload exist', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cuetwin-update-'));
  assert.equal(readStatus(root, true).ready, false);
  const dir = pendingDir(root);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({
    id: 'voice-studio-ui',
    title: 'Voice Studio design update',
    notes: 'Studio controls',
  }));
  assert.equal(readStatus(root, true).ready, false);
  fs.writeFileSync(path.join(dir, 'app.asar'), 'asar');
  const status = readStatus(root, true);
  assert.equal(status.ready, true);
  assert.equal(status.update.id, 'voice-studio-ui');
  fs.writeFileSync(path.join(dir, 'applied.json'), JSON.stringify({ id: 'voice-studio-ui' }));
  assert.equal(readStatus(root, true).ready, false);
});

test('staged updates notify without closing or relaunching CueTwin', () => {
  const src = fs.readFileSync(path.join(__dirname, '../electron/appUpdate.cjs'), 'utf8');
  assert.match(src, /windowsHide:\s*true/);
  assert.match(src, /--cuetwin-update-apply/);
  assert.match(src, /externalPrompt: !!packaged/);
  assert.doesNotMatch(src, /label:\s*['"]Closing CueTwin/);
  assert.match(src, /Never wait on PowerShell/);
  const banner = fs.readFileSync(path.join(__dirname, '../src/components/AppUpdateBanner.tsx'), 'utf8');
  assert.match(banner, /status\?\.ready/);
  assert.match(banner, /openToken/);
  assert.match(src, /function checkAndPrompt/);
  assert.match(src, /spawnPromptIfReady\(\{ force: true \}\)/);
  const main = fs.readFileSync(path.join(__dirname, '../electron/main.cjs'), 'utf8');
  assert.match(main, /Check for Updates/);
  assert.match(main, /updates\.check(?:AndPrompt|Now)\(\)/);
  assert.match(main, /CueTwin is up to date/);
  assert.match(main, /app:checkForUpdate/);
  const apply = fs.readFileSync(path.join(__dirname, '../electron/applyPendingUpdate.ps1'), 'utf8');
  assert.match(apply, /tasklist\.exe/);
  assert.doesNotMatch(apply, /Get-CimInstance/);
  assert.match(apply, /OnExit/);
  assert.doesNotMatch(apply, /taskkill\.exe/);
  assert.match(apply, /\$Mode -ne 'Restart'/);
  assert.match(apply, /Start-Process -FilePath \$Exe/);
  assert.match(banner, /Install update &amp; restart|Install update & restart/);
  assert.match(main, /updates\.requestRestart\(\)/);
  assert.doesNotMatch(src, /app\.exit\(|installAndRelaunch/);
});

test('Help check for updates is up to date when nothing is staged', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cuetwin-check-'));
  const result = mockUpdates(root, true).checkAndPrompt();
  assert.equal(result.ready, false);
  assert.match(result.message, /up to date/i);
});

test('Help check for updates can recover a pending build without spawning in dev', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cuetwin-check-ready-'));
  const dir = pendingDir(root);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({
    id: 'help-check',
    title: 'Help check',
    notes: 'Recover from Later',
  }));
  fs.writeFileSync(path.join(dir, 'app.asar'), 'asar');
  const result = mockUpdates(root, false).checkAndPrompt();
  assert.equal(result.ready, true);
  assert.equal(result.inApp, true);
  assert.equal(result.update.id, 'help-check');
});

test('copy reports progress while writing the payload', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cuetwin-copy-'));
  const src = path.join(root, 'src.bin');
  const dest = path.join(root, 'dest.bin');
  fs.writeFileSync(src, Buffer.alloc(64 * 1024, 7));
  const ratios = [];
  await copyFileProgress(src, dest, (ratio) => ratios.push(ratio));
  assert.equal(fs.readFileSync(dest).equals(fs.readFileSync(src)), true);
  assert.ok(ratios.length > 0);
  assert.equal(ratios[ratios.length - 1], 1);
});
