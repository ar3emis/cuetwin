// Assemble unsigned Mac preview ZIPs on Windows without changing the installed app.
// Run npm run build first. Requires the existing @electron/get, @electron/asar and Python 3.
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { downloadArtifact } = require('@electron/get');
const asar = require('@electron/asar');

async function main() {
  const root = path.resolve(__dirname, '..');
  const pkg = require('../package.json');
  const version = require('electron/package.json').version;
  const output = path.join(root, 'release', 'mac-preview');
  fs.mkdirSync(output, { recursive: true });
  const stage = fs.mkdtempSync(path.join(output, 'stage-'));
  for (const folder of ['dist', 'electron', 'assets']) {
    fs.cpSync(path.join(root, folder), path.join(stage, folder), {
      recursive: true, filter: file => !/\.bak|afterPack\.cjs$|make-ico\.cjs$/.test(file),
    });
  }
  fs.writeFileSync(path.join(stage, 'package.json'), JSON.stringify({
    name: pkg.name, productName: pkg.productName, version: pkg.version,
    description: pkg.description, author: pkg.author, main: 'electron/mac-preview.cjs',
  }, null, 2));
  // Finder does not inherit the shell's Homebrew PATH.
  fs.writeFileSync(path.join(stage, 'electron', 'mac-preview.cjs'),
    "process.env.PATH = ['/opt/homebrew/bin', '/usr/local/bin', process.env.PATH || '/usr/bin:/bin:/usr/sbin:/sbin'].join(':');\nrequire('./main.cjs');\n");
  const appAsar = path.join(output, 'app.asar');
  await asar.createPackage(stage, appAsar);
  const entries = asar.listPackage(appAsar);
  for (const file of ['dist/index.html', 'electron/main.cjs', 'electron/mac-preview.cjs']) {
    asar.extractFile(appAsar, file);
  }
  if (entries.some(file => /\.bak|VoiceSamples|\.env/.test(file))) throw new Error('Unexpected private/backup files');
  const downloads = await Promise.all(['arm64', 'x64'].map(async arch => {
    console.log(`Downloading verified Electron ${version} for ${arch}`);
    const file = await downloadArtifact({ version, platform: 'darwin', arch, artifactName: 'electron' });
    return { arch, file };
  }));
  for (const { arch, file } of downloads) {
    const result = spawnSync('python', [path.join(__dirname, 'package-mac-preview.py'),
      file, appAsar, output, pkg.version, arch, path.join(root, 'assets', 'icon.png')], { stdio: 'inherit' });
    if (result.status !== 0) throw new Error(`Mac ${arch} ZIP failed`);
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
