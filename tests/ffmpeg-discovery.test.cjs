/**
 * ffmpeg discovery + project-close-while-loading regressions.
 * Run: node tests/ffmpeg-discovery.test.cjs
 */
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const root = path.join(__dirname, '..');
const media = fs.readFileSync(path.join(root, 'electron/media.cjs'), 'utf8');
const app = fs.readFileSync(path.join(root, 'src/App.tsx'), 'utf8');
const render = fs.readFileSync(path.join(root, 'electron/render.cjs'), 'utf8');

assert.ok(media.includes('WinGet'), 'media searches WinGet packages for ffmpeg');
assert.ok(media.includes('candidateBins'), 'media has fixed candidate paths');
assert.ok(render.includes("require('./media.cjs')"), 'render reuses media.ffmpegPath');
assert.ok(render.includes('-nostdin') || render.includes('withNoStdin'), 'export ffmpeg never waits on stdin');
const { ffmpegArgv } = require(path.join(root, 'electron/media.cjs'));
assert.ok(ffmpegArgv('ffmpeg', ['-y']).includes('-nostdin'), 'ffmpeg still gets -nostdin');
assert.ok(!ffmpegArgv('whisper.exe', ['audio.wav', '--model', 'base.en']).includes('-nostdin'), 'whisper is not given ffmpeg flags');
assert.ok(media.includes('IO_CAP') || media.includes('64 * 1024'), 'ffmpeg output is capped so a long decode cannot freeze the UI');
assert.ok(media.includes('timeoutMs: 12000') || media.includes('12000'), 'duration probe cannot run for minutes');
assert.ok(app.includes('skipProxies'), 'ingest stops proxy spam when ffmpeg is missing');
assert.ok(app.includes('stillOwned'), 'ingest is scoped to the open project path');
assert.ok(!/onCloseProjectTab[\s\S]*?if \(projectLoading\) return/.test(app), 'close is not blocked by projectLoading');
assert.ok(/void ingest\(snapAssets, picked\.path(?:, true)?\)/.test(app), 'proxy ingest runs in the background after open');

const api = require(path.join(root, 'electron/media.cjs'));
api.ffmpegPath().then((bin) => {
  assert.ok(bin && fs.existsSync(bin), 'ffmpeg resolves on this machine: ' + bin);
  console.log('ffmpeg-discovery.test.cjs OK', bin);
}).catch((err) => {
  console.error(err);
  process.exit(1);
});
