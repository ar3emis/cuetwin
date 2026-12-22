// Real FFmpeg output: transition pixels, exact duration, and audio continuity.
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
const dir = fs.mkdtempSync(path.join(root, 'scratch', 'transition-render-'));
const observations = [];
const mappedBundle = buildSync({ stdin: { contents: `export { flattenCompounds } from './src/store/projectStore';
  export { exportTransitionsForRender } from './src/edit/exportTransitions';
  export { timelineExportPayload } from './src/media/timelineExport';`, resolveDir: root },
  bundle: true, platform: 'node', format: 'cjs', write: false });
const mappedModule = new Module(path.join(__dirname, 'transition-render-mapping.cjs'), module);
mappedModule.filename = path.join(__dirname, 'transition-render-mapping.cjs');
mappedModule._compile(mappedBundle.outputFiles[0].text, mappedModule.filename);
const { flattenCompounds, exportTransitionsForRender, timelineExportPayload } = mappedModule.exports;
let ffmpeg;
const run = args => execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', ...args],
  { windowsHide: true, maxBuffer: 32 * 1024 * 1024 });
const source = name => path.join(dir, name);
const video = (id, start, extra = {}) => ({ id, kind: 'video', sourcePath: source(`${id}.mp4`),
  timelineStartSeconds: start, startSeconds: 1, durationSeconds: 2, playbackRate: 1,
  sourceDurationSeconds: 4, hasAudio: true, volume: 1, trackRow: 0, ...extra });
const join = kind => ({ id: 'join', kind, fromClipId: 'red', toClipId: 'blue', durationFrames: 30 });
const payload = (name, clips, transitions) => ({ outputPath: source(`${name}.mp4`),
  width: 320, height: 180, fps: 30, quality: 18, format: 'mp4', encoder: 'libx264', clips, transitions });
function pixel(file, second, crop = 'iw:ih:0:0') {
  const raw = run(['-ss', String(second), '-i', file, '-frames:v', '1', '-vf', `crop=${crop},scale=1:1`,
    '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-']);
  assert.equal(raw.length, 3);
  return [...raw];
}
function amplitudes(file, second) {
  const raw = run(['-ss', String(second), '-i', file, '-t', '0.1', '-vn', '-ac', '1', '-ar', '48000', '-f', 'f32le', '-']);
  const n = raw.length / 4;
  return [440, 880].map(frequency => {
    let re = 0, im = 0;
    for (let i = 0; i < n; i++) {
      const value = raw.readFloatLE(i * 4), phase = 2 * Math.PI * frequency * i / 48000;
      re += value * Math.cos(phase); im += value * Math.sin(phase);
    }
    return 2 * Math.hypot(re, im) / n;
  });
}
function durationAndFrames(file) {
  const raw = run(['-i', file, '-an', '-vf', 'scale=2:2', '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-']);
  assert.equal(raw.length / 12, 120, 'join must preserve all 120 programme frames');
  const audio = run(['-i', file, '-vn', '-ac', '1', '-ar', '48000', '-f', 'f32le', '-']);
  assert.ok(Math.abs(audio.length / 4 / 48000 - 4) < 0.025, 'AAC duration stays within one codec frame of four seconds');
}
before(async () => {
  ffmpeg = await ffmpegPath();
  assert.ok(ffmpeg, 'A working FFmpeg is required; this integration suite never silently skips.');
  for (const [name, frequency] of [['red', 440], ['blue', 880]]) {
    run(['-f', 'lavfi', '-i', `color=c=${name}:s=320x180:r=30`, '-f', 'lavfi', '-i', `sine=frequency=${frequency}:sample_rate=48000`,
      '-t', '4', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', source(`${name}.mp4`)]);
  }
  run(['-f', 'lavfi', '-i', 'color=c=green:s=320x180:r=30', '-t', '4',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', source('green.mp4')]);
  run(['-i', source('red.mp4'), '-frames:v', '1', source('red.png')]);
});

for (const kind of ['dissolve', 'fade', 'morph', 'box', 'wipe', 'slide', 'zoom']) {
  test(`${kind}: real export contains the transition and preserves programme length and sound`, { timeout: 120000 }, async () => {
    const request = payload(kind, [video('red', 0), video('blue', 2)], [join(kind)]);
    const result = await renderTimeline(request, { baseDir: dir });
    assert.equal(result.ok, true, result.error);
    durationAndFrames(request.outputPath);
    const before = pixel(request.outputPath, 1), middle = pixel(request.outputPath, 2), after = pixel(request.outputPath, 3);
    assert.ok(before[0] > 225 && before[2] < 15, `before RGB ${before}`);
    assert.ok(after[2] > 225 && after[0] < 15, `after RGB ${after}`);
    if (kind === 'fade') assert.ok(Math.max(...middle) < 20, `fade passes through black: ${middle}`);
    else assert.ok(middle[0] > 35 && middle[2] > 35, `middle contains both sources: ${middle}`);
    if (['box', 'wipe', 'slide'].includes(kind)) {
      const incoming = pixel(request.outputPath, 2, kind === 'box' ? '32:18:144:81' : kind === 'slide' ? '32:18:272:81' : '32:18:16:81');
      const outgoing = pixel(request.outputPath, 2, kind === 'slide' ? '32:18:16:9' : '32:18:272:9');
      assert.ok(incoming[2] > 225 && incoming[0] < 15, `${kind} incoming region: ${incoming}`);
      assert.ok(outgoing[0] > 225 && outgoing[2] < 15, `${kind} outgoing region: ${outgoing}`);
    }
    const left = amplitudes(request.outputPath, 1.8), right = amplitudes(request.outputPath, 2.2);
    assert.ok(left[0] > .07 && left[1] < .005, `picture transition does not invent audio crossfade: ${left}`);
    assert.ok(right[1] > .07 && right[0] < .005, `incoming audio starts on original cut: ${right}`);
    observations.push({ kind, output: request.outputPath, before, middle, after, audio: { left, right }, frames: 120 });
    fs.writeFileSync(source('report.json'), JSON.stringify({ directory: dir, observations }, null, 2));
  });
}

for (const kind of ['dissolve', 'fade']) {
  test(`audio ${kind}: borrowed source handles create the expected audible envelope`, { timeout: 120000 }, async () => {
    const request = payload(`audio-${kind}`, [video('red', 0, { id: 'picture', durationSeconds: 4, startSeconds: 0, hasAudio: false }),
      video('red', 0, { kind: 'audio', trackRow: 1 }), video('blue', 2, { kind: 'audio', trackRow: 1 })], [join(kind)]);
    const result = await renderTimeline(request, { baseDir: dir });
    assert.equal(result.ok, true, result.error);
    durationAndFrames(request.outputPath);
    const early = amplitudes(request.outputPath, 1), middle = amplitudes(request.outputPath, 1.95), late = amplitudes(request.outputPath, 3);
    assert.ok(early[0] > .07 && early[1] < .005);
    assert.ok(late[1] > .07 && late[0] < .005);
    if (kind === 'dissolve') assert.ok(middle.every(value => value > .025 && value < .09), `both tones crossfade: ${middle}`);
    else assert.ok(middle.every(value => value < .025), `fade approaches silence: ${middle}`);
    observations.push({ kind: `audio-${kind}`, output: request.outputPath, early, middle, late, frames: 120 });
    fs.writeFileSync(source('report.json'), JSON.stringify({ directory: dir, observations }, null, 2));
  });
}

for (const format of ['mov', 'webm']) {
  test(`${format}: dissolve pixels and programme frames survive the container codec path`, { timeout: 120000 }, async () => {
    const request = { ...payload(`format-${format}`, [video('red', 0), video('blue', 2)], [join('dissolve')]),
      format, outputPath: source(`format-${format}.${format}`), encoder: format === 'webm' ? 'libvpx-vp9' : 'libx264' };
    const result = await renderTimeline(request, { baseDir: dir });
    assert.equal(result.ok, true, result.error);
    durationAndFrames(request.outputPath);
    const middle = pixel(request.outputPath, 2);
    assert.ok(middle[0] > 80 && middle[2] > 80, `${format} transition: ${middle}`);
    const late = amplitudes(request.outputPath, 3);
    assert.ok(late[1] > .07 && late[0] < .005, `${format} sound: ${late}`);
  });
}

test('still to freeze frame: held source pictures transition without temporal handles', { timeout: 120000 }, async () => {
  const request = payload('still-freeze', [video('red', 0, { sourcePath: source('red.png'), still: true, startSeconds: 0, hasAudio: false }),
    video('blue', 2, { freeze: true, startSeconds: 0, hasAudio: false })], [join('dissolve')]);
  const result = await renderTimeline(request, { baseDir: dir });
  assert.equal(result.ok, true, result.error);
  const middle = pixel(request.outputPath, 2);
  assert.ok(middle[0] > 80 && middle[2] > 80, `held pictures dissolve: ${middle}`);
  const raw = run(['-i', request.outputPath, '-an', '-vf', 'scale=2:2', '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-']);
  assert.equal(raw.length / 12, 120);
});

test('two separate joins both appear in a three-clip programme without shifting its end', { timeout: 120000 }, async () => {
  const request = payload('two-joins', [video('red', 0), video('blue', 2), video('red', 4, { id: 'third' })],
    [join('dissolve'), { ...join('dissolve'), id: 'join-2', fromClipId: 'blue', toClipId: 'third' }]);
  const result = await renderTimeline(request, { baseDir: dir });
  assert.equal(result.ok, true, result.error);
  for (const second of [2, 4]) {
    const middle = pixel(request.outputPath, second);
    assert.ok(middle[0] > 80 && middle[2] > 80, `join at ${second}s: ${middle}`);
  }
  const last = pixel(request.outputPath, 5);
  assert.ok(last[0] > 225 && last[2] < 15, `third clip remains at five seconds: ${last}`);
  const raw = run(['-i', request.outputPath, '-an', '-vf', 'scale=2:2', '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-']);
  assert.equal(raw.length / 12, 180);
});

test('B-roll covering half a dissolve stays visible while the uncovered half renders', { timeout: 120000 }, async () => {
  const request = payload('b-roll-over-join', [video('red', 0, { trackRow: 1 }),
    video('green', 1.6, { startSeconds: 0, durationSeconds: .4, trackRow: 0, hasAudio: false }),
    video('blue', 2, { trackRow: 1 })], [join('dissolve')]);
  const result = await renderTimeline(request, { baseDir: dir });
  assert.equal(result.ok, true, result.error);
  const covered = pixel(request.outputPath, 1.8), uncovered = pixel(request.outputPath, 2.1);
  assert.ok(covered[1] > 100 && covered[0] < 30 && covered[2] < 30, `B-roll covers the join: ${covered}`);
  assert.ok(uncovered[0] > 30 && uncovered[2] > 30, `uncovered join blends both shots: ${uncovered}`);
});

// The colors change at the exact source times of the joins. A blend of the
// wrong source windows can therefore not pass as a correctly mapped dissolve.
function compoundSourceAssets() {
  for (const [name, base, next, second] of [['marker-red', 'red', 'lime', 3], ['marker-blue', 'blue', 'white', 1]]) {
    const file = source(`${name}.mp4`);
    if (!fs.existsSync(file)) run(['-f', 'lavfi', '-i', `color=c=${base}:s=320x180:r=30`,
      '-vf', `drawbox=color=${next}:t=fill:enable='gte(t,${second})'`, '-t', '4',
      '-c:v', 'libx264', '-crf', '12', '-pix_fmt', 'yuv420p', file]);
  }
  return ['marker-red', 'marker-blue'].map(id => ({ id, path: source(`${id}.mp4`), kind: 'video',
    name: id, durationFrames: 120, hasAudio: false }));
}
const timelineClip = (id, kind, startFrame, durationFrames, extra = {}) => ({ id, kind, name: id, trackId: 'v1',
  startFrame, durationFrames, trimBefore: 0, volume: 1, ...extra });
async function renderMappedCompound(name, clips, transitions, sequences, expectedFrames, cutFrame) {
  const assets = compoundSourceAssets();
  const flat = flattenCompounds(clips, sequences);
  const mapped = exportTransitionsForRender(clips, transitions, sequences, flat);
  assert.equal(mapped.length, 1);
  const request = { ...payload(name, [], []), ...timelineExportPayload(flat, assets,
    [{ id: 'v1', kind: 'video' }, { id: 'v2', kind: 'video' }], 30, mapped) };
  const result = await renderTimeline(request, { baseDir: dir });
  assert.equal(result.ok, true, result.error);
  const raw = run(['-i', request.outputPath, '-an', '-vf', 'scale=2:2', '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-']);
  assert.equal(raw.length / 12, expectedFrames);
  const middle = pixel(request.outputPath, cutFrame / 30);
  assert.ok(middle[0] > 90 && middle[0] < 175 && middle[1] > 220 && middle[2] > 90 && middle[2] < 175,
    `mapped join borrows outgoing green at source3s and incoming white at source1s: ${middle}`);
  const after = pixel(request.outputPath, (cutFrame + mapped[0].durationFrames / 2 + 2) / 30);
  assert.ok(after.every(value => value > 225), `incoming source resumes after the same join: ${after}`);
  observations.push({ kind: name, output: request.outputPath, frames: expectedFrames, cutFrame, middle, after, mapped, flat });
  fs.writeFileSync(source('report.json'), JSON.stringify({ directory: dir, observations }, null, 2));
  return mapped;
}

test('nested 2x compound renders its trimmed source handles on the rounded frame grid', { timeout: 120000 }, async () => {
  const inner = { id: 'inner', tracks: [], clips: [
    timelineClip('a', 'video', 0, 60, { trimBefore: 30, assetId: 'marker-red' }),
    timelineClip('b', 'video', 60, 60, { trimBefore: 30, assetId: 'marker-blue' }),
  ], transitions: [{ id: 'inside', kind: 'dissolve', fromClipId: 'a', toClipId: 'b', durationFrames: 20 }] };
  const middle = { id: 'middle', tracks: [], transitions: [], clips: [timelineClip('nested', 'compound', 0, 120, { sequenceId: 'inner' })] };
  const clips = [timelineClip('outer', 'compound', 0, 45, { sequenceId: 'middle', trimBefore: 15, playbackRate: 2 })];
  const mapped = await renderMappedCompound('nested-2x', clips, [], [inner, middle], 45, 23);
  assert.equal(mapped[0].durationFrames, 10);
  assert.equal(mapped[0].fromClipId, 'outer:nested:a');
  assert.equal(mapped[0].toClipId, 'outer:nested:b');
});

test('cross-compound boundary renders the mapped shot handles without moving either programme segment', { timeout: 120000 }, async () => {
  const left = { id: 'left-seq', tracks: [], transitions: [], clips: [timelineClip('a', 'video', 0, 120, { assetId: 'marker-red' })] };
  const right = { id: 'right-seq', tracks: [], transitions: [], clips: [timelineClip('b', 'video', 0, 120, { assetId: 'marker-blue', trackId: 'v2' })] };
  const clips = [timelineClip('left', 'compound', 0, 60, { sequenceId: left.id, trimBefore: 30 }),
    timelineClip('right', 'compound', 60, 60, { sequenceId: right.id, trimBefore: 30 })];
  const mapped = await renderMappedCompound('compound-boundary', clips,
    [{ id: 'boundary', kind: 'dissolve', fromClipId: 'left', toClipId: 'right', durationFrames: 30 }], [left, right], 120, 60);
  assert.equal(mapped[0].compoundBoundary, true);
  assert.equal(mapped[0].fromClipId, 'left:a');
  assert.equal(mapped[0].toClipId, 'right:b');
});

for (const exportFps of [30, 60]) {
  test(`complete section edges render a real dissolve with held handles at ${exportFps} fps`, { timeout: 120000 }, async () => {
    const assets = compoundSourceAssets();
    const sequences = ['left', 'right'].map((id, i) => ({ id, tracks: [], transitions: [], clips: [
      timelineClip(i ? 'b' : 'a', 'video', 0, 60, { assetId: i ? 'marker-blue' : 'marker-red', trimBefore: 30 }),
    ] }));
    const clips = [timelineClip('left', 'compound', 0, 60, { sequenceId: 'left' }),
      timelineClip('right', 'compound', 60, 60, { sequenceId: 'right' })];
    const flat = flattenCompounds(clips, sequences);
    const mapped = exportTransitionsForRender(clips, [join('dissolve')].map(j => ({ ...j, fromClipId: 'left', toClipId: 'right' })), sequences, flat);
    const request = { ...payload(`held-section-${exportFps}`, [], []), fps: exportFps, timelineFps: 30,
      ...timelineExportPayload(flat, assets, [{ id: 'v1', kind: 'video' }], 30, mapped) };
    const result = await renderTimeline(request, { baseDir: dir });
    assert.equal(result.ok, true, result.error);
    const raw = run(['-i', request.outputPath, '-an', '-vf', 'scale=2:2', '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-']);
    assert.equal(raw.length / 12, 4 * exportFps);
    const middle = pixel(request.outputPath, 2);
    // The left shot ends BEFORE the source turns green; the right starts AFTER
    // the source turns white. Borrowing either adjacent shot gives wrong colors.
    assert.ok(middle[0] > 225 && middle[1] > 80 && middle[1] < 175 && middle[2] > 80 && middle[2] < 175,
      `edge hold blends outgoing red with incoming white, never adjacent green/blue: ${middle}`);
    assert.ok(pixel(request.outputPath, 3).every(value => value > 225));
  });
}

test('incoming media with no preroll holds its first frame without shifting audio', { timeout: 120000 }, async () => {
  const request = payload('no-preroll', [video('red', 0), video('blue', 2, { startSeconds: 0 })], [join('dissolve')]);
  const result = await renderTimeline(request, { baseDir: dir });
  assert.equal(result.ok, true, result.error);
  durationAndFrames(request.outputPath);
  const middle = pixel(request.outputPath, 2);
  assert.ok(middle[0] > 90 && middle[2] > 90, `visible dissolve: ${middle}`);
  assert.ok(amplitudes(request.outputPath, 1.8)[1] < .005, 'incoming sound never leaks into held picture frames');
  assert.ok(amplitudes(request.outputPath, 2.2)[1] > .07, 'incoming sound starts on the original cut');
});

test('unsupported geometry refuses before creating a misleading hard-cut export', async () => {
  for (const [name, clips, joins, reason] of [
    ['missing endpoint', [video('red', 0)], [join('dissolve')], /endpoint/i],
    ['different rows', [video('red', 0), video('blue', 2, { trackRow: 2 })], [join('dissolve')], /adjacent|track/i],
    ['gap', [video('red', 0), video('blue', 3)], [join('dissolve')], /adjacent/i],
    ['outgoing window past source', [video('red', 0, { startSeconds: 4, sourceDurationSeconds: 4 }), video('blue', 2)], [join('dissolve')], /source/i],
    ['masked layer', [video('red', 0, { overlayPicture: true }), video('blue', 2)], [join('dissolve')], /mask/i],
    ['picture overlap', [video('red', 0), video('blue', 2), video('red', 1.8, { id: 'cover', trackRow: 0 })], [join('dissolve')], /overlap/i],
    ['unknown transition', [video('red', 0), video('blue', 2)], [join('not-real')], /invalid/i],
  ]) {
    const request = payload(`refuse-${name.replaceAll(' ', '-')}`, clips, joins);
    const result = await renderTimeline(request, { baseDir: dir });
    assert.equal(result.ok, false, name);
    assert.match(result.error, reason, name);
    assert.equal(fs.existsSync(request.outputPath), false, name);
  }
});
