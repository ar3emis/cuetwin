const test = require('node:test');
const assert = require('node:assert/strict');
const { ffmpegArgv } = require('../electron/media.cjs');

test('ffmpeg still gets -nostdin so GUI encodes cannot block on stdin', () => {
  assert.deepEqual(ffmpegArgv('ffmpeg', ['-y', '-i', 'in.mp4', 'out.wav']), [
    '-nostdin',
    '-y',
    '-i',
    'in.mp4',
    'out.wav',
  ]);
  assert.deepEqual(ffmpegArgv('C:\\\\tools\\\\ffmpeg.exe', ['-nostdin', '-y']), ['-nostdin', '-y']);
});

test('openai-whisper is not given ffmpeg flags', () => {
  const args = ['audio.wav', '--model', 'base.en', '--output_format', 'json', '--output_dir', 'tmp'];
  assert.deepEqual(ffmpegArgv('whisper', args), args);
  assert.deepEqual(ffmpegArgv('C:\\\\Python\\\\Scripts\\\\whisper.exe', args), args);
  assert.deepEqual(ffmpegArgv('whisper-cli', ['-m', 'base.en', '-f', 'audio.wav']), [
    '-m',
    'base.en',
    '-f',
    'audio.wav',
  ]);
  assert.ok(!ffmpegArgv('whisper.exe', args).includes('-nostdin'));
});

/**
 * A trimmed clip must be transcribed as what it plays. `-ss`/`-t` go before
 * `-i` so they bound the source read (same as analyzeLoudness), and returned
 * segment times are shifted back into source time for callers that mix them
 * with their own source-relative maths.
 */
test('transcribe bounds the source read to the clip window', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const src = fs.readFileSync(path.join(__dirname, '../electron/media.cjs'), 'utf8');
  const body = src.slice(src.indexOf('async function transcribeMedia('));
  assert.match(body, /options\.startSeconds/, 'transcribe reads a start offset');
  assert.match(body, /options\.durationSeconds/, 'transcribe reads a window length');
  assert.match(
    body,
    /extractArgs\.push\('-ss'[\s\S]*?extractArgs\.push\('-t'[\s\S]*?extractArgs\.push\('-i'/,
    'seek flags come before -i so they bound the source read',
  );
  assert.match(body, /start: windowStart \+/, 'segment starts come back in source time');
  assert.match(body, /end: windowStart \+/, 'segment ends come back in source time');
});
