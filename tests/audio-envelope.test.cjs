// Audio fades + volume keys: preview curve (src/edit/clipGain.ts) == export
// curve (electron/clipGain.cjs), store edits, and a real FFmpeg export.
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
    contents: `export * from './src/edit/clipGain';
  export { timelineExportPayload } from './src/media/timelineExport';
  export { rescaleClip } from './src/edit/timelineFps';
  export { useProjectStore } from './src/store/projectStore';`,
    resolveDir: root,
  },
  bundle: true, platform: 'node', format: 'cjs', write: false, logLevel: 'silent',
  define: { 'import.meta.env': '{}' },
});
const mod = new Module(path.join(__dirname, 'audio-envelope-bundle.cjs'), module);
mod.filename = path.join(__dirname, 'audio-envelope-bundle.cjs');
mod.paths = Module._nodeModulePaths(root);
mod._compile(bundle.outputFiles[0].text, mod.filename);
const G = mod.exports;
const CG = require('../electron/clipGain.cjs');

const FPS = 30;
const base = { id: 'A', name: 'A', kind: 'audio', assetId: 'p', trackId: 'a1', startFrame: 0, durationFrames: 150, trimBefore: 0, volume: 1, playbackRate: 1 };
const shaped = {
  ...base, fadeIn: 30, fadeOut: 45,
  keyframes: [{ at: 40, gain: 1, ease: 'in-out' }, { at: 80, gain: 0.25 }, { at: 100, gain: 0.25 }, { at: 120, gain: 1.5 }],
};

test('preview and export envelopes agree everywhere (with and without transition edges)', () => {
  const fields = { ...G.envelopeExportFields(shaped, FPS), bodySeconds: shaped.durationFrames / FPS };
  assert.equal(fields.fadeInSeconds, 1);
  assert.equal(fields.fadeOutSeconds, 1.5);
  assert.equal(fields.gainKeys.length, 4);
  for (const opts of [{}, { skipIn: true }, { skipOut: true }]) {
    for (let f = -5; f <= 155; f += 0.5) {
      const a = G.clipEnvelopeGain(shaped, f, opts);
      const b = CG.envelopeGainAt(fields, f / FPS, opts);
      assert.ok(Math.abs(a - b) < 1e-9, `${JSON.stringify(opts)} f=${f}: ${a} vs ${b}`);
    }
  }
  assert.equal(G.clipEnvelopeGain(shaped, 0), 0);
  assert.equal(G.clipEnvelopeGain(shaped, 15), 0.5);
  assert.equal(G.clipEnvelopeGain(shaped, 90), 0.25);
  assert.equal(G.clipEnvelopeGain(base, 70), 1);
  assert.deepEqual(G.envelopeExportFields(base, FPS), {});
  assert.equal(CG.envelopeFilter({ bodySeconds: 5 }), null);
});

test('the ffmpeg expression evaluates to the same curve (real FFmpeg)', async (t) => {
  const { ffmpegPath } = require('../electron/render.cjs');
  const ffmpeg = await ffmpegPath();
  if (!ffmpeg || spawnSync(ffmpeg, ['-version']).status !== 0) return t.skip('ffmpeg not available');
  const fields = { ...G.envelopeExportFields(shaped, FPS), bodySeconds: 5 };
  for (const offset of [0, 0.4]) {
    const filter = CG.envelopeFilter(fields, { offsetSeconds: offset });
    // Constant 0.5 signal, 1 kHz sample rate so each sample is 1 ms.
    const raw = execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', `aevalsrc=0.5:s=1000:d=${5 + offset}`,
      '-af', `asetnsamples=n=1,${filter}`, '-f', 'f32le', '-acodec', 'pcm_f32le', '-'], { maxBuffer: 64 * 1024 * 1024 });
    const samples = new Float32Array(raw.buffer, raw.byteOffset, raw.length / 4);
    let worst = 0;
    for (let i = 0; i < samples.length; i += 7) {
      const local = i / 1000 - offset;
      const want = 0.5 * CG.envelopeGainAt(fields, local);
      worst = Math.max(worst, Math.abs(samples[i] - want));
    }
    assert.ok(worst < 2e-3, `offset ${offset}: worst ${worst}`);
  }
});

test('store: fades clamp, split keeps each fade on its own end, keys add at the playhead, fps rescale', () => {
  const S = G.useProjectStore;
  S.setState({ clips: [{ ...base }], tracks: [{ id: 'a1', name: 'A1', kind: 'audio', locked: false, muted: false }], playhead: 0, selectedClipId: 'A', selectedClipIds: ['A'] });
  S.getState().setClipsFades(['A'], { fadeIn: 20, fadeOut: 999 });
  let c = S.getState().clips[0];
  assert.equal(c.fadeIn, 20);
  assert.equal(c.fadeOut, 150);
  S.getState().setClipsFades(['A'], { fadeOut: 30 });
  S.setState({ playhead: 60 });
  S.getState().toggleGainKeyframe(['A']);
  S.setState({ playhead: 90 });
  S.getState().setClipsGainAtPlayhead(['A'], 0.5);
  c = S.getState().clips[0];
  assert.deepEqual(G.gainKeys(c).map((k) => [k.at, k.gain]), [[60, 1], [90, 0.5]]);
  const before = (f) => G.clipEnvelopeGain(c, f);
  S.setState({ playhead: 75 });
  S.getState().splitClipAtPlayhead();
  const parts = S.getState().clips.slice().sort((a, b) => a.startFrame - b.startFrame);
  assert.equal(parts.length, 2);
  {
    assert.equal(parts[0].fadeIn, 20);
    assert.equal(parts[0].fadeOut, undefined);
    assert.equal(parts[1].fadeIn, undefined);
    assert.equal(parts[1].fadeOut, 30);
    // Volume keys continue across the cut exactly (fades aside).
    for (const f of [70, 80, 100]) {
      const p = f < 75 ? parts[0] : parts[1];
      assert.ok(Math.abs(G.sampleGain(p, f - p.startFrame) - G.sampleGain(c, f)) < 1e-9, `gain@${f}`);
    }
  }
  const r = G.rescaleClip({ ...c, fadeIn: 30, fadeOut: 15 }, 2);
  assert.equal(r.fadeIn, 60);
  assert.equal(r.fadeOut, 30);
  assert.ok(before(0) === 0);
  S.getState().clearGainKeyframes(S.getState().clips.map((x) => x.id));
  assert.ok(S.getState().clips.every((x) => !G.gainKeys(x).length));
});

test('export: fades and volume keys are heard where the preview puts them (real FFmpeg)', async (t) => {
  const { ffmpegPath, renderTimeline } = require('../electron/render.cjs');
  const ffmpeg = await ffmpegPath();
  if (!ffmpeg || spawnSync(ffmpeg, ['-version']).status !== 0) return t.skip('ffmpeg not available');
  fs.mkdirSync(path.join(root, 'scratch'), { recursive: true });
  const dir = fs.mkdtempSync(path.join(root, 'scratch', 'audio-env-'));
  const run = (args) => execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', ...args], { maxBuffer: 256 * 1024 * 1024 });
  const src = path.join(dir, 'tone.mp4');
  run(['-f', 'lavfi', '-i', 'color=c=gray:s=160x90:r=30', '-f', 'lavfi', '-i', 'aevalsrc=0.5*sin(2*PI*1000*t):s=48000',
    '-t', '6', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'pcm_s16le', '-shortest', path.join(dir, 'tone.mov')]);
  fs.renameSync(path.join(dir, 'tone.mov'), src.replace('.mp4', '.mov'));
  const movie = src.replace('.mp4', '.mov');
  const clip = { ...shaped, kind: 'video', assetId: 'm', trackId: 'v1' };
  const assets = [{ id: 'm', name: 'm', kind: 'video', path: movie, hasAudio: true, durationFrames: 180 }];
  const payload = {
    ...G.timelineExportPayload([clip], assets, [{ id: 'v1', kind: 'video' }], FPS),
    outputPath: path.join(dir, 'out.mov'), width: 160, height: 90, canvasWidth: 160, timelineFps: FPS, fps: FPS,
    quality: 80, format: 'mov', encoder: 'libx264', jobId: 'audio-env',
  };
  const res = await renderTimeline(payload, { baseDir: dir });
  assert.ok(res.ok, res.error);
  const pcm = run(['-i', payload.outputPath, '-map', '0:a:0', '-ac', '1', '-ar', '48000', '-f', 'f32le', '-acodec', 'pcm_f32le', '-']);
  const s = new Float32Array(pcm.buffer, pcm.byteOffset, pcm.length / 4);
  const rms = (sec) => {
    const a = Math.round((sec - 0.02) * 48000), b = Math.round((sec + 0.02) * 48000);
    let sum = 0;
    for (let i = a; i < b; i++) sum += s[i] * s[i];
    return Math.sqrt(sum / (b - a));
  };
  const full = 0.5 / Math.SQRT2;
  const rows = [];
  for (const sec of [0.5, 1.2, 2.0, 2.4, 3.0, 3.5, 3.8, 4.3]) {
    const want = full * G.clipEnvelopeGain(clip, sec * FPS);
    const got = rms(sec);
    rows.push({ sec, want: +want.toFixed(4), got: +got.toFixed(4) });
    assert.ok(Math.abs(got - want) < 0.03 + want * 0.08, `t=${sec}: want ${want} got ${got}`);
  }
  console.table(rows);
  fs.rmSync(dir, { recursive: true, force: true });
});
