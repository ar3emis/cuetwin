// Developer packaging step. End users receive these files in the installer.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { pipeline } = require('node:stream/promises');
const { Readable } = require('node:stream');
const { execFileSync } = require('node:child_process');
const manifest = require('../electron/builtin-model.json');
const root = path.resolve(__dirname, '..', 'bundled-ai');

async function digest(file) {
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}
async function download(url, file, sha) {
  if (fs.existsSync(file) && (!sha || await digest(file) === sha)) return;
  const response = await fetch(url, { signal: AbortSignal.timeout(60 * 60 * 1000) });
  if (!response.ok || !response.body) throw new Error(`Download failed (${response.status}): ${url}`);
  const part = `${file}.part`;
  await pipeline(Readable.fromWeb(response.body), fs.createWriteStream(part));
  if (sha && await digest(part) !== sha) throw new Error(`Checksum mismatch: ${path.basename(file)}`);
  fs.renameSync(part, file);
  console.log(`Verified ${path.basename(file)}`);
}
/** A retired tier would otherwise keep being copied into every install. */
function pruneRetiredModels() {
  const keep = new Set(manifest.models.map(model => model.modelFile.toLowerCase()));
  for (const entry of fs.readdirSync(root)) {
    if (!/\.gguf$/i.test(entry) || keep.has(entry.toLowerCase())) continue;
    fs.rmSync(path.join(root, entry), { force: true });
    console.log(`Removed retired model ${entry}`);
  }
}
async function main() {
  fs.mkdirSync(root, { recursive: true });
  const archive = path.join(root, 'runtime.zip');
  await download(manifest.runtimeUrl, archive, manifest.runtimeSha256);
  const unpack = path.join(root, 'unpacked');
  // Values are paths controlled by this script; never interpolate user input.
  const quote = value => `'${value.replace(/'/g, "''")}'`;
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    `Expand-Archive -LiteralPath ${quote(archive)} -DestinationPath ${quote(unpack)} -Force`], { windowsHide: true });
  fs.mkdirSync(path.join(root, 'bin'), { recursive: true });
  function copyBinaries(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const source = path.join(dir, entry.name);
      if (entry.isDirectory()) copyBinaries(source);
      else if (entry.name === 'llama-server.exe' || /\.dll$/i.test(entry.name)) fs.copyFileSync(source, path.join(root, 'bin', entry.name));
    }
  }
  copyBinaries(unpack);
  for (const model of manifest.models) {
    console.log(`Fetching ${model.label} (${(model.modelBytes / 1e9).toFixed(1)} GB)...`);
    await download(model.modelUrl, path.join(root, model.modelFile), model.modelSha256);
    await download(model.modelLicenseUrl, path.join(root, model.licenseFile));
  }
  pruneRetiredModels();
  await download(manifest.runtimeLicenseUrl, path.join(root, 'LICENSE-runtime.txt'));
  fs.writeFileSync(path.join(root, 'manifest.json'), JSON.stringify(manifest, null, 2));
  await require('../electron/builtinRuntime.cjs').verifyBundle(root);
  console.log('Bundled CueTwin AI is ready for packaging. No separate installation is needed.');
}
if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });
module.exports = { digest };
