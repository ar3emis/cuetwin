/**
 * Titles stay on their frames across clips with different colour tags.
 *
 * 2026-10-29: the Tripo + Astra end card (12 s) vanished after ~5 s in every
 * export. The picture run is joined with `-c copy`, and its segments kept
 * their sources' colour tags: full-range BT.601 renders next to limited
 * BT.709 screen recordings. FFmpeg 8 rebuilds the title pass's filter graph
 * at each such change, and the title inputs lose their place - the card ran
 * ahead and faded out over the next shot. Every segment now leaves the
 * renderer as limited-range BT.709, so the joined picture never changes.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const render = require('../electron/render.cjs');
const { renderTimed } = require('../electron/render-timed.cjs');
const { ffmpegPath, ffprobePath } = require('../electron/media.cjs');

const W = 160, H = 90, FPS = 30;
const TITLE_START = 30, TITLE_FRAMES = 140;

test('a title keeps its timing over clips whose colour range and matrix differ', async () => {
  const ffmpeg = await ffmpegPath();
  const ffprobe = await ffprobePath();
  assert.ok(ffmpeg && ffprobe, 'A working FFmpeg is required.');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cuetwin-title-colour-'));
  try {
    const command = (args) => execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', ...args],
      { windowsHide: true, maxBuffer: 2 ** 26 });
    // Like the PIL renders: full range, BT.601 matrix.
    const full = path.join(dir, 'full-range-601.mp4');
    command(['-f', 'lavfi', '-i', `color=c=gray:s=${W}x${H}:r=${FPS}`, '-t', '3', '-c:v', 'libx264',
      '-pix_fmt', 'yuvj420p', '-color_range', 'pc', '-colorspace', 'bt470bg', full]);
    // Like the OBS screen recordings: limited range, BT.709.
    const limited = path.join(dir, 'limited-709.mkv');
    command(['-f', 'lavfi', '-i', `color=c=gray:s=${W}x${H}:r=${FPS}`, '-t', '3', '-c:v', 'libx264',
      '-pix_fmt', 'yuv420p', '-color_range', 'tv', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', limited]);
    // Title frames whose red channel names the frame they belong to.
    const frames = path.join(dir, 'overlays');
    fs.mkdirSync(frames);
    const pattern = path.join(frames, 'ov-%06d.png');
    command(['-f', 'lavfi', '-i', `color=c=black:s=${W}x${H}:r=${FPS},format=rgb24,geq=r='40+N':g='0':b='0'`,
      '-frames:v', String(TITLE_FRAMES), '-start_number', String(TITLE_START), pattern]);

    const clip = (id, sourcePath, at) => ({ id, kind: 'video', sourcePath, timelineStartSeconds: at, startSeconds: 0,
      durationSeconds: 2, playbackRate: 1, hasAudio: false });
    const output = path.join(dir, 'out.mp4');
    const result = await renderTimed({
      jobId: 'title-colour-test', outputPath: output, width: W, height: H, fps: FPS, encoder: 'libx264', format: 'mp4', quality: 100,
      clips: [clip('a', full, 0), clip('b', limited, 2), clip('c', full, 4)],
      overlays: [{ kind: 'text', startFrame: TITLE_START, durationFrames: TITLE_FRAMES, preset: 'ctacard' }],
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
      renderOverlays: async () => ({ ranges: [{ start: TITLE_START, count: TITLE_FRAMES, static: false, pattern }] }),
    });
    assert.equal(result.ok, true, result.error);

    const raw = execFileSync(ffmpeg, ['-v', 'error', '-i', output, '-vf', 'crop=2:2:4:4,scale=1:1,format=rgb24',
      '-f', 'rawvideo', '-'], { windowsHide: true, maxBuffer: 2 ** 22 });
    assert.equal(raw.length / 3, 6 * FPS, 'every timeline frame is in the export');
    const wrong = [];
    for (let f = 0; f < 6 * FPS; f++) {
      const [r, g, b] = raw.subarray(f * 3, f * 3 + 3);
      const inTitle = f >= TITLE_START && f < TITLE_START + TITLE_FRAMES;
      // Gray picture where there is no title; otherwise red names the title frame.
      const shows = Math.abs(r - g) < 12 && Math.abs(g - b) < 12 ? null : r - 40 + TITLE_START;
      if (inTitle ? shows === null || Math.abs(shows - f) > 2 : shows !== null) wrong.push(`${f}:${shows}`);
    }
    assert.deepEqual(wrong, [], `frames showing the wrong title frame (frame:shown) ${wrong.slice(0, 12).join(' ')}`);

    // The joined picture carries one colour signature.
    const tags = execFileSync(ffprobe, ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'frame=color_range,color_space',
      '-of', 'csv=p=0', output], { windowsHide: true, encoding: 'utf8' }).trim().split(/\r?\n/)
      .map((line) => line.split(',').slice(0, 2).join(','));
    assert.deepEqual([...new Set(tags)], ['tv,bt709']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
