// Real FFmpeg output: off-aspect sources are framed the way the preview draws
// them. Footage fills the frame (object-fit: cover, src/media/coverDraw.ts);
// stills are shown whole (object-fit: contain). Covers the untouched, fixed
// transform and keyframed export paths.
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const Module = require('node:module');
const { buildSync } = require('esbuild');
const { renderTimeline, ffmpegPath } = require('../electron/render.cjs');

const root = path.resolve(__dirname, '..');
fs.mkdirSync(path.join(root, 'scratch'), { recursive: true });
const dir = fs.mkdtempSync(path.join(root, 'scratch', 'fit-export-'));
const bundle = buildSync({ stdin: { contents: `export { timelineExportPayload } from './src/media/timelineExport';
  export { sampleTransformAt } from './src/edit/transformKeyframes';
  export { coverDrawRect } from './src/media/coverDraw';`, resolveDir: root },
bundle: true, platform: 'node', format: 'cjs', write: false });
const mod = new Module(path.join(__dirname, 'fit-export-mapping.cjs'), module);
mod.filename = path.join(__dirname, 'fit-export-mapping.cjs');
mod._compile(bundle.outputFiles[0].text, mod.filename);
const { timelineExportPayload, sampleTransformAt, coverDrawRect } = mod.exports;

const W = 640, H = 360, FPS = 30;
// 4:3 footage: white box (20% of the source) in the middle, red bands along
// the top and bottom 10% that cover-cropping must remove.
const SW = 480, SH = 360;
// 9:16 still: a white card filling the whole image.
const PW = 180, PH = 320;
let ffmpeg;
const run = (args) => execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', ...args],
  { windowsHide: true, maxBuffer: 256 * 1024 * 1024 });
const file = (name) => path.join(dir, name);
const tracks = [{ id: 'v1', kind: 'video' }];
const assets = [
  { id: 'wide', name: 'four-three.mp4', kind: 'video', path: file('four-three.mp4'), hasAudio: false, durationFrames: 150 },
  { id: 'tall', name: 'portrait.png', kind: 'image', path: file('portrait.png'), durationFrames: 90 },
];
const base = { trackId: 'v1', trimBefore: 0, volume: 0, playbackRate: 1, kind: 'video', assetId: 'wide' };
const CLIPS = [
  { ...base, id: 'plain', name: 'plain', startFrame: 0, durationFrames: 30 },
  { ...base, id: 'fixed', name: 'fixed', startFrame: 30, durationFrames: 30, scale: 0.5, posX: 0.1 },
  { ...base, id: 'keyed', name: 'keyed', startFrame: 60, durationFrames: 60, keyframes: [{ at: 0, scale: 1 }, { at: 60, scale: 2, posY: 0.1 }] },
  { ...base, id: 'still', name: 'still', kind: 'image', assetId: 'tall', startFrame: 120, durationFrames: 30 },
];
function frameAt(video, index) {
  return run(['-i', video, '-vf', `select=eq(n\\,${index})`, '-frames:v', '1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-']);
}
function box(raw, hit) {
  let x0 = W, y0 = H, x1 = -1, y1 = -1, n = 0;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = (y * W + x) * 3;
    if (!hit(raw[i], raw[i + 1], raw[i + 2])) continue;
    n++;
    if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
  }
  if (x1 < 0) return null;
  return { cx: (x0 + x1 + 1) / 2, cy: (y0 + y1 + 1) / 2, w: x1 - x0 + 1, h: y1 - y0 + 1, n };
}
const white = (r, g, b) => r > 128 && g > 128 && b > 128;
const red = (r, g, b) => r > 128 && g < 90 && b < 90;

/** Preview geometry: the frame box scaled/translated by the pose, the picture drawn into it with object-fit. */
function expected(clip, local, contentFrac) {
  const pose = sampleTransformAt(clip, local);
  const boxW = W * pose.scale, boxH = H * pose.scale;
  const cx = W / 2 + pose.posX * W, cy = H / 2 + pose.posY * H;
  const src = clip.kind === 'image' ? [PW, PH] : [SW, SH];
  let pic;
  if (clip.kind === 'image') {
    const k = Math.min(boxW / src[0], boxH / src[1]);          // contain
    pic = { w: src[0] * k, h: src[1] * k };
  } else {
    const r = coverDrawRect(src[0], src[1], boxW, boxH);      // the preview's own cover maths
    pic = { w: r.w, h: r.h };
  }
  return { cx, cy, w: Math.min(pic.w * contentFrac, boxW), h: Math.min(pic.h * contentFrac, boxH) };
}

before(async () => {
  ffmpeg = await ffmpegPath();
  assert.ok(ffmpeg, 'A working FFmpeg is required; this integration suite never silently skips.');
  const four = `color=c=black:s=${SW}x${SH}:r=30,drawbox=x=0:y=0:w=${SW}:h=${SH * 0.1}:color=red:t=fill,` +
    `drawbox=x=0:y=${SH * 0.9}:w=${SW}:h=${SH * 0.1}:color=red:t=fill,drawbox=x=${SW * 0.4}:y=${SH * 0.4}:w=${SW * 0.2}:h=${SH * 0.2}:color=white:t=fill`;
  run(['-f', 'lavfi', '-i', four, '-t', '5', '-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-crf', '12', file('four-three.mp4')]);
  run(['-f', 'lavfi', '-i', `color=c=white:s=${PW}x${PH}`, '-frames:v', '1', file('portrait.png')]);
});

test('off-aspect footage fills the frame and stills fit inside it, as in the preview', async () => {
  const payload = {
    ...timelineExportPayload(CLIPS, assets, tracks, FPS),
    outputPath: file('fit.mp4'), width: W, height: H, canvasWidth: W,
    timelineFps: FPS, fps: FPS, quality: 100, format: 'mp4', encoder: 'libx264', jobId: 'fit-export',
  };
  const res = await renderTimeline(payload, { baseDir: dir });
  assert.ok(res.ok, res.error);
  const rows = [];
  for (const [id, local] of [['plain', 10], ['fixed', 10], ['keyed', 0], ['keyed', 30], ['still', 10]]) {
    const clip = CLIPS.find((c) => c.id === id);
    const raw = frameAt(payload.outputPath, clip.startFrame + local);
    const want = expected(clip, local, clip.kind === 'image' ? 1 : 0.2);
    const got = box(raw, white);
    assert.ok(got, `${id}@${local}: picture visible`);
    const bands = box(raw, red);
    const err = Math.max(Math.abs(got.cx - want.cx), Math.abs(got.cy - want.cy), Math.abs(got.w - want.w), Math.abs(got.h - want.h));
    rows.push({ at: `${id}@${local}`, want: `${want.cx.toFixed(1)},${want.cy.toFixed(1)} ${want.w.toFixed(1)}x${want.h.toFixed(1)}`,
      got: `${got.cx.toFixed(1)},${got.cy.toFixed(1)} ${got.w}x${got.h}`, err: +err.toFixed(2), redPixels: bands ? bands.n : 0 });
    assert.ok(err <= 2, `${id}@${local}: ${JSON.stringify(got)} vs ${JSON.stringify(want)}`);
    // Cover crops away the red bands at scale >= 1 (they sit in the cut-off 12.5% rows).
    if (clip.kind !== 'image' && sampleTransformAt(clip, local).scale >= 1) assert.equal(bands, null, `${id}@${local}: cover crop keeps the red bands out`);
  }
  console.table(rows);
});
