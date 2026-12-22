const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  parseFfmpegTime,
  formatExportClock,
  clipExportPercent,
  normalizeExportFormat,
  withExportExtension,
  withNoStdin,
  withProgressPipe,
} = require('../electron/renderProgress.cjs');

test('parses -progress out_time_us', () => {
  assert.equal(parseFfmpegTime('out_time_us=1500000\nprogress=continue\n'), 1.5);
});

test('uses the latest out_time_us in a chunk and ignores -1', () => {
  assert.equal(parseFfmpegTime('out_time_us=-1\nprogress=continue\n'), null);
  assert.equal(
    parseFfmpegTime('out_time_us=1000000\nout_time_us=2500000\nprogress=continue\n'),
    2.5,
  );
});

test('parses stderr time= clocks', () => {
  assert.equal(parseFfmpegTime('frame=  12 fps=0.0 q=0.0 size=     128kB time=00:01:01.50 bitrate=  12.0kbits/s'), 61.5);
});

test('clock labels stay readable as the encode runs', () => {
  assert.equal(formatExportClock(5), '00:05');
  assert.equal(formatExportClock(83), '01:23');
  assert.equal(formatExportClock(3723), '1:02:03');
});

test('first clip never reports 0% once encoding has begun', () => {
  assert.equal(clipExportPercent(0, 10, 100, 0), 0.1);
  assert.ok(clipExportPercent(0, 10, 100, 5) >= 4);
});

test('later clips continue from work already finished', () => {
  const pct = clipExportPercent(50, 10, 100, 5);
  assert.ok(pct > 46 && pct < 52);
});

test('progress moves inside a clip instead of waiting for the next one', () => {
  const a = clipExportPercent(0, 40, 100, 4);
  const b = clipExportPercent(0, 40, 100, 20);
  assert.ok(b - a > 10);
});

test('format follows the chosen container', () => {
  assert.equal(normalizeExportFormat('webm'), 'webm');
  assert.equal(normalizeExportFormat('', 'out.mov'), 'mov');
  assert.equal(withExportExtension('C:\\\\edit\\\\export.mp4', 'webm').endsWith('.webm'), true);
});

test('every encode gets -nostdin so Windows GUI spawns cannot block on stdin', () => {
  assert.deepEqual(withNoStdin(['-hide_banner', '-y']), ['-nostdin', '-hide_banner', '-y']);
  assert.deepEqual(withNoStdin(['-nostdin', '-y']), ['-nostdin', '-y']);
});

test('progress pipe is prepended without duplicating -nostdin', () => {
  const args = withProgressPipe(['-hide_banner', '-nostdin', '-y']);
  assert.equal(args[0], '-progress');
  assert.equal(args[1], 'pipe:1');
  assert.ok(args.includes('-nostdin'));
  assert.ok(args.includes('-stats_period'));
  assert.equal(args.filter((a) => a === '-nostdin').length, 1);
});
