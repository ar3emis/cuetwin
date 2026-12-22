const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { renderTimeline } = require('../electron/render.cjs');
const { ffmpegPath, ffprobePath } = require('../electron/media.cjs');

test('centered transition borrows the correct source frames at different playback speeds without shifting duration', async () => {
  const ffmpeg = await ffmpegPath(), ffprobe = await ffprobePath();
  assert.ok(ffmpeg && ffprobe, 'FFmpeg and ffprobe are required for transition validation');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cuetwin-transition-handles-'));
  const run = args => execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', ...args], { windowsHide: true, maxBuffer: 2 ** 20 });
  const sourceA = path.join(dir, 'a.mp4'), sourceB = path.join(dir, 'b.mp4');
  const output = path.join(dir, 'out.mp4');
  try {
    run(['-f', 'lavfi', '-i', 'color=c=red:s=160x90:r=30', '-vf',
      "drawbox=color=yellow:t=fill:enable='gte(t,4)*lt(t,4.5)',drawbox=color=lime:t=fill:enable='gte(t,5)'",
      '-t', '8', '-c:v', 'libx264', '-crf', '12', '-pix_fmt', 'yuv420p', sourceA]);
    run(['-f', 'lavfi', '-i', 'color=c=blue:s=160x90:r=30', '-vf', "drawbox=color=white:t=fill:enable='gte(t,2)'",
      '-t', '4', '-c:v', 'libx264', '-crf', '12', '-pix_fmt', 'yuv420p', sourceB]);
    const payload = { outputPath: output, width: 160, height: 90, fps: 30,
      encoder: 'libx264', quality: 95, format: 'mp4', clips: [
        { id: 'a', kind: 'video', sourcePath: sourceA, timelineStartSeconds: 0, startSeconds: 1,
          durationSeconds: 4, playbackRate: 2, hasAudio: false, trackRow: 0 },
        { id: 'b', kind: 'video', sourcePath: sourceB, sourceDurationSeconds: 4, timelineStartSeconds: 2, startSeconds: 2,
          durationSeconds: 1, playbackRate: .5, hasAudio: false, trackRow: 0 },
      ], transitions: [{ id: 'join', kind: 'dissolve', fromClipId: 'a', toClipId: 'b', durationFrames: 30 }],
    };
    const result = await renderTimeline(payload, { baseDir: dir });
    assert.equal(result.ok, true, result.error);
    const probe = JSON.parse(execFileSync(ffprobe, ['-v', 'error', '-select_streams', 'v:0', '-count_frames',
      '-show_entries', 'stream=nb_read_frames,duration', '-of', 'json', output], { windowsHide: true }));
    assert.equal(Number(probe.streams[0].nb_read_frames), 120);
    assert.ok(Math.abs(Number(probe.streams[0].duration) - 4) < .001);
    const frame = index => [...run(['-i', output, '-vf', `select=eq(n\\,${index}),crop=40:40:60:24,scale=1:1`,
      '-frames:v', '1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-'])];
    const before = frame(44), start = frame(45), middle = frame(60), after = frame(75);
    assert.ok(before[0] > 220 && before[1] < 30 && before[2] < 30, `before transition: ${before}`);
    assert.ok(start[0] > 220 && start[1] > 220 && start[2] < 30, `outgoing source handle at 4s: ${start}`);
    assert.ok(middle[0] > 95 && middle[0] < 155 && middle[1] > 220 && middle[2] > 95 && middle[2] < 155,
      `midpoint mixes outgoing 5s and incoming 2s: ${middle}`);
    assert.ok(after.every(channel => channel > 225), `incoming resumes at source 2.25s: ${after}`);
    const heldOutput = path.join(dir, 'held-tail.mp4');
    const held = await renderTimeline({ ...payload, outputPath: heldOutput,
      clips: [{ ...payload.clips[0], startSeconds: 4.25 }, payload.clips[1]],
    }, { baseDir: dir });
    assert.equal(held.ok, true, held.error);
    assert.equal(Number(JSON.parse(execFileSync(ffprobe, ['-v', 'error', '-select_streams', 'v:0', '-count_frames',
      '-show_entries', 'stream=nb_read_frames', '-of', 'json', heldOutput], { windowsHide: true })).streams[0].nb_read_frames), 120);
    const refused = await renderTimeline({ ...payload, outputPath: path.join(dir, 'past-source.mp4'),
      clips: [{ ...payload.clips[0], startSeconds: 8 }, payload.clips[1]],
    }, { baseDir: dir });
    assert.equal(refused.ok, false);
    assert.match(refused.error, /beyond the end of its source/);
  } finally {
    const root = path.resolve(os.tmpdir());
    assert.ok(path.resolve(dir).startsWith(`${root}${path.sep}`));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
