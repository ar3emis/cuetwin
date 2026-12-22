const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const render = require('../electron/render.cjs');
const { renderTimed } = require('../electron/render-timed.cjs');
const { ffmpegPath, ffprobePath } = require('../electron/media.cjs');

test('held titles stay above image overlays and copied suffix keeps the exact video length', async () => {
  const ffmpeg = await ffmpegPath();
  const ffprobe = await ffprobePath();
  assert.ok(ffmpeg && ffprobe);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cuetwin-static-title-'));
  const source = path.join(dir, 'source.mp4');
  const overlays = path.join(dir, 'overlays');
  const pattern = path.join(overlays, 'ov-%06d.png');
  const image = path.join(overlays, 'ov-000035.png');
  const still = path.join(dir, 'still.png');
  const output = path.join(dir, 'output.mp4');
  const command = (args) => execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', ...args],
    { windowsHide: true, maxBuffer: 2 ** 20 });
  try {
    fs.mkdirSync(overlays);
    command(['-f', 'lavfi', '-i', 'color=c=blue:s=160x90:r=30', '-frames:v', '1350',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', source]);
    command(['-f', 'lavfi', '-i', 'color=c=green:s=160x90', '-frames:v', '1', still]);
    command(['-f', 'lavfi', '-i', 'color=c=red:s=160x90', '-frames:v', '20', '-start_number', '15', pattern]);
    command(['-f', 'lavfi', '-i', 'color=c=red:s=160x90', '-frames:v', '1', image]);
    command(['-f', 'lavfi', '-i', 'color=c=red:s=160x90', '-frames:v', '20', '-start_number', '85', pattern]);
    const result = await renderTimed({
      outputPath: output, width: 160, height: 90, fps: 30, encoder: 'libx264', format: 'mp4', keepIntermediates: true,
      clips: [{ id: 'video', kind: 'video', sourcePath: source, timelineStartSeconds: 0,
        startSeconds: 0, durationSeconds: 45, playbackRate: 1, hasAudio: false }],
      overlays: [{ kind: 'text', startFrame: 15, durationFrames: 90, textMotion: 'rise' }],
      imageOverlays: [{ sourcePath: still, startSeconds: 0, durationSeconds: 5 }],
    }, {
      run: async (_bin, args) => {
        try { command(args); return { code: 0, stderr: '' }; }
        catch (error) { return { code: error.status || 1, stderr: String(error.stderr || error.message) }; }
      },
      ffmpegPath: async () => ffmpeg,
      detectEncoder: async () => 'libx264', detectWebmEncoder: async () => null,
      encoderArgs: render.encoderArgs, audioArgs: render.audioArgs, containerFlags: render.containerFlags,
      pixFmtFor: render.pixFmtFor, pictureExtFor: render.pictureExtFor,
      atempoChain: render.atempoChain, renderPicture: render.renderTimeline, baseDir: dir,
      renderOverlays: async () => ({ ranges: [
        { start: 15, count: 20, pattern },
        { start: 35, count: 50, static: true, imagePath: image },
        { start: 85, count: 20, pattern },
      ] }),
    });
    assert.equal(result.ok, true, result.error);
    const workDir = path.join(dir, 'cuetwin-render', fs.readdirSync(path.join(dir, 'cuetwin-render'))[0]);
    assert.ok(fs.existsSync(path.join(workDir, 'picture-title-suffix.mp4')), 'unchanged suffix was copied');
    const frames = JSON.parse(execFileSync(ffprobe, ['-v', 'error', '-select_streams', 'v:0', '-count_frames',
      '-show_entries', 'stream=nb_read_frames,duration', '-of', 'json', output], { windowsHide: true }));
    assert.equal(Number(frames.streams[0].nb_read_frames), 1350);
    assert.ok(Math.abs(Number(frames.streams[0].duration) - 45) < 0.01);
    const rgb = (n) => [...command(['-i', output, '-vf', `select=eq(n\\,${n}),scale=1:1`,
      '-frames:v', '1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-'])];
    const before = rgb(14), title = rgb(30), held = rgb(60), after = rgb(105), pastSplice = rgb(300);
    assert.ok(before[1] > 90 && before[0] < 70, `image before title: ${before}`);
    assert.ok(title[0] > 170 && title[2] < 70, `title: ${title}`);
    assert.ok(held[0] > 170 && held[2] < 70, `held: ${held}`);
    assert.ok(after[1] > 90 && after[0] < 70, `image after title: ${after}`);
    assert.ok(pastSplice[2] > 170 && pastSplice[0] < 70, `past splice: ${pastSplice}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
