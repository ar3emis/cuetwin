/**
 * Exports and full disks, with real ffmpeg on tiny clips.
 *
 * 2026-10-08: three 4K exports filled C: and two died in the title pass with
 * a raw "No space left on device" tail. These cover what replaced that: the
 * work folder follows the drive renderScratch picks, each pass drops the copy
 * it replaced, a full output drive moves the finished file instead of losing
 * it, and a pass that does run out of disk says so in one sentence.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const render = require('../electron/render.cjs');
const scratch = require('../electron/renderScratch.cjs');
const { renderTimed } = require('../electron/render-timed.cjs');
const { ffmpegPath, ffprobePath } = require('../electron/media.cjs');

async function fixture(prefix) {
  const ffmpeg = await ffmpegPath();
  const ffprobe = await ffprobePath();
  assert.ok(ffmpeg && ffprobe);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const command = (args) => execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', ...args],
    { windowsHide: true, maxBuffer: 2 ** 20 });
  const source = path.join(dir, 'source.mp4');
  command(['-f', 'lavfi', '-i', 'color=c=blue:s=160x90:r=30', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000',
    '-t', '6', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', source]);
  const overlays = path.join(dir, 'title-frames');
  fs.mkdirSync(overlays);
  const pattern = path.join(overlays, 'ov-%06d.png');
  command(['-f', 'lavfi', '-i', 'color=c=red:s=160x90', '-frames:v', '30', '-start_number', '60', pattern]);
  const frames = (file) => Number(JSON.parse(execFileSync(ffprobe, ['-v', 'error', '-select_streams', 'v:0', '-count_frames',
    '-show_entries', 'stream=nb_read_frames', '-of', 'json', file], { windowsHide: true })).streams[0].nb_read_frames);
  return { ffmpeg, dir, command, source, pattern, frames };
}

/** The same helpers the app passes, with ffmpeg run synchronously and observable. */
function helpers(fx, { onRun, failWhen } = {}) {
  return {
    run: async (_bin, args) => {
      const target = String(args[args.length - 1]);
      onRun?.(target);
      if (failWhen?.(target)) {
        return { code: 1, stderr: '[out#0/mp4 @ 000001f8fda40c80] Error muxing a packet\r\n[out#0/mp4 @ 000001f8fda40c80] Task finished with error code: -28 (No space left on device)\r\nConversion failed!' };
      }
      try { fx.command(args); return { code: 0, stderr: '' }; }
      catch (error) { return { code: error.status || 1, stderr: String(error.stderr || error.message) }; }
    },
    ffmpegPath: async () => fx.ffmpeg,
    detectEncoder: async () => 'libx264', detectWebmEncoder: async () => null,
    encoderArgs: render.encoderArgs, audioArgs: render.audioArgs, containerFlags: render.containerFlags,
    pixFmtFor: render.pixFmtFor, pictureExtFor: render.pictureExtFor,
    atempoChain: render.atempoChain, renderPicture: render.renderTimeline, baseDir: fx.dir,
    renderOverlays: async () => ({ ranges: [{ start: 60, count: 30, pattern: fx.pattern }] }),
  };
}

function timeline(fx, output, extra = {}) {
  return {
    jobId: 'export-disk-test', outputPath: output, width: 160, height: 90, fps: 30, encoder: 'libx264', format: 'mp4',
    clips: [{ id: 'video', kind: 'video', sourcePath: fx.source, timelineStartSeconds: 0,
      startSeconds: 0, durationSeconds: 6, playbackRate: 1, hasAudio: true }],
    overlays: [{ kind: 'text', startFrame: 60, durationFrames: 30, textMotion: 'rise' }],
    ...extra,
  };
}

test('each pass drops the picture it replaced, so the final write sees one copy', async () => {
  const fx = await fixture('cuetwin-disk-drop-');
  try {
    const output = path.join(fx.dir, 'output.mp4');
    const workDir = path.join(fx.dir, 'cuetwin-render', 'export-disk-test');
    let atMux = null;
    const result = await renderTimed(timeline(fx, output), helpers(fx, {
      onRun: (target) => { if (target === output) atMux = fs.readdirSync(workDir).sort(); },
    }));
    assert.equal(result.ok, true, result.error);
    assert.equal(result.outputPath, output);
    assert.equal(result.note, '');
    assert.ok(atMux.includes('picture-titles.mp4'), `titled picture is what gets muxed: ${atMux}`);
    assert.ok(!atMux.includes('picture.mp4'), `the untitled picture is gone by then: ${atMux}`);
    assert.equal(atMux.filter((name) => /^picture.*\.mp4$/.test(name)).length, 1, `one picture left: ${atMux}`);
    assert.equal(fx.frames(output), 180);
    assert.equal(fs.existsSync(workDir), false, 'the work folder is removed after a good export');
  } finally {
    fs.rmSync(fx.dir, { recursive: true, force: true });
  }
});

test('a full output drive saves the finished video elsewhere instead of failing', async () => {
  const fx = await fixture('cuetwin-disk-full-');
  const real = { hasRoom: scratch.hasRoom, fallbackOutputPath: scratch.fallbackOutputPath };
  try {
    const output = path.join(fx.dir, 'chosen', 'output.mp4');
    const elsewhere = path.join(fx.dir, 'other-drive', 'CueTwin', 'Exports', 'output.mp4');
    fs.mkdirSync(path.dirname(output));
    let asked = null;
    scratch.hasRoom = (target, bytes) => ({ ok: target !== output, free: 300 * 1024 * 1024, bytes });
    scratch.fallbackOutputPath = async (target, bytes, options) => {
      asked = { target, bytes, workDir: options.workDir };
      fs.mkdirSync(path.dirname(elsewhere), { recursive: true });
      return elsewhere;
    };
    const progress = [];
    const result = await renderTimed(timeline(fx, output), { ...helpers(fx), onProgress: (message) => progress.push(message) });
    assert.equal(result.ok, true, result.error);
    assert.equal(result.outputPath, elsewhere);
    assert.match(result.note, /only had 0\.3 GB free, so the video was saved to /);
    assert.ok(progress.includes(result.note), 'the tray hears where the file went while it is written');
    assert.equal(asked.target, output);
    assert.ok(asked.bytes > 0);
    assert.equal(fs.existsSync(output), false, 'nothing half-written is left in the full folder');
    assert.equal(fx.frames(elsewhere), 180);
  } finally {
    Object.assign(scratch, real);
    fs.rmSync(fx.dir, { recursive: true, force: true });
  }
});

test('running out of disk while the file is written retries on another drive', async () => {
  const fx = await fixture('cuetwin-disk-race-');
  const real = { fallbackOutputPath: scratch.fallbackOutputPath };
  try {
    const output = path.join(fx.dir, 'output.mp4');
    const elsewhere = path.join(fx.dir, 'other-drive', 'output.mp4');
    scratch.fallbackOutputPath = async () => {
      fs.mkdirSync(path.dirname(elsewhere), { recursive: true });
      return elsewhere;
    };
    // The check passed, then something else filled the drive during the write.
    const result = await renderTimed(timeline(fx, output), helpers(fx, { failWhen: (target) => target === output }));
    assert.equal(result.ok, true, result.error);
    assert.equal(result.outputPath, elsewhere);
    assert.match(result.note, /so the video was saved to /);
    assert.equal(fx.frames(elsewhere), 180);
  } finally {
    Object.assign(scratch, real);
    fs.rmSync(fx.dir, { recursive: true, force: true });
  }
});

test('a pass that runs out of disk reports it in one sentence, not an ffmpeg log tail', async () => {
  const fx = await fixture('cuetwin-disk-msg-');
  try {
    const output = path.join(fx.dir, 'output.mp4');
    const tried = [];
    const result = await renderTimed(timeline(fx, output), helpers(fx, {
      onRun: (target) => tried.push(path.basename(target)),
      failWhen: (target) => /picture-title/.test(target),
    }));
    assert.equal(result.ok, false);
    assert.match(result.error, /^Title overlay ran out of disk space on .+ \(\d+(\.\d)? GB free\)\. Free some space and export again\.$/);
    assert.doesNotMatch(result.error, /muxing a packet|out#0/);
    // A full disk is not retried as a second whole-picture encode.
    assert.equal(tried.filter((name) => /^picture-title/.test(name)).length, 1, tried.join(', '));
    assert.equal(fs.existsSync(output), false);
  } finally {
    fs.rmSync(fx.dir, { recursive: true, force: true });
  }
});

test('the render works in the folder renderScratch picks and reports it', async () => {
  const fx = await fixture('cuetwin-disk-base-');
  const real = { chooseWorkBase: scratch.chooseWorkBase };
  try {
    const output = path.join(fx.dir, 'output.mp4');
    const roomy = path.join(fx.dir, 'roomy-drive', 'CueTwin');
    let asked = null;
    scratch.chooseWorkBase = async (options) => {
      asked = options;
      return { ok: true, baseDir: roomy, estimate: scratch.estimateExport(options.payload), note: 'G: has 1.7 GB free and this export may need about 2.0 GB.' };
    };
    const seen = { workDir: null, existed: false, messages: [] };
    const result = await render.renderTimeline(timeline(fx, output, { overlays: undefined }), {
      baseDir: path.join(fx.dir, 'userData'),
      onWorkDir: (dir) => { seen.workDir = dir; },
      onProgress: (message) => {
        seen.messages.push(message);
        if (seen.workDir && fs.existsSync(seen.workDir)) seen.existed = true;
      },
    });
    assert.equal(result.ok, true, result.error);
    assert.equal(asked.preferred, path.join(fx.dir, 'userData'));
    assert.equal(asked.outputPath, output);
    assert.equal(asked.key, 'export-disk-test');
    assert.equal(seen.workDir, path.join(roomy, 'cuetwin-render', 'export-disk-test'));
    assert.equal(seen.existed, true, 'the passes ran in the picked folder');
    assert.equal(fs.existsSync(path.join(fx.dir, 'userData')), false, 'nothing was written to the default folder');
    assert.ok(seen.messages.some((message) => /G: has 1\.7 GB free/.test(message)), 'the early warning reaches the tray');
    assert.equal(fx.frames(output), 180);
    assert.equal(fs.existsSync(seen.workDir), false);
  } finally {
    Object.assign(scratch, real);
    fs.rmSync(fx.dir, { recursive: true, force: true });
  }
});

test('an export with no room anywhere is refused before any encoding', async () => {
  const fx = await fixture('cuetwin-disk-none-');
  const real = { chooseWorkBase: scratch.chooseWorkBase };
  try {
    const output = path.join(fx.dir, 'output.mp4');
    scratch.chooseWorkBase = async () => ({ ok: false, error: 'Not enough disk space to export: this 12-minute video needs about 16 GB of working space while it renders. The emptiest drive, G:, has 1.7 GB free. Free some space and export again.' });
    let progressed = 0;
    const result = await render.renderTimeline(timeline(fx, output), { baseDir: fx.dir, onProgress: () => { progressed += 1; } });
    assert.equal(result.ok, false);
    assert.match(result.error, /^Not enough disk space to export/);
    assert.equal(progressed, 0);
    assert.equal(fs.existsSync(path.join(fx.dir, 'cuetwin-render')), false);
    assert.equal(fs.existsSync(output), false);
  } finally {
    Object.assign(scratch, real);
    fs.rmSync(fx.dir, { recursive: true, force: true });
  }
});
