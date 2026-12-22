// Copies an existing reviewed build. Never downloads executables or personal files.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

function stageMedia(source) {
  if (!source) throw new Error('Usage: npm run media:bundle -- <FFmpeg build folder containing bin, LICENSE and README.txt>');
  const root = path.resolve(source);
  const out = path.resolve(__dirname, '..', 'bundled-ffmpeg');
  const readme = fs.readFileSync(path.join(root, 'README.txt'), 'utf8');
  const sourceUrl = readme.match(/^Source Code:\s*(https:\/\/\S+)/m)?.[1];
  const license = readme.match(/^License:\s*(.+)$/m)?.[1]?.trim();
  const exe = path.join(root, 'bin', 'ffmpeg.exe');
  const version = execFileSync(exe, ['-version'], { encoding: 'utf8', windowsHide: true, timeout: 10000 });
  const configure = version.match(/^configuration:\s*(.+)$/m)?.[1];
  if (!sourceUrl || !license || !configure) throw new Error('Build needs source URL, license and executable configuration metadata.');
  if (/--enable-nonfree\b/.test(configure)) throw new Error('Nonredistributable --enable-nonfree build refused.');
  fs.mkdirSync(out, { recursive: true });
  const sha256 = {};
  for (const file of ['ffmpeg.exe', 'ffprobe.exe']) {
    const bytes = fs.readFileSync(path.join(root, 'bin', file));
    sha256[file] = crypto.createHash('sha256').update(bytes).digest('hex');
    fs.writeFileSync(path.join(out, file), bytes);
  }
  for (const file of ['LICENSE', 'README.txt']) fs.copyFileSync(path.join(root, file), path.join(out, file));
  fs.writeFileSync(path.join(out, 'manifest.json'), JSON.stringify({
    version: version.split(/\r?\n/)[0], license, sourceUrl, configure, sha256,
    distributionReviewComplete: false,
  }, null, 2));
  console.log('Staged FFmpeg/ffprobe with hashes and upstream notices. Distribution review is still required.');
}
if (require.main === module) {
  try { stageMedia(process.argv[2]); } catch (error) { console.error(error.message); process.exitCode = 1; }
}
module.exports = { stageMedia };
