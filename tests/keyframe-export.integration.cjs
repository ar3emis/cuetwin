// Real FFmpeg output: transform keyframes (scale / posX / posY) must export
// the same motion the preview draws. Timeline 30 fps exported at 60 fps, with
// trim, 2x speed, a still image clip and a stacked (alpha) image layer.
// Each checked frame is measured two ways:
//  1. geometry - the white/red test box's centre and size against the CSS
//     maths of Composition.tsx framingStyle, fed by the preview's own
//     sampleTransformAt (src/edit/transformKeyframes.ts);
//  2. pixels - PSNR against a static (un-keyed) render of the same pose, the
//     path the export already used for fixed transforms.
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
const dir = fs.mkdtempSync(path.join(root, 'scratch', 'keyframe-export-'));
const bundle = buildSync({ stdin: { contents: `export { timelineExportPayload } from './src/media/timelineExport';
  export { sampleTransformAt } from './src/edit/transformKeyframes';`, resolveDir: root },
bundle: true, platform: 'node', format: 'cjs', write: false });
const mod = new Module(path.join(__dirname, 'keyframe-export-mapping.cjs'), module);
mod.filename = path.join(__dirname, 'keyframe-export-mapping.cjs');
mod._compile(bundle.outputFiles[0].text, mod.filename);
const { timelineExportPayload, sampleTransformAt } = mod.exports;

const W = 640, H = 360, TFPS = 30, EFPS = 60;
let ffmpeg;
const run = (args) => execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', ...args],
  { windowsHide: true, maxBuffer: 256 * 1024 * 1024 });
const file = (name) => path.join(dir, name);
const tracks = [{ id: 'v2', kind: 'video' }, { id: 'v1', kind: 'video' }];
const assets = [
  { id: 'pattern', name: 'pattern.mp4', kind: 'video', path: file('pattern.mp4'), hasAudio: false, durationFrames: 180 },
  { id: 'still', name: 'pattern.png', kind: 'image', path: file('pattern.png'), durationFrames: 90 },
  { id: 'logo', name: 'logo.png', kind: 'image', path: file('logo.png'), durationFrames: 90 },
];
const base = { trackId: 'v1', trimBefore: 0, volume: 0, playbackRate: 1 };
const CLIPS = [
  { ...base, id: 'A', name: 'A', kind: 'video', assetId: 'pattern', startFrame: 0, durationFrames: 90, trimBefore: 15,
    keyframes: [{ at: 0, scale: 1, posX: 0, posY: 0 }, { at: 60, scale: 2, posX: 0.25, posY: -0.1 }] },
  { ...base, id: 'logo', name: 'logo', kind: 'image', assetId: 'logo', trackId: 'v2', startFrame: 0, durationFrames: 60,
    posY: 0.3, keyframes: [{ at: 0, scale: 0.3, posX: -0.3 }, { at: 60, scale: 0.6, posX: 0.3 }] },
  { ...base, id: 'B', name: 'B', kind: 'image', assetId: 'still', startFrame: 90, durationFrames: 60,
    posY: 0.1, keyframes: [{ at: 0, scale: 0.5, posX: -0.2 }, { at: 45, scale: 1.5, posX: 0.2 }] },
  { ...base, id: 'C', name: 'C', kind: 'video', assetId: 'pattern', startFrame: 150, durationFrames: 60, trimBefore: 30,
    playbackRate: 2, posX: -0.05, keyframes: [{ at: 10, scale: 1.2, posY: 0.1 }, { at: 50, scale: 1, posY: -0.1 }] },
];
// [clip id, clip-local timeline frame] - start, middle and end of each move.
const CHECKS = [['A', 0], ['A', 30], ['A', 60], ['A', 80], ['B', 0], ['B', 22], ['B', 45], ['C', 5], ['C', 30], ['C', 55]];

function exportPayload(clips, name) {
  return {
    ...timelineExportPayload(clips, assets, tracks, TFPS),
    outputPath: file(`${name}.mp4`), width: W, height: H, canvasWidth: W,
    timelineFps: TFPS, fps: EFPS, quality: 100, format: 'mp4', encoder: 'libx264', jobId: `kf-${name}`,
  };
}
function frameAt(video, index) {
  return run(['-i', video, '-vf', `select=eq(n\\,${index})`, '-frames:v', '1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-']);
}
/** Bounding box of pixels passing `hit`, as centre + size. */
function box(raw, hit) {
  let x0 = W, y0 = H, x1 = -1, y1 = -1;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = (y * W + x) * 3;
    if (!hit(raw[i], raw[i + 1], raw[i + 2])) continue;
    if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
  }
  if (x1 < 0) return null;
  return { cx: (x0 + x1 + 1) / 2, cy: (y0 + y1 + 1) / 2, w: x1 - x0 + 1, h: y1 - y0 + 1 };
}
const white = (r, g, b) => r > 128 && g > 128 && b > 128;
const red = (r, g, b) => r > 128 && g < 90 && b < 90;
/** The test box is 20% of the picture, centred; CSS: translate(x%, y%) scale(s) about the frame centre. */
function expectedBox(pose, boxW = 0.2, boxH = 0.2) {
  return { cx: W / 2 + pose.posX * W, cy: H / 2 + pose.posY * H, w: W * boxW * pose.scale, h: H * boxH * pose.scale };
}
function psnr(a, b) {
  let se = 0;
  for (let i = 0; i < a.length; i++) { const d = a[i] - b[i]; se += d * d; }
  const mse = se / a.length;
  return mse === 0 ? 99 : 10 * Math.log10((255 * 255) / mse);
}
const rows = [];

before(async () => {
  ffmpeg = await ffmpegPath();
  assert.ok(ffmpeg, 'A working FFmpeg is required; this integration suite never silently skips.');
  const pattern = `color=c=black:s=${W}x${H}:r=60,drawbox=x=${W * 0.4}:y=${H * 0.4}:w=${W * 0.2}:h=${H * 0.2}:color=white:t=fill`;
  run(['-f', 'lavfi', '-i', pattern, '-t', '6', '-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-crf', '12', file('pattern.mp4')]);
  run(['-f', 'lavfi', '-i', pattern, '-frames:v', '1', file('pattern.png')]);
  // Transparent logo with a red box in the middle: laid over the picture as a stacked still.
  const inside = `between(X,${W * 0.4},${W * 0.6 - 1})*between(Y,${H * 0.4},${H * 0.6 - 1})`;
  run(['-f', 'lavfi', '-i', `color=c=red:s=${W}x${H},format=rgba,geq=r='255':g='0':b='0':a='255*${inside}'`,
    '-frames:v', '1', file('logo.png')]);
});

test('keyframed scale + pan export matches the preview curve (30 fps timeline -> 60 fps export)', async () => {
  const payload = exportPayload(CLIPS, 'animated');
  assert.ok(payload.clips.every((c) => Array.isArray(c.keyframes) && c.keyframes.length), 'clips carry keyframes');
  assert.equal(payload.imageOverlays.length, 1);
  assert.ok(payload.imageOverlays[0].keyframes?.length, 'stacked still carries keyframes');
  const res = await renderTimeline(payload, { baseDir: dir });
  assert.ok(res.ok, res.error);
  const frames = run(['-i', payload.outputPath, '-vf', 'scale=2:2', '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-']).length / 12;
  assert.equal(frames, 210 * EFPS / TFPS, 'every programme frame is present');

  for (const [id, local] of CHECKS) {
    const clip = CLIPS.find((c) => c.id === id);
    const exportFrame = Math.round((clip.startFrame + local) * EFPS / TFPS);
    const raw = frameAt(payload.outputPath, exportFrame);
    const pose = sampleTransformAt(clip, local);
    const want = expectedBox(pose);
    const got = box(raw, white);
    assert.ok(got, `${id}@${local}: white box visible`);
    // Static reference: the same pose as fixed fields, no keys, rendered on its own.
    const statics = CLIPS.filter((c) => c.startFrame <= clip.startFrame + local && clip.startFrame + local < c.startFrame + c.durationFrames)
      .map((c) => ({ ...c, ...sampleTransformAt(c, clip.startFrame + local - c.startFrame), keyframes: undefined, startFrame: 0, durationFrames: 2, playbackRate: 1 }));
    const refPayload = exportPayload(statics, `static-${id}-${local}`);
    const ref = await renderTimeline(refPayload, { baseDir: dir });
    assert.ok(ref.ok, ref.error);
    const p = psnr(raw, frameAt(refPayload.outputPath, 0));
    const row = { at: `${id}@${local}`, exportFrame, scale: +pose.scale.toFixed(3), posX: +pose.posX.toFixed(3), posY: +pose.posY.toFixed(3),
      want: `${want.cx.toFixed(1)},${want.cy.toFixed(1)} ${want.w.toFixed(1)}x${want.h.toFixed(1)}`,
      got: `${got.cx.toFixed(1)},${got.cy.toFixed(1)} ${got.w}x${got.h}`,
      err: +Math.max(Math.abs(got.cx - want.cx), Math.abs(got.cy - want.cy), Math.abs(got.w - want.w), Math.abs(got.h - want.h)).toFixed(2),
      psnr: +p.toFixed(1) };
    if (id === 'A' && local < 60) {
      const logo = CLIPS.find((c) => c.id === 'logo');
      const lp = sampleTransformAt(logo, local);
      const lw = expectedBox(lp);
      const lg = box(raw, red);
      assert.ok(lg, `logo@${local}: red box visible`);
      row.logoErr = +Math.max(Math.abs(lg.cx - lw.cx), Math.abs(lg.cy - lw.cy), Math.abs(lg.w - lw.w), Math.abs(lg.h - lw.h)).toFixed(2);
    }
    rows.push(row);
  }
  console.table(rows);
  fs.writeFileSync(path.join(dir, 'keyframe-export-results.json'), JSON.stringify(rows, null, 2));
  for (const row of rows) {
    assert.ok(row.err <= 2.5, `${row.at}: box off by ${row.err}px (want ${row.want}, got ${row.got})`);
    if (row.logoErr != null) assert.ok(row.logoErr <= 2.5, `${row.at}: logo off by ${row.logoErr}px`);
    // Hard synthetic edges: a half-pixel placement difference alone costs a
    // few dB, so this only catches a wrong pose (a wrong pose scores < 20).
    assert.ok(row.psnr >= 45, `${row.at}: PSNR vs static render ${row.psnr} dB`);
  }
});

test('keyframes stay on their curve through a transition window (60 fps timeline and export)', async () => {
  const clipsT = [
    { ...base, id: 'X', name: 'X', kind: 'video', assetId: 'pattern', startFrame: 0, durationFrames: 120, trimBefore: 0,
      keyframes: [{ at: 0, scale: 1 }, { at: 120, scale: 2 }] },
    { ...base, id: 'Y', name: 'Y', kind: 'video', assetId: 'pattern', startFrame: 120, durationFrames: 120, trimBefore: 60,
      keyframes: [{ at: 0, posX: -0.2 }, { at: 120, posX: 0.2 }] },
  ];
  const transitions = [{ id: 'j', kind: 'dissolve', fromClipId: 'X', toClipId: 'Y', durationFrames: 30 }];
  const payload = {
    ...timelineExportPayload(clipsT, assets, tracks, 60, transitions),
    outputPath: file('transition.mp4'), width: W, height: H, canvasWidth: W,
    timelineFps: 60, fps: 60, quality: 100, format: 'mp4', encoder: 'libx264', jobId: 'kf-transition',
  };
  const res = await renderTimeline(payload, { baseDir: dir });
  assert.ok(res.ok, res.error);
  // 105 = first frame of the window (pure X, 105 frames in); 134 = last
  // (all but 1/30 Y, 14 frames in - its handle starts 15 frames early).
  const checks = [['X', 30, 30], ['X', 105, 105], ['Y', 134, 14], ['Y', 200, 80]];
  const out = [];
  for (const [id, frame, local] of checks) {
    const clip = clipsT.find((c) => c.id === id);
    const want = expectedBox(sampleTransformAt(clip, local));
    const got = box(frameAt(payload.outputPath, frame), white);
    assert.ok(got, `${id}@${frame}: box visible`);
    const err = Math.max(Math.abs(got.cx - want.cx), Math.abs(got.cy - want.cy), Math.abs(got.w - want.w), Math.abs(got.h - want.h));
    out.push({ at: `${id} frame ${frame} (local ${local})`, want: `${want.cx.toFixed(1)},${want.cy.toFixed(1)} ${want.w.toFixed(1)}x${want.h.toFixed(1)}`,
      got: `${got.cx.toFixed(1)},${got.cy.toFixed(1)} ${got.w}x${got.h}`, err: +err.toFixed(2) });
  }
  console.table(out);
  for (const row of out) assert.ok(row.err <= 2.5, `${row.at}: off by ${row.err}px`);
});
