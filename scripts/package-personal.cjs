const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { build, Platform } = require('electron-builder');
const { decryptProfile, powershellEnv } = require('../electron/personalBundle.cjs');
const root = path.resolve(__dirname, '..');

async function main() {
  const stage = path.join(root, 'release', 'personal', 'payload');
  fs.mkdirSync(stage, { recursive: true });
  const python = path.join(stage, 'python-3.11.9-amd64.exe');
  if (!fs.existsSync(python)) {
    const response = await fetch('https://www.python.org/ftp/python/3.11.9/python-3.11.9-amd64.exe', { signal: AbortSignal.timeout(120000) });
    if (!response.ok) throw new Error(`Python download failed: ${response.status}`);
    await pipeline(Readable.fromWeb(response.body), fs.createWriteStream(python + '.part'));
    fs.renameSync(python + '.part', python);
  }
  // Validate the official signer before adding the Python executable.
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    `$s = Get-AuthenticodeSignature -LiteralPath '${python.replace(/'/g, "''")}'; if ($s.Status -ne 'Valid' -or $s.SignerCertificate.Subject -notmatch 'Python Software Foundation') { throw 'Python installer signature is invalid' }`], { windowsHide: true, env: powershellEnv() });
  if (!process.argv.includes('--reuse-profile')) {
    const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
    execFileSync(require('electron'), [path.join(__dirname, 'export-personal-profile.cjs'), stage],
      { cwd: root, env, stdio: 'inherit', windowsHide: true, timeout: 180000 });
  }
  decryptProfile(JSON.parse(fs.readFileSync(path.join(stage, 'profile.bundle.json'), 'utf8')));
  if (!process.argv.includes('--skip-build')) {
    execFileSync(process.execPath, [path.join(root, 'node_modules/typescript/bin/tsc'), '--noEmit'], { cwd: root, stdio: 'inherit' });
    execFileSync(process.execPath, [path.join(root, 'node_modules/vite/bin/vite.js'), 'build'], { cwd: root, stdio: 'inherit' });
  }
  await build({ targets: Platform.WINDOWS.createTarget('nsis'), config: {
    // electron-builder merges this with package.json; resource arrays append.
    directories: { output: 'release/personal' },
    publish: null,
    extraResources: [{ from: stage, to: 'personal-setup', filter: ['sameek.zip', 'profile.bundle.json', 'python-3.11.9-amd64.exe'] }],
    nsis: { artifactName: 'CueTwin-Personal-Setup-x64.exe', runAfterFinish: false,
      include: path.join(__dirname, 'personal-installer.nsh') },
  } });
  console.log('Personal installer ready. Contains your credentials; upload only to your private repository.');
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
