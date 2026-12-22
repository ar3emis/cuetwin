const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const compat = require('../electron/ffmpegCompat.cjs');

test('parses release, gyan and snapshot version banners', () => {
  assert.deepEqual(compat.parseFfmpegVersion('ffmpeg version n8.1.3-20260924 Copyright'), { raw: 'n8.1.3-20260924', major: 8, minor: 1, snapshot: false });
  assert.equal(compat.parseFfmpegVersion('ffmpeg version 7.1.1-full_build-www.gyan.dev Copyright').major, 7);
  assert.equal(compat.parseFfmpegVersion('ffmpeg version 6.1.1-essentials_build-www.gyan.dev').major, 6);
  assert.equal(compat.parseFfmpegVersion('ffmpeg version N-118123-gabcdef Copyright').snapshot, true);
  assert.equal(compat.parseFfmpegVersion('ffmpeg version 2025-01-01-git-abc-full_build').snapshot, true);
  assert.equal(compat.parseFfmpegVersion('garbage'), null);
  assert.equal(compat.versionSupportsFileOption({ major: 6 }), false);
  assert.equal(compat.versionSupportsFileOption({ major: 7 }), true);
  assert.equal(compat.versionSupportsFileOption({ major: null }), null);
});

test('rewrites script options only for modern builds', () => {
  const args = ['-i', 'a.mp4', '-filter_complex_script', 'g.txt', '-filter_script:v', 'v.txt', '-map', '[o]'];
  assert.deepEqual(compat.rewriteFilterScriptArgs(args, true), ['-i', 'a.mp4', '-/filter_complex', 'g.txt', '-/filter:v', 'v.txt', '-map', '[o]']);
  assert.deepEqual(compat.rewriteFilterScriptArgs(args, false), args);
  assert.equal(compat.usesFilterScript(['-i', 'x']), false);
});

function fakeRun(banner, probeOk, calls) {
  return async (bin, args) => {
    calls.push(args);
    if (args.includes('-version')) return { code: 0, stdout: banner, stderr: '' };
    return { code: probeOk ? 0 : 1, stdout: '', stderr: '' };
  };
}

test('old bundled build keeps -filter_complex_script, new build gets -/filter_complex', async () => {
  compat.clearFfmpegCompatCache();
  const calls = [];
  const oldArgs = await compat.filterScriptArgv('old-ffmpeg', ['-filter_complex_script', 's'], fakeRun('ffmpeg version 6.0-full', true, calls));
  assert.deepEqual(oldArgs, ['-filter_complex_script', 's']);
  const newArgs = await compat.filterScriptArgv('new-ffmpeg', ['-filter_complex_script', 's'], fakeRun('ffmpeg version 8.1', true, calls));
  assert.deepEqual(newArgs, ['-/filter_complex', 's']);
  // cached: a second call does not re-run -version
  const before = calls.length;
  await compat.filterScriptArgv('new-ffmpeg', ['-filter_complex_script', 's'], fakeRun('ffmpeg version 8.1', true, calls));
  assert.equal(calls.length, before);
  // args without scripts never spawn anything
  assert.deepEqual(await compat.filterScriptArgv('x', ['-i', 'a'], () => { throw new Error('no'); }), ['-i', 'a']);
});

test('snapshot builds are probed once', async () => {
  compat.clearFfmpegCompatCache();
  const calls = [];
  const yes = await compat.filterScriptArgv('snap-ok', ['-filter_complex_script', 's'], fakeRun('ffmpeg version N-1-gabc', true, calls));
  assert.deepEqual(yes, ['-/filter_complex', 's']);
  assert.ok(calls.some((a) => a.includes('-/filter_complex')), 'probe ran');
  const no = await compat.filterScriptArgv('snap-old', ['-filter_complex_script', 's'], fakeRun('ffmpeg version N-1-gabc', false, []));
  assert.deepEqual(no, ['-filter_complex_script', 's']);
});

function realRun(bin, args) {
  const r = spawnSync(bin, ['-nostdin', ...args], { encoding: 'utf8', timeout: 20000 });
  return Promise.resolve({ code: r.status, stdout: r.stdout || '', stderr: r.stderr || '' });
}

test('real ffmpeg runs a filter graph file with the chosen option', async (t) => {
  const media = require('../electron/media.cjs');
  const bin = await media.ffmpegPath();
  if (!bin || spawnSync(bin, ['-version']).status !== 0) return t.skip('ffmpeg not available');
  compat.clearFfmpegCompatCache();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffc-'));
  const script = path.join(dir, 'g.ffgraph');
  fs.writeFileSync(script, '[0:a]volume=0.5[mix]');
  const argv = await compat.filterScriptArgv(bin, ['-f', 'lavfi', '-i', 'sine=d=0.2', '-filter_complex_script', script, '-map', '[mix]', '-f', 'null', '-'], realRun);
  const res = await realRun(bin, ['-hide_banner', ...argv]);
  assert.equal(res.code, 0, res.stderr.slice(-400));
  const mode = await compat.ffmpegFilterFileMode(bin, realRun);
  if (mode.modern) assert.ok(!/deprecated/i.test(res.stderr), 'no deprecation warning on modern ffmpeg');
  fs.rmSync(dir, { recursive: true, force: true });
});
