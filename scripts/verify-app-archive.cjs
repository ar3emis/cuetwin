const asar = require('@electron/asar');
const crypto = require('node:crypto');

function verifyAppArchive(archive) {
  const manifest = JSON.parse(asar.extractFile(archive, 'package.json').toString('utf8'));
  if (manifest.name !== 'cuetwin' || manifest.main !== 'electron/main.cjs') {
    throw new Error('Invalid CueTwin launch manifest.');
  }
  asar.statFile(archive, manifest.main);
  for (const entry of asar.listPackage(archive)) {
    const name = entry.replace(/^[/\\]/, '');
    const info = asar.statFile(archive, name);
    if (info.files || info.link || info.unpacked || !info.integrity) continue;
    const actual = crypto.createHash('sha256').update(asar.extractFile(archive, name)).digest('hex');
    if (actual !== info.integrity.hash) throw new Error(`Damaged archive entry: ${name}`);
  }
  return manifest;
}

module.exports = { verifyAppArchive };
