// Real FFmpeg: an eased zoom region exports with the geometry the preview draws.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const Module = require('node:module');
const { buildSync } = require('esbuild');
const { renderTimeline, ffmpegPath } = require('../electron/render.cjs');

const root = path.resolve(__dirname, '..');
const bundle = buildSync({ stdin: { contents: `export { timelineExportPayload } from './src/media/timelineExport';
  export { sampleTransformAt } from './src/edit/transformKeyframes';
  export { applyZoomRegion } from './src/edit/zoomRegions';`, resolveDir: root }, bundle: true, platform: 'node', format: 'cjs', write: false });
const mod = new Module(path.join(__dirname, 'zoom-export-mapping.cjs'), module);
mod.filename = path.join(__dirname, 'zoom-export-mapping.cjs');
mod._compile(bundle.outputFiles[0].text, mod.filename);
const { timelineExportPayload, sampleTransformAt, applyZoomRegion } = mod.exports;

const W = 640, H = 360, FPS = 30;
// White box: x 0.65..0.85, y 0.2..0.4 of the picture.
const BOX = { x: 0.65, y: 0.2, w: 0.2, h: 0.2 };

test('zoom region export matches preview framing at every phase', async (t) => {
  const ffmpeg = await ffmpegPath();
  if (!ffmpeg || spawnSync(ffmpeg, ['-version']).status !== 0) return t.skip('ffmpeg not available');
  fs.mkdirSync(path.join(root, 'scratch'), { recursive: true });
  const dir = fs.mkdtempSync(path.join(root, 'scratch', 'zoom-export-'));
  const run = (args) => execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', ...args], { maxBuffer: 256 * 1024 * 1024 });
  const src = path.join(dir, 'pattern.mp4');
  run(['-f', 'lavfi', '-i', `color=c=black:s=${W}x${H}:r=${FPS},drawbox=x=${W * BOX.x}:y=${H * BOX.y}:w=${W * BOX.w}:h=${H * BOX.h}:color=white:t=fill`,
    '-t', '4', '-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-crf', '10', src]);
  const base = { id: 'A', name: 'A', kind: 'video', assetId: 'p', trackId: 'v1', startFrame: 0, durationFrames: 90, trimBefore: 0, volume: 0, playbackRate: 1 };
  const clip = { ...base, keyframes: applyZoomRegion(base, { id: 'z', start: 15, end: 75, zoom: 1.8, x: 0.75, y: 0.3, easeIn: 16, easeOut: 16, ease: 'in-out' }) };
  const payload = {
    ...timelineExportPayload([clip], [{ id: 'p', name: 'p', kind: 'video', path: src, hasAudio: false, durationFrames: 120 }], [{ id: 'v1', kind: 'video' }], FPS),
    outputPath: path.join(dir, 'out.mp4'), width: W, height: H, canvasWidth: W, timelineFps: FPS, fps: FPS, quality: 100, format: 'mp4', encoder: 'libx264', jobId: 'zoom-export',
  };
  const res = await renderTimeline(payload, { baseDir: dir });
  assert.ok(res.ok, res.error);
  const frame = (n) => run(['-i', payload.outputPath, '-vf', `select=eq(n\\,${n})`, '-frames:v', '1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-']);
  const rows = [];
  for (const f of [5, 15, 19, 23, 31, 50, 63, 67, 75, 85]) {
    const raw = frame(f);
    let x0 = W, y0 = H, x1 = -1, y1 = -1;
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 3;
      if (raw[i] > 128 && raw[i + 1] > 128 && raw[i + 2] > 128) { x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); }
    }
    const pose = sampleTransformAt(clip, f);
    // Picture point p (offset from centre, fraction) lands at p*scale + pos.
    const map = (px, py) => [W / 2 + ((px - 0.5) * pose.scale + pose.posX) * W, H / 2 + ((py - 0.5) * pose.scale + pose.posY) * H];
    const [ex0, ey0] = map(BOX.x, BOX.y);
    const [ex1, ey1] = map(BOX.x + BOX.w, BOX.y + BOX.h);
    const clampX = (v) => Math.max(0, Math.min(W, v));
    const clampY = (v) => Math.max(0, Math.min(H, v));
    const want = [clampX(ex0), clampY(ey0), clampX(ex1), clampY(ey1)];
    const got = [x0, y0, x1 + 1, y1 + 1];
    const err = Math.max(...want.map((v, i) => Math.abs(v - got[i])));
    rows.push({ f, scale: +pose.scale.toFixed(3), want: want.map((v) => v.toFixed(1)).join(','), got: got.join(','), err: +err.toFixed(2) });
    assert.ok(err <= 3, `frame ${f}: want ${want} got ${got}`);
  }
  console.table(rows);
  fs.rmSync(dir, { recursive: true, force: true });
});
