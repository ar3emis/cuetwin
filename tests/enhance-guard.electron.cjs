/**
 * The improve pass must not be allowed to delete a take.
 *
 * A quiet recording (max -25.8 dBFS) came back from the denoiser at -84 dBFS -
 * silence - and the loudness pass then lifted that noise floor to -3 dBFS.
 * These are the two guards, checked against files with exactly those levels.
 */
const { app } = require('electron');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cuetwin-enhance-test-'));
app.setPath('userData', path.join(dir, 'profile'));
const root = path.resolve(__dirname, '..');
const resultPath = path.join(root, 'scratch-enhance-test.result.json');

function finish(ok, detail) {
  try { fs.writeFileSync(resultPath, JSON.stringify({ ok, detail, at: new Date().toISOString() }, null, 1)); }
  finally { app.exit(ok ? 0 : 1); }
}
process.on('uncaughtException', (error) => finish(false, error.stack || String(error)));
setTimeout(() => finish(false, 'enhance guard test timed out'), 120000).unref();

app.whenReady().then(async () => {
  const media = require('../electron/media.cjs');
  const { processAudioFile } = require('../electron/voiceEnhance.cjs');

  // A quiet but real take, and what the denoiser handed back for it.
  const quiet = path.join(dir, 'quiet.wav');
  execFileSync('ffmpeg', ['-hide_banner', '-y', '-f', 'lavfi', '-i', 'sine=frequency=180:sample_rate=48000',
    '-t', '2', '-af', 'volume=-26dB', '-c:a', 'pcm_s16le', quiet], { stdio: 'pipe' });
  const erased = path.join(dir, 'erased.wav');
  execFileSync('ffmpeg', ['-hide_banner', '-y', '-f', 'lavfi', '-i', 'sine=frequency=180:sample_rate=48000',
    '-t', '2', '-af', 'volume=-84dB', '-c:a', 'pcm_s16le', erased], { stdio: 'pipe' });

  const quietLevel = await media.analyzeLoudness(quiet);
  const erasedLevel = await media.analyzeLoudness(erased);

  // Guard 1: levelling refuses to amplify silence.
  const leveled = await media.levelAudio(erased, { targetLufs: -20, truePeakDb: -3 });
  const refused = leveled.ok === false && /silent/i.test(leveled.error || '');

  // What it used to do: lift it to the target, i.e. tens of dB of makeup.
  const wouldHaveGained = Number.isFinite(erasedLevel?.lufs) ? -20 - erasedLevel.lufs : null;

  // Guard 2: a real take still levels normally.
  const normal = await media.levelAudio(quiet, { targetLufs: -20, truePeakDb: -3 });
  const normalRate = normal.ok ? Number(execFileSync('ffprobe', [
    '-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=sample_rate',
    '-of', 'default=noprint_wrappers=1:nokey=1', normal.path,
  ], { encoding: 'utf8' }).trim()) : 0;

  finish(refused && normal.ok === true && normalRate === 48000, {
    quietTakeLufs: quietLevel?.lufs,
    erasedTakeLufs: erasedLevel?.lufs,
    makeupGainAvoidedDb: wouldHaveGained && Math.round(wouldHaveGained),
    levellingSilence: refused ? `refused: ${leveled.error}` : `NOT REFUSED: ${JSON.stringify(leveled).slice(0, 200)}`,
    levellingARealTake: normal.ok ? 'still works' : `broke: ${normal.error}`,
    outputSampleRate: normalRate,
    processAudioFileExported: typeof processAudioFile === 'function',
  });
});
