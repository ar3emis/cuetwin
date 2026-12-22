/**
 * A masked clip stacked on footage has to show the footage through its mask.
 *
 * In the picture run a clip REPLACES whatever it overlaps and its mask paints
 * the outside black, so a small mask on an upper row exported as an almost
 * entirely black frame while the preview showed the clip underneath. These
 * clips are composited over the picture instead; this renders a real two-clip
 * timeline and reads the pixels back.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { renderTimeline } = require('../electron/render.cjs');

function ffmpegBin() {
  try { execFileSync('ffmpeg', ['-hide_banner', '-version'], { stdio: 'ignore' }); return 'ffmpeg'; } catch { return null; }
}
const ffmpeg = ffmpegBin();

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cuetwin-overlay-'));
function source(name, colour) {
  const file = path.join(dir, name);
  execFileSync('ffmpeg', ['-hide_banner', '-y', '-f', 'lavfi', '-i', `color=c=${colour}:s=640x360:r=30`,
    '-t', '2', '-pix_fmt', 'yuv420p', file], { stdio: 'pipe' });
  return file;
}

/** Average RGB of one region of a frame, as three 0-255 numbers. */
function sample(video, atSeconds, crop) {
  const raw = execFileSync('ffmpeg', ['-hide_banner', '-ss', String(atSeconds), '-i', video,
    '-frames:v', '1', '-vf', `crop=${crop},scale=1:1`, '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-'],
  { maxBuffer: 1 << 20 });
  return [raw[0], raw[1], raw[2]];
}

const MASK = {
  shape: 'rectangle', x: 0, y: 0, width: 0.3, height: 0.3,
  rotation: 0, radius: 0, feather: 0, opacity: 1, invert: false, outside: 'hide',
};

test('a masked clip on an upper row keeps the clip below visible', { skip: !ffmpeg }, async () => {
  const base = source('base.mp4', 'red');
  const top = source('top.mp4', 'green');
  const outputPath = path.join(dir, 'out.mp4');

  const result = await renderTimeline({
    outputPath,
    width: 640, height: 360, fps: 30, quality: 20, format: 'mp4',
    clips: [
      {
        kind: 'video', sourcePath: base, timelineStartSeconds: 0, startSeconds: 0,
        durationSeconds: 2, playbackRate: 1, hasAudio: false, trackRow: 1,
      },
      {
        kind: 'video', sourcePath: top, timelineStartSeconds: 0, startSeconds: 0,
        durationSeconds: 2, playbackRate: 1, hasAudio: false, trackRow: 0,
        overlayPicture: true, mask: MASK,
      },
    ],
  }, { baseDir: dir });

  assert.equal(result.ok, true, result.error || '');
  assert.ok(fs.existsSync(outputPath), 'the export was written');

  const middle = sample(outputPath, 1, 'iw*0.1:ih*0.1:iw*0.45:ih*0.45');
  const corner = sample(outputPath, 1, 'iw*0.1:ih*0.1:0:0');

  assert.ok(middle[1] > 120 && middle[0] < 80, `inside the mask is the upper clip, got rgb(${middle})`);
  assert.ok(corner[0] > 120 && corner[1] < 80, `outside the mask is the clip below, not black, got rgb(${corner})`);
});

test('without the composite flag the clip still replaces what it covers', { skip: !ffmpeg }, async () => {
  // The old behaviour is what an unmasked clip on top should still do.
  const base = source('base2.mp4', 'red');
  const top = source('top2.mp4', 'green');
  const outputPath = path.join(dir, 'out2.mp4');
  const result = await renderTimeline({
    outputPath,
    width: 640, height: 360, fps: 30, quality: 20, format: 'mp4',
    clips: [
      { kind: 'video', sourcePath: base, timelineStartSeconds: 0, startSeconds: 0, durationSeconds: 2, playbackRate: 1, hasAudio: false },
      { kind: 'video', sourcePath: top, timelineStartSeconds: 0, startSeconds: 0, durationSeconds: 2, playbackRate: 1, hasAudio: false, layer: 1 },
    ],
  }, { baseDir: dir });
  assert.equal(result.ok, true, result.error || '');
  const anywhere = sample(outputPath, 1, 'iw*0.1:ih*0.1:0:0');
  assert.ok(anywhere[1] > 120, `the covering clip wins, got rgb(${anywhere})`);
});

process.on('exit', () => {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* temp dir */ }
});
