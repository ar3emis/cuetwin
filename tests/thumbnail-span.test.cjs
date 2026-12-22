/* A dense row of scrub stills must come out of ONE ffmpeg process, on the same
 * file names the per-tile path writes, showing the picture that is actually on
 * screen at each moment - including across the gaps a screen capture has.
 * Runs the real thumbnailStrip against the real ffmpeg on a synthetic clip. */
const test = require('node:test');
const assert = require('node:assert/strict');
const cp = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cuetwin-span-test-'));
process.env.CUETWIN_DATA_ROOT = path.join(dir, 'data');

// Count every ffmpeg start before media.cjs binds to spawn.
const realSpawn = cp.spawn;
const started = [];
cp.spawn = function patched(bin, args, options) {
  started.push({ name: path.basename(String(bin)).toLowerCase(), args: args || [] });
  return realSpawn.call(this, bin, args, options);
};
const media = require('../electron/media.cjs');

/** Red for T in [0,2) of every 4 s, green for [2,4); frames 6.05-9.45 s dropped (a static screen). */
function makeClip(file, bin) {
  const geq = "geq=r='if(lt(mod(T,4),2),255,0)':g='if(lt(mod(T,4),2),0,255)':b=0";
  const res = cp.spawnSync(bin, [
    '-hide_banner', '-y', '-f', 'lavfi', '-i', 'nullsrc=s=160x90:r=10:d=20',
    '-vf', `${geq},select='not(between(t,6.05,9.45))',setpts=N/FRAME_RATE/TB*0+PTS`,
    '-fps_mode', 'vfr', '-c:v', 'libx264', '-g', '8', '-pix_fmt', 'yuv420p', file,
  ], { encoding: 'utf8' });
  return res.status === 0;
}

function dominant(bin, jpg) {
  const raw = cp.spawnSync(bin, ['-v', 'error', '-i', jpg, '-vf', 'scale=1:1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { encoding: 'buffer' });
  const [r, g] = raw.stdout;
  return r > g ? 'red' : 'green';
}

test('a 12 s window of 0.25 s stills is one ffmpeg process and shows what is on screen', async (t) => {
  const bin = await media.ffmpegPath();
  if (!bin) return t.skip('ffmpeg not available');
  const clip = path.join(dir, 'vfr.mp4');
  if (!makeClip(clip, bin)) return t.skip('could not build the synthetic clip');

  started.length = 0;
  const strip = await media.thumbnailStrip(clip, {
    baseDir: dir, height: 90, startSeconds: 0, endSeconds: 12, step: 0.25, maxTiles: 50, concurrency: 4, timeoutMs: 15000,
  });
  assert.ok(strip.ok, strip.error);
  assert.equal(strip.thumbs.length, 49, 'a full window is 49 stills (both end lines included)');

  const decoders = started.filter((s) => s.name.startsWith('ffmpeg'));
  assert.equal(decoders.length, 1, `expected one decode for the whole row, saw ${decoders.length}`);

  // File names are the per-tile ones, so the two paths share a cache.
  const names = strip.thumbs.map((x) => path.basename(x.path));
  assert.ok(names.some((n) => /-h90-t0_06\.jpg$/.test(n)), 'first tile keeps its t=0 special case');
  assert.ok(names.some((n) => /-h90-t7_00\.jpg$/.test(n)));
  assert.ok(names.some((n) => /-h90-t12_00\.jpg$/.test(n)));

  // Picture at each moment: red for [0,2) mod 4, green for [2,4); inside the
  // dropped stretch (6.05-9.45) the screen simply keeps the last frame.
  const at = (sec) => strip.thumbs.find((x) => Math.abs(x.seconds - sec) < 1e-6);
  assert.equal(dominant(bin, at(1).path), 'red');
  assert.equal(dominant(bin, at(3).path), 'green');
  assert.equal(dominant(bin, at(5).path), 'red');
  assert.equal(dominant(bin, at(5.75).path), 'red');
  assert.equal(dominant(bin, at(6.5).path), 'green', 'just inside the gap: the green frame at 6.0 is still on screen');
  assert.equal(dominant(bin, at(8).path), 'green', 'mid-gap holds the previous picture, not the next (red) one');
  assert.equal(dominant(bin, at(9.5).path), 'red', 'first frame after the gap');
  assert.equal(dominant(bin, at(11).path), 'green');
});

test('tiles already on disk are not decoded again, and no span folders are left behind', async (t) => {
  const bin = await media.ffmpegPath();
  if (!bin) return t.skip('ffmpeg not available');
  const clip = path.join(dir, 'vfr.mp4');
  if (!fs.existsSync(clip)) return t.skip('no clip');
  started.length = 0;
  const again = await media.thumbnailStrip(clip, {
    baseDir: dir, height: 90, startSeconds: 0, endSeconds: 12, step: 0.25, maxTiles: 50, concurrency: 4, timeoutMs: 15000,
  });
  assert.ok(again.ok);
  assert.equal(started.filter((s) => s.name.startsWith('ffmpeg')).length, 0, 'a cached window must not start a decoder');
  const thumbs = path.join(media.cacheDir(dir), 'thumbs');
  assert.deepEqual(fs.readdirSync(thumbs).filter((n) => n.startsWith('.span')), []);
});

test('a short row stays per tile (not worth a span)', async (t) => {
  const bin = await media.ffmpegPath();
  if (!bin) return t.skip('ffmpeg not available');
  const clip = path.join(dir, 'vfr.mp4');
  if (!fs.existsSync(clip)) return t.skip('no clip');
  started.length = 0;
  const strip = await media.thumbnailStrip(clip, {
    baseDir: dir, height: 72, startSeconds: 0, endSeconds: 2, step: 0.5, concurrency: 4,
  });
  assert.ok(strip.ok);
  assert.equal(strip.thumbs.length, 5);
  const decoders = started.filter((s) => s.name.startsWith('ffmpeg'));
  assert.equal(decoders.length, 5, 'five tiles are five single-frame grabs');
});

test.after(() => {
  cp.spawn = realSpawn;
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* temp */ }
});
