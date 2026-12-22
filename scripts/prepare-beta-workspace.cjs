// Isolated builds never install or prune dependencies in the active workspace.
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const dest = path.join(root, 'scratch', 'beta-build-workspace');

function copyTree(source, output, keep = () => true) {
  if (!fs.existsSync(source)) return;
  fs.mkdirSync(output, { recursive: true });
  for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) throw new Error(`Source symlink refused: ${path.join(source, entry.name)}`);
    if (!keep(entry.name, entry.isDirectory())) continue;
    const from = path.join(source, entry.name);
    const to = path.join(output, entry.name);
    if (entry.isDirectory()) copyTree(from, to, keep);
    else fs.copyFileSync(from, to);
  }
}
function stage() {
  fs.mkdirSync(dest, { recursive: true });
  for (const name of ['package.json', 'package-lock.json', 'tsconfig.json', 'vite.config.ts', 'index.html',
    'beta-release.json', 'commercial-release.json']) fs.copyFileSync(path.join(root, name), path.join(dest, name));
  const sourceOnly = name => !/\.bak|__pycache__|^\.env|^\.cuetwin-auth-key$|^node_modules$/i.test(name);
  for (const name of ['src', 'electron', 'assets', 'scripts', 'tests']) copyTree(path.join(root, name), path.join(dest, name), sourceOnly);
  copyTree(path.join(root, 'voice-runtime'), path.join(dest, 'voice-runtime'), (name, directory) => directory
    ? ['backend', 'wheels'].includes(name)
    : (/\.(py|txt|whl|tar\.gz)$/.test(name) || name === 'manifest.json') && !/\.bak|^(test|smoke_test)/.test(name));
  copyTree(path.join(root, 'bundled-ffmpeg'), path.join(dest, 'bundled-ffmpeg'));
  // Engine + licenses only: model weights download on first run (modelStore.cjs).
  const ai = path.join(dest, 'bundled-ai');
  fs.mkdirSync(ai, { recursive: true });
  for (const entry of fs.readdirSync(path.join(root, 'bundled-ai'))) {
    if (!/^LICENSE-.*\.txt$|^manifest\.json$/.test(entry)) continue;
    const from = path.join(root, 'bundled-ai', entry), to = path.join(ai, entry);
    if (!fs.existsSync(to)) fs.linkSync(from, to);
  }
  copyTree(path.join(root, 'bundled-ai', 'bin'), path.join(ai, 'bin'));
  console.log(`Staged build inputs at ${dest}. Run npm ci only in this directory.`);
}
if (require.main === module) stage();
module.exports = { stage };
