// Rotation / opacity / crop: keyed like scale, eased, and exported with the
// same geometry the preview's CSS draws (framingCss <-> transformKeys styleFilters).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const Module = require('node:module');
const { buildSync } = require('esbuild');

const root = path.resolve(__dirname, '..');
const bundle = buildSync({
  stdin: {
    contents: `export { timelineExportPayload } from './src/media/timelineExport';
  export { sampleTransformAt, setKeyEase, keyEaseAt, composeFlattenedTransform, upsertKeyframe, moveKeyframe } from './src/edit/transformKeyframes';
  export { framingCss } from './src/edit/framingCss';
  export { useProjectStore } from './src/store/projectStore';`,
    resolveDir: root,
  },
  bundle: true, platform: 'node', format: 'cjs', write: false, logLevel: 'silent',
  define: { 'import.meta.env': '{}' },
});
const mod = new Module(path.join(__dirname, 'style-props-bundle.cjs'), module);
mod.filename = path.join(__dirname, 'style-props-bundle.cjs');
mod.paths = Module._nodeModulePaths(root);
mod._compile(bundle.outputFiles[0].text, mod.filename);
const M = mod.exports;
const TK = require('../electron/transformKeys.cjs');

const base = { id: 'A', name: 'A', kind: 'video', assetId: 'p', trackId: 'v1', startFrame: 0, durationFrames: 90, trimBefore: 0, volume: 0, playbackRate: 1 };

test('new channels sample identically in preview and export, with easing', () => {
  const clip = {
    ...base, rotation: 10, cropB: 0.1,
    keyframes: [
      { at: 0, opacity: 1, rotation: 0, cropL: 0, ease: 'in-out' },
      { at: 60, opacity: 0.2, rotation: 90, cropL: 0.3 },
    ],
  };
  for (const f of [0, 7, 15, 30, 44, 59, 60, 80]) {
    const a = M.sampleTransformAt(clip, f);
    const b = TK.sampleTransform({ ...clip, keyframes: TK.keysToExport(clip.keyframes) }, f);
    for (const p of TK.PROPS) assert.ok(Math.abs(a[p] - b[p]) < 1e-9, `${p}@${f}: ${a[p]} vs ${b[p]}`);
  }
  const mid = M.sampleTransformAt(clip, 15);
  // in-out at u=0.25 -> 4u^3 = 0.0625
  assert.ok(Math.abs(mid.rotation - 90 * 0.0625) < 1e-9);
  assert.equal(mid.cropB, 0.1); // unkeyed channel uses its field
  const css = M.framingCss(M.sampleTransformAt(clip, 60));
  assert.match(css.transform, /rotate\(90\.0000deg\)/);
  assert.equal(css.opacity, 0.2);
  assert.equal(css.clipPath, 'inset(0.0000% 0.0000% 10.0000% 30.0000%)');
  assert.equal(M.framingCss(M.sampleTransformAt(base, 0)), undefined);
});

test('curves: setKeyEase / keyEaseAt and move keeps the curve', () => {
  let keys = M.upsertKeyframe(undefined, 10, { opacity: 0.5 });
  keys = M.upsertKeyframe(keys, 40, { opacity: 1 });
  keys = M.setKeyEase(keys, 10, 'out');
  assert.equal(M.keyEaseAt({ ...base, keyframes: keys }, 10), 'out');
  assert.equal(M.keyEaseAt({ ...base, keyframes: keys }, 20), null);
  const moved = M.moveKeyframe(keys, 10, 5);
  assert.equal(moved.find((k) => k.at === 5).ease, 'out');
  assert.equal(M.setKeyEase(keys, 10, 'linear').find((k) => k.at === 10).ease, undefined);
});

test('store: clamps, keys when keyed, curve and channel reset', () => {
  const S = M.useProjectStore;
  S.setState({ clips: [{ ...base }], playhead: 0, selectedClipId: 'A', selectedClipIds: ['A'] });
  S.getState().setClipsTransform(['A'], { opacity: 3, cropL: 0.9, rotation: 45 });
  let c = S.getState().clips[0];
  assert.equal(c.opacity, 1);
  assert.equal(c.cropL, 0.45);
  assert.equal(c.rotation, 45);
  S.getState().toggleTransformKeyframe(['A'], 'rotation');
  S.setState({ playhead: 30 });
  S.getState().setClipsTransform(['A'], { rotation: 90 });
  c = S.getState().clips[0];
  assert.deepEqual(c.keyframes.map((k) => [k.at, k.rotation]), [[0, 45], [30, 90]]);
  S.setState({ playhead: 0 });
  S.getState().setTransformKeyEase(['A'], 'in');
  assert.equal(S.getState().clips[0].keyframes[0].ease, 'in');
  S.getState().resetTransformChannel(['A'], 'rotation');
  c = S.getState().clips[0];
  assert.equal(c.rotation, undefined);
  assert.equal(c.keyframes, undefined);
  // Text clips never take rotation/opacity/crop (they draw themselves).
  S.setState({ clips: [{ ...base, id: 'T', kind: 'text', text: 'Hi' }], playhead: 0 });
  S.getState().setClipsTransform(['T'], { opacity: 0.5, scale: 2 });
  c = S.getState().clips[0];
  assert.equal(c.opacity, undefined);
  assert.equal(c.scale, 2);
});

test('compound flatten keeps child curves and style keys exactly', () => {
  const child = { ...base, keyframes: [{ at: 0, scale: 1, rotation: 0, ease: 'in' }, { at: 30, scale: 2, rotation: 30 }] };
  const parent = { ...base, id: 'P', kind: 'compound', scale: 0.5, posX: 0.1 };
  const out = M.composeFlattenedTransform(child, parent, 0, 1, 0);
  const flat = { ...child, ...out };
  for (const f of [0, 10, 20, 30]) {
    const c = M.sampleTransformAt(child, f);
    const g = M.sampleTransformAt(flat, f);
    assert.ok(Math.abs(g.scale - c.scale * 0.5) < 1e-9, `scale@${f}`);
    assert.ok(Math.abs(g.rotation - c.rotation) < 1e-9, `rotation@${f}`);
    assert.ok(Math.abs(g.posX - 0.1) < 1e-9);
  }
});

test('export payload carries the channels and layers see-through clips over the track below', () => {
  const v1 = { ...base, id: 'B', trackId: 'v1' };
  const v2 = { ...base, id: 'A', trackId: 'v2', opacity: 0.5 };
  const assets = [{ id: 'p', name: 'p', kind: 'video', path: '/x/p.mp4', hasAudio: false, durationFrames: 120 }];
  const tracks = [{ id: 'v2', kind: 'video' }, { id: 'v1', kind: 'video' }];
  const payload = M.timelineExportPayload([v1, v2], assets, tracks, 30);
  const a = payload.clips.find((c) => c.id === 'A');
  assert.equal(a.opacity, 0.5);
  assert.equal(a.overlayPicture, true);
  assert.equal(payload.clips.find((c) => c.id === 'B').overlayPicture, undefined);
  const keyed = M.timelineExportPayload([{ ...base, keyframes: [{ at: 0, cropT: 0.2 }] }], assets, [{ id: 'v1', kind: 'video' }], 30);
  assert.deepEqual(keyed.clips[0].keyframes, [{ at: 0, cropT: 0.2 }]);
});

// ---------------------------------------------------------------- real ffmpeg
const W = 320, H = 180, FPS = 30;

async function setup(t) {
  const { ffmpegPath } = require('../electron/render.cjs');
  const ffmpeg = await ffmpegPath();
  if (!ffmpeg || spawnSync(ffmpeg, ['-version']).status !== 0) { t.skip('ffmpeg not available'); return null; }
  fs.mkdirSync(path.join(root, 'scratch'), { recursive: true });
  const dir = fs.mkdtempSync(path.join(root, 'scratch', 'style-export-'));
  const run = (args) => execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', ...args], { maxBuffer: 256 * 1024 * 1024 });
  return { ffmpeg, dir, run };
}

function makeSource(env, name, filter) {
  const src = path.join(env.dir, name);
  env.run(['-f', 'lavfi', '-i', filter, '-t', '3', '-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-crf', '8', src]);
  return src;
}

async function exportClips(env, clips, tracks, assets, tag) {
  const { renderTimeline } = require('../electron/render.cjs');
  const payload = {
    ...M.timelineExportPayload(clips, assets, tracks, FPS),
    outputPath: path.join(env.dir, `${tag}.mp4`), width: W, height: H, canvasWidth: W, timelineFps: FPS, fps: FPS,
    quality: 100, format: 'mp4', encoder: 'libx264', jobId: `style-${tag}`,
  };
  const res = await renderTimeline(payload, { baseDir: env.dir });
  assert.ok(res.ok, res.error);
  return (n) => env.run(['-i', payload.outputPath, '-vf', `select=eq(n\\,${n})`, '-frames:v', '1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-']);
}

function whiteBox(raw) {
  let x0 = W, y0 = H, x1 = -1, y1 = -1;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = (y * W + x) * 3;
    if (raw[i] > 128 && raw[i + 1] > 128 && raw[i + 2] > 128) { x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); }
  }
  return [x0, y0, x1 + 1, y1 + 1];
}

/** Where the preview's CSS puts picture point (px, py): crop, rotate, scale, move. */
function previewPoint(pose, px, py) {
  const x = (px - 0.5) * W, y = (py - 0.5) * H;
  const a = (pose.rotation * Math.PI) / 180;
  const rx = x * Math.cos(a) - y * Math.sin(a);
  const ry = x * Math.sin(a) + y * Math.cos(a);
  return [W / 2 + rx * pose.scale + pose.posX * W, H / 2 + ry * pose.scale + pose.posY * H];
}

test('export: keyed rotation + crop + opacity match the preview geometry', async (t) => {
  const env = await setup(t);
  if (!env) return;
  const BOX = { x: 0.3, y: 0.35, w: 0.4, h: 0.3 };
  const src = makeSource(env, 'box.mp4', `color=c=black:s=${W}x${H}:r=${FPS},drawbox=x=${W * BOX.x}:y=${H * BOX.y}:w=${W * BOX.w}:h=${H * BOX.h}:color=white:t=fill`);
  const clip = {
    ...base, scale: 0.8, posX: 0.05,
    keyframes: [
      { at: 0, rotation: 0, cropL: 0, ease: 'in-out' },
      { at: 60, rotation: 90, cropL: 0.4 },
    ],
  };
  const assets = [{ id: 'p', name: 'p', kind: 'video', path: src, hasAudio: false, durationFrames: 90 }];
  const frame = await exportClips(env, [clip], [{ id: 'v1', kind: 'video' }], assets, 'rot');
  const rows = [];
  for (const f of [0, 20, 30, 45, 60, 75]) {
    const pose = M.sampleTransformAt(clip, f);
    // Crop is in the frame box before rotation: the visible box's left edge.
    const left = Math.max(BOX.x, pose.cropL);
    const corners = [[left, BOX.y], [BOX.x + BOX.w, BOX.y], [left, BOX.y + BOX.h], [BOX.x + BOX.w, BOX.y + BOX.h]]
      .map(([px, py]) => previewPoint(pose, px, py));
    const want = [Math.min(...corners.map((c) => c[0])), Math.min(...corners.map((c) => c[1])),
      Math.max(...corners.map((c) => c[0])), Math.max(...corners.map((c) => c[1]))];
    const got = whiteBox(frame(f));
    const err = Math.max(...want.map((v, i) => Math.abs(v - got[i])));
    rows.push({ f, rot: +pose.rotation.toFixed(2), cropL: +pose.cropL.toFixed(3), want: want.map((v) => v.toFixed(1)).join(','), got: got.join(','), err: +err.toFixed(2) });
    assert.ok(err <= 3, `frame ${f}: want ${want} got ${got}`);
  }
  console.table(rows);

  // Opacity over black: a white picture fading 1 -> 0 (ease out).
  const white = makeSource(env, 'white.mp4', `color=c=white:s=${W}x${H}:r=${FPS}`);
  const fade = { ...base, keyframes: [{ at: 0, opacity: 1, ease: 'out' }, { at: 60, opacity: 0 }] };
  const f2 = await exportClips(env, [fade], [{ id: 'v1', kind: 'video' }],
    [{ id: 'p', name: 'p', kind: 'video', path: white, hasAudio: false, durationFrames: 90 }], 'fade');
  for (const f of [0, 15, 30, 45, 60]) {
    const raw = f2(f);
    const i = ((H / 2) * W + W / 2) * 3;
    const want = 255 * M.sampleTransformAt(fade, f).opacity;
    assert.ok(Math.abs(raw[i] - want) <= 8, `opacity frame ${f}: want ${want.toFixed(1)} got ${raw[i]}`);
  }
  fs.rmSync(env.dir, { recursive: true, force: true });
});

test('export: half-opacity clip on V2 blends with V1 underneath', async (t) => {
  const env = await setup(t);
  if (!env) return;
  const red = makeSource(env, 'red.mp4', `color=c=red:s=${W}x${H}:r=${FPS}`);
  const blue = makeSource(env, 'blue.mp4', `color=c=blue:s=${W}x${H}:r=${FPS}`);
  const assets = [
    { id: 'r', name: 'r', kind: 'video', path: red, hasAudio: false, durationFrames: 90 },
    { id: 'b', name: 'b', kind: 'video', path: blue, hasAudio: false, durationFrames: 90 },
  ];
  const below = { ...base, id: 'R', assetId: 'r', trackId: 'v1' };
  const top = { ...base, id: 'B', assetId: 'b', trackId: 'v2', opacity: 0.5, rotation: 0 };
  const frame = await exportClips(env, [below, top], [{ id: 'v2', kind: 'video' }, { id: 'v1', kind: 'video' }], assets, 'blend');
  const raw = frame(30);
  const i = ((H / 2) * W + W / 2) * 3;
  assert.ok(raw[i] > 90 && raw[i] < 165, `red ${raw[i]}`);
  assert.ok(raw[i + 2] > 90 && raw[i + 2] < 165, `blue ${raw[i + 2]}`);
  fs.rmSync(env.dir, { recursive: true, force: true });
});
