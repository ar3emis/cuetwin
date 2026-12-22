const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { renderTimeline, ffmpegPath } = require('../electron/render.cjs');

test('0.01x, sub-frame source windows and following clips retain picture and timing', async () => {
  const bin = await ffmpegPath();
  assert.ok(bin);
  const dir = fs.mkdtempSync(path.resolve('scratch/slow-export-'));
  const run = args => execFileSync(bin, ['-hide_banner', '-loglevel', 'error', '-y', ...args], { windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
  const sourcePath = path.join(dir, 'red.mp4');
  run(['-f', 'lavfi', '-i', 'color=red:s=160x90:r=30', '-t', '3', '-c:v', 'libx264', sourcePath]);
  for (const fps of [30, 60]) {
    const outputPath = path.join(dir, `slow-${fps}.mp4`);
    const clips = [
      { timelineStartSeconds: 0, durationSeconds: 0.03, playbackRate: 0.01 },
      { timelineStartSeconds: 3, durationSeconds: 0.01, playbackRate: 0.01 },
      { timelineStartSeconds: 4, durationSeconds: 1, playbackRate: 1 },
    ].map(c => ({ ...c, sourcePath, kind: 'video', startSeconds: 1 / 30, hasAudio: false }));
    const result = await renderTimeline({ clips, outputPath, width: 160, height: 90, fps,
      timelineFps: fps, encoder: 'libx264', format: 'mp4', jobId: `slow-${fps}` }, { baseDir: dir });
    assert.ok(result.ok, result.error);
    const raw = run(['-i', outputPath, '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-']);
    const bytes = 160 * 90 * 3;
    assert.equal(raw.length / bytes, 5 * fps, 'exact timeline length');
    for (let f = 0; f < 5 * fps; f++) {
      const offset = f * bytes + (45 * 160 + 80) * 3;
      assert.ok(raw[offset] > 180 && raw[offset + 1] < 60, `fps ${fps}, frame ${f}: red picture must remain visible`);
    }
  }
});
