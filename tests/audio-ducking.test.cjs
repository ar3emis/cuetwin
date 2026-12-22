/**
 * Ducking: a clip that lowers the others while it plays.
 *
 * The spans are worked out once, in the renderer, and then played by the
 * preview and written by the exporter - so these check the arithmetic and the
 * ffmpeg filter it turns into.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { buildSync } = require('esbuild');
const { volumeFilter } = require('../electron/render-timed.cjs');

const out = buildSync({
  stdin: { contents: "export * from './src/edit/ducking';", resolveDir: process.cwd() },
  bundle: true, write: false, platform: 'node', format: 'cjs',
});
const m = { exports: {} };
new Function('module', 'exports', 'require', out.outputFiles[0].text)(m, m.exports, require);
const { duckSpansFor, duckGainAt, timelineHasDucking, DUCK_MAX } = m.exports;

const clip = (id, startFrame, durationFrames, extra = {}) =>
  ({ id, kind: 'audio', startFrame, durationFrames, volume: 1, ...extra });

test('a ducking clip lowers what it overlaps, and only where it overlaps', () => {
  const music = clip('music', 0, 300);
  const voice = clip('voice', 100, 60, { duck: 0.6 });
  const spans = duckSpansFor(music, [music, voice]);
  assert.deepEqual(spans, [{ startFrame: 100, endFrame: 160, gain: 0.4 }]);
  assert.equal(duckGainAt(music, [music, voice], 50), 1, 'before the voice');
  assert.equal(duckGainAt(music, [music, voice], 120).toFixed(2), '0.40', 'under the voice');
  assert.equal(duckGainAt(music, [music, voice], 200), 1, 'after the voice');
});

test('a clip never ducks itself, and duckers do not duck each other', () => {
  const a = clip('a', 0, 200, { duck: 0.5 });
  const b = clip('b', 0, 200, { duck: 0.8 });
  assert.deepEqual(duckSpansFor(a, [a, b]), [], 'a ducker is not ducked');
  assert.deepEqual(duckSpansFor(b, [a, b]), []);
});

test('where two duckers overlap the same clip, the deeper one wins', () => {
  const bed = clip('bed', 0, 300);
  const soft = clip('soft', 50, 100, { duck: 0.3 });
  const hard = clip('hard', 100, 100, { duck: 0.9 });
  const spans = duckSpansFor(bed, [bed, soft, hard]);
  // Two spans, not three: the stretch under the deeper duck is reported once.
  assert.equal(spans.length, 2);
  assert.deepEqual(
    spans.map((s) => [s.startFrame, s.endFrame, Number(s.gain.toFixed(2))]),
    [[50, 100, 0.7], [100, 200, 0.1]],
  );
});

test('the duck is capped, and a timeline without one is left alone', () => {
  const bed = clip('bed', 0, 100);
  const shout = clip('shout', 0, 100, { duck: 5 });
  assert.equal(duckSpansFor(bed, [bed, shout])[0].gain.toFixed(2), (1 - DUCK_MAX).toFixed(2));
  assert.equal(timelineHasDucking([bed]), false);
  assert.equal(timelineHasDucking([bed, shout]), true);
});

test('the export filter is a plain volume until something ducks', () => {
  assert.equal(volumeFilter({ volume: 0.8, start: 0 }, 30), 'volume=0.8');
  assert.equal(volumeFilter({ volume: 1, start: 0, duckSpans: [] }, 30), 'volume=1');
});

test('a ducked clip gets a time-varying gain in its own clock', () => {
  // The clip starts at 2s on the timeline; a duck from 3s to 4s is 1s-2s local.
  const filter = volumeFilter({
    volume: 0.5,
    start: 60,
    duckSpans: [{ startSeconds: 3, endSeconds: 4, gain: 0.25 }],
  }, 30);
  assert.match(filter, /^volume=volume='0\.5\*if\(between\(t,1\.000,2\.000\),0\.2500,1\)':eval=frame$/);
});

test('only the deepest spans are written, so one filter stays parseable', () => {
  const duckSpans = Array.from({ length: 80 }, (_, i) => ({
    startSeconds: i * 2, endSeconds: i * 2 + 1, gain: i < 40 ? 0.2 : 0.9,
  }));
  const filter = volumeFilter({ volume: 1, start: 0, duckSpans }, 30);
  const terms = filter.match(/if\(/g) || [];
  assert.equal(terms.length, 32, 'capped');
  assert.ok(filter.includes('0.2000'), 'the deep ducks are the ones kept');
  assert.ok(!filter.includes('0.9000'), 'the shallow ones are dropped first');
});

// --- and the same thing through a real export -------------------------------
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { renderTimeline } = require('../electron/render.cjs');

function ffmpegBin() {
  try { execFileSync('ffmpeg', ['-hide_banner', '-version'], { stdio: 'ignore' }); return 'ffmpeg'; } catch { return null; }
}
const ffmpeg = ffmpegBin();
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cuetwin-duck-'));

/** Mean volume (dBFS) of one window of the exported sound. */
function levelDb(file, from, to) {
  // volumedetect reports on stderr, like every other ffmpeg measurement.
  const run = require('node:child_process').spawnSync('ffmpeg',
    ['-hide_banner', '-ss', String(from), '-to', String(to), '-i', file, '-af', 'volumedetect', '-f', 'null', '-'],
    { encoding: 'utf8' });
  const hit = /mean_volume:\s*(-?[0-9.]+) dB/.exec(String(run.stderr || ''));
  return hit ? Number(hit[1]) : NaN;
}

test('the export really does lower the other audio under a ducking clip', { skip: !ffmpeg }, async () => {
  const picture = path.join(dir, 'pic.mp4');
  execFileSync('ffmpeg', ['-hide_banner', '-y', '-f', 'lavfi', '-i', 'color=c=gray:s=320x180:r=30',
    '-t', '4', '-pix_fmt', 'yuv420p', picture], { stdio: 'pipe' });
  const music = path.join(dir, 'music.wav');
  execFileSync('ffmpeg', ['-hide_banner', '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000',
    '-t', '4', music], { stdio: 'pipe' });
  const quiet = path.join(dir, 'quiet.wav');
  execFileSync('ffmpeg', ['-hide_banner', '-y', '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo',
    '-t', '1', quiet], { stdio: 'pipe' });

  const outputPath = path.join(dir, 'ducked.mp4');
  const result = await renderTimeline({
    outputPath, width: 320, height: 180, fps: 30, quality: 20, format: 'mp4',
    clips: [
      { kind: 'video', sourcePath: picture, timelineStartSeconds: 0, startSeconds: 0, durationSeconds: 4, playbackRate: 1, hasAudio: false },
      {
        kind: 'audio', sourcePath: music, timelineStartSeconds: 0, startSeconds: 0, durationSeconds: 4,
        playbackRate: 1, volume: 1, hasAudio: true,
        // 1s-2s is under a clip that ducks by 80%.
        duckSpans: [{ startSeconds: 1, endSeconds: 2, gain: 0.2 }],
      },
      {
        kind: 'audio', sourcePath: quiet, timelineStartSeconds: 1, startSeconds: 0, durationSeconds: 1,
        playbackRate: 1, volume: 1, hasAudio: true, duck: 0.8,
      },
    ],
  }, { baseDir: dir });
  assert.equal(result.ok, true, result.error || '');

  const before = levelDb(outputPath, 0.2, 0.8);
  const under = levelDb(outputPath, 1.2, 1.8);
  const after = levelDb(outputPath, 2.2, 3.8);
  assert.ok(Number.isFinite(before) && Number.isFinite(under), `measured ${before} / ${under}`);
  // 80% quieter is about -14 dB; allow the encoder plenty of room.
  assert.ok(before - under > 10, `ducked window is quieter (${before} dB -> ${under} dB)`);
  assert.ok(Math.abs(before - after) < 2, `the rest is untouched (${before} dB vs ${after} dB)`);
});

process.on('exit', () => {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* temp dir */ }
});
