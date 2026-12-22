const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { transformSync } = require('esbuild');
const render = require('../electron/render.cjs');
const { renderTimed, exportFrameMapper } = require('../electron/render-timed.cjs');

const m = { exports: {} };
new Function('module', 'exports', 'require', transformSync(fs.readFileSync('src/media/exportOptions.ts', 'utf8'), { loader: 'ts', format: 'cjs' }).code)(m, m.exports, require);
const opts = m.exports;

test('Same as video: uniform rate exports exactly, mixed exports at the highest, none uses the timeline', () => {
  assert.deepEqual(opts.resolveExportFps('same', [60], 30), { fps: 60, mixed: false, fromSource: true });
  assert.deepEqual(opts.resolveExportFps('same', [30, 60], 30), { fps: 60, mixed: true, fromSource: true });
  assert.deepEqual(opts.resolveExportFps('same', [], 30), { fps: 30, mixed: false, fromSource: false });
  assert.equal(opts.resolveExportFps(24, [60], 30).fps, 24);
});

test('recommended bitrate scales with size, rate and codec', () => {
  assert.equal(opts.recommendedBitrateMbps(3840, 2160, 60, 'h264'), 60);
  assert.equal(opts.recommendedBitrateMbps(1920, 1080, 30, 'h264'), 8);
  assert.equal(opts.recommendedBitrateMbps(3840, 2160, 60, 'hevc'), 36);
});

test('audio choices follow the container', () => {
  assert.deepEqual(opts.audioOptionsFor('mp4').map((a) => a.id), ['aac']);
  assert.deepEqual(opts.audioOptionsFor('mov').map((a) => a.id), ['aac', 'pcm16', 'pcm24']);
  assert.deepEqual(opts.audioOptionsFor('webm').map((a) => a.id), ['opus']);
});

test('encoder args: bitrate mode, quality mode, HEVC tag, ProRes pix fmt, audio', () => {
  assert.deepEqual(render.encoderArgs('libx264', 70, 'mp4', { videoBitrateMbps: 35 }),
    ['-c:v', 'libx264', '-preset', 'medium', '-b:v', '35M', '-maxrate', '52.5M', '-bufsize', '70M']);
  assert.deepEqual(render.encoderArgs('libx264', 70, 'mp4', {}), ['-c:v', 'libx264', '-preset', 'medium', '-crf', '19']);
  assert.deepEqual(render.encoderArgs('hevc_nvenc', 70, 'mp4', { videoBitrateMbps: 50 }).slice(0, 2), ['-c:v', 'hevc_nvenc']);
  assert.ok(render.encoderArgs('hevc_nvenc', 70, 'mp4', { videoBitrateMbps: 50 }).includes('50M'));
  assert.deepEqual(render.containerFlags('mp4', { encoder: 'libx265' }), ['-tag:v', 'hvc1', '-movflags', '+faststart']);
  assert.equal(render.pixFmtFor('prores_ks'), 'yuv422p10le');
  assert.deepEqual(render.audioArgs('mp4', { audioCodec: 'aac', audioBitrateK: 320, sampleRate: 44100 }), ['-c:a', 'aac', '-b:a', '320k', '-ar', '44100', '-ac', '2']);
  assert.deepEqual(render.audioArgs('mov', { audioCodec: 'pcm24' }), ['-c:a', 'pcm_s24le', '-ar', '48000', '-ac', '2']);
  assert.deepEqual(render.audioArgs('mp4', { audioCodec: 'pcm24' }).slice(0, 2), ['-c:a', 'aac']); // mp4 cannot carry PCM
  assert.deepEqual(render.audioArgs('webm', { audioBitrateK: 128 }), ['-c:a', 'libopus', '-b:a', '128k', '-ar', '48000', '-ac', '2']);
  assert.equal(render.normalizeVideoCodec('prores', 'mp4'), 'h264');
  assert.equal(render.normalizeVideoCodec('hevc', 'webm'), 'vp9');
});

test('timeline frames map onto a different export rate without breaking cuts', () => {
  const f = exportFrameMapper({ timelineFps: 24 }, 30);
  assert.deepEqual([f(0), f(24), f(48), f(25)], [0, 30, 60, 31]);
  const g = exportFrameMapper({ timelineFps: 30 }, 60);
  assert.deepEqual([g(90), g(135)], [180, 270]);
  assert.equal(exportFrameMapper({ timelineFps: 30 }, 30), null);
  assert.equal(exportFrameMapper({}, 60), null);
});

test('chosen fps / bitrate / codecs reach every ffmpeg call', async () => {
  const calls = [];
  const run = async (_bin, args) => {
    calls.push(args);
    const out = args[args.length - 1];
    if (typeof out === 'string' && /\.(mp4|mov|webm|wav)$/.test(out)) {
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.writeFileSync(out, 'x');
    }
    return { code: 0, stdout: '', stderr: '' };
  };
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ct-export-'));
  const renderPicture = async (payload) => {
    calls.push(['<picture>', JSON.stringify({ fps: payload.fps, videoBitrateMbps: payload.videoBitrateMbps, encoder: payload.encoder, clips: payload.clips.map((c) => c.durationSeconds) })]);
    fs.writeFileSync(payload.outputPath, 'x');
    return { ok: true };
  };
  const res = await renderTimed({
    outputPath: path.join(outDir, 'out.mp4'), format: 'mp4', keepIntermediates: true, fps: 60, timelineFps: 30, width: 1920, height: 1080,
    videoCodec: 'hevc', videoBitrateMbps: 50, audioCodec: 'aac', audioBitrateK: 320, sampleRate: 48000,
    clips: [
      { id: 'a', kind: 'video', sourcePath: 'C:/a.mp4', timelineStartSeconds: 0, timelineStartFrame: 0, timelineFrames: 90, startSeconds: 0, durationSeconds: 3, hasAudio: true },
      { id: 'b', kind: 'video', sourcePath: 'C:/b.mp4', timelineStartSeconds: 3, timelineStartFrame: 90, timelineFrames: 45, startSeconds: 0, durationSeconds: 1.5, hasAudio: true },
    ],
  }, {
    run, ffmpegPath: async () => 'ffmpeg', detectEncoder: async () => 'libx264', detectWebmEncoder: async () => null,
    detectEncoderFor: async (_b, codec) => (codec === 'hevc' ? 'libx265' : 'libx264'),
    normalizeVideoCodec: render.normalizeVideoCodec, pixFmtFor: render.pixFmtFor,
    encoderArgs: render.encoderArgs, audioArgs: render.audioArgs, containerFlags: render.containerFlags,
    atempoChain: () => [], renderPicture, baseDir: outDir,
  });
  assert.equal(res.ok, true, res.error);
  const picture = JSON.parse(calls.find((c) => c[0] === '<picture>')[1]);
  assert.equal(picture.fps, 60);
  assert.equal(picture.encoder, 'libx265');
  assert.equal(picture.videoBitrateMbps, 50);
  const mux = calls.find((c) => c.includes('-c:v') && c.includes('copy'));
  const joined = mux.join(' ');
  assert.match(joined, /-c:a aac -b:a 320k -ar 48000/);
  assert.match(joined, /-tag:v hvc1/);
  // ffmpeg 7+ reads graph files with "-/filter_complex"; older builds use -filter_complex_script.
  const mix = calls.find((c) => c.includes('[mix]') && (c.includes('-filter_complex_script') || c.includes('-/filter_complex')));
  const flag = mix.includes('-/filter_complex') ? '-/filter_complex' : '-filter_complex_script';
  const script = fs.readFileSync(mix[mix.indexOf(flag) + 1], 'utf8');
  // Clip b starts at timeline frame 90 @30 = 3.000 s -> sample 144000 at the 60 fps export.
  assert.match(script, /adelay=144000S/);
  console.log('mux args:', joined);
});

test('a title extending beyond the last source keeps the final picture frames', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ct-title-tail-'));
  let picture;
  try {
    const result = await renderTimed({ outputPath: path.join(dir, 'out.mp4'), fps: 30, encoder: 'libx264',
      clips: [{ kind: 'video', sourcePath: 'source.mp4', timelineStartSeconds: 0,
        startSeconds: 0, durationSeconds: 1, hasAudio: false }],
      overlays: [{ kind: 'text', startFrame: 30, durationFrames: 30 }],
    }, {
      ffmpegPath: async () => 'ffmpeg', encoderArgs: render.encoderArgs, audioArgs: render.audioArgs,
      containerFlags: render.containerFlags, atempoChain: render.atempoChain,
      run: async (_bin, args) => {
        const out = args.at(-1);
        if (/\.(mp4|wav)$/.test(out)) fs.writeFileSync(out, 'x');
        return { code: 0, stderr: '' };
      },
      renderPicture: async (payload) => {
        picture = payload.clips;
        fs.writeFileSync(payload.outputPath, 'x');
        return { ok: true };
      },
      renderOverlays: async () => ({ ranges: [] }), baseDir: dir,
    });
    assert.equal(result.ok, true, result.error);
    assert.deepEqual(picture.map(c => c.durationSeconds), [1, 1]);
    assert.equal(result.durationSeconds, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
