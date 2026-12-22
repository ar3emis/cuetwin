/**
 * Exports run side by side, and the cross on a notice stops only that one.
 *
 * Exports used to queue: the second sat "Waiting for the current export to
 * finish" for as long as the first took. This runs two real exports, checks
 * they encode at the same time, cancels the first mid-encode and checks that
 * its encode dies while the second keeps going.
 */
const { app } = require('electron');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cuetwin-cancel-test-'));
app.setPath('userData', path.join(dir, 'profile'));
const root = path.resolve(__dirname, '..');
const resultPath = path.join(root, 'scratch-cancel-test.result.json');

function finish(ok, detail) {
  try { fs.writeFileSync(resultPath, JSON.stringify({ ok, detail: String(detail), at: new Date().toISOString() })); }
  finally { app.exit(ok ? 0 : 1); }
}
process.on('uncaughtException', (error) => finish(false, error.stack || String(error)));
process.on('unhandledRejection', (error) => finish(false, String(error)));
setTimeout(() => finish(false, 'Cancel test timed out'), 180000).unref();

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

app.whenReady().then(async () => {
  const exportJobs = require('../electron/exportJobs.cjs');
  const { liveJobArgs } = require('../electron/childJobs.cjs');
  // The licence check lives in main.cjs; this test exercises the queue only.
  exportJobs.configure({ authorizeExport: async () => {} });

  // A source long enough that both encodes are still running when we cancel.
  const SECONDS = 150;
  const source = path.join(dir, 'source.mp4');
  execFileSync('ffmpeg', ['-hide_banner', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=1920x1080:rate=30',
    '-t', String(SECONDS), '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', source], { stdio: 'pipe' });

  const payload = (name) => ({
    outputPath: path.join(dir, name),
    width: 1920, height: 1080, fps: 30, quality: 100, format: 'mp4',
    clips: [{
      kind: 'video', sourcePath: source, timelineStartSeconds: 0, startSeconds: 0,
      durationSeconds: SECONDS, playbackRate: 1, hasAudio: false,
    }],
  });
  const job = (id) => exportJobs.listJobs().find((j) => j.id === id);
  // Real encoding, not the encoder probe that runs first.
  const encoding = (id) => { const j = job(id); return !!j && j.status === 'rendering' && j.progress > 2; };

  const first = exportJobs.enqueue(payload('first.mp4'));
  if (!first.ok) return finish(false, `could not enqueue: ${first.error}`);
  for (let i = 0; i < 200 && !encoding(first.job.id); i++) await wait(200);
  if (!encoding(first.job.id)) return finish(false, `the first export never got to encoding: ${JSON.stringify(job(first.job.id))}`);

  // A second export starts at once instead of waiting for the first.
  const second = exportJobs.enqueue(payload('second.mp4'));
  if (!second.ok) return finish(false, `could not start a second export: ${second.error}`);
  if (/waiting/i.test(second.job.message)) {
    return finish(false, `the second export was queued behind the first: "${second.job.message}"`);
  }
  for (let i = 0; i < 200 && !encoding(second.job.id); i++) await wait(200);
  if (!encoding(second.job.id)) {
    const all = exportJobs.listJobs().map((j) => `${j.id}=${j.status}(${j.progress}) ${j.message}`).join(' | ');
    return finish(false, `the second export did not encode alongside the first. Jobs: ${all}`);
  }
  const firstStill = job(first.job.id);
  if (!firstStill || firstStill.status !== 'rendering') {
    return finish(false, `the first export was already "${firstStill?.status}" - make the test clip longer`);
  }
  const tagged = (id) => liveJobArgs().filter((line) => line.includes(id)).length;
  const bothLive = { first: tagged(first.job.id), second: tagged(second.job.id) };

  const running = liveJobArgs();
  const cancelled = exportJobs.cancel(first.job.id);
  if (!cancelled.ok) return finish(false, `cancel refused: ${cancelled.error}`);
  if (!(cancelled.killed > 0)) {
    return finish(false, `cancel killed no encode process; running was:\n${running.join('\n').slice(0, 900)}`);
  }
  const after = job(first.job.id)
    || JSON.parse(fs.readFileSync(path.join(dir, 'profile', 'export-jobs.json'), 'utf8')).jobs?.find((j) => j.id === first.job.id);
  if (after && after.status !== 'cancelled') return finish(false, `status is "${after.status}", not cancelled`);

  // The other export is untouched and keeps making progress.
  const before = job(second.job.id)?.progress || 0;
  await wait(3000);
  const later = job(second.job.id);
  if (!later || later.status !== 'rendering' || !(later.progress > before)) {
    return finish(false, `cancelling the first stopped the second too: ${later?.status} ${before} -> ${later?.progress}`);
  }

  exportJobs.cancel(second.job.id);
  await wait(500);
  finish(true, `PASS: both exports encoded at once (live processes ${JSON.stringify(bothLive)}), cancel killed ${cancelled.killed} process(es) of the first only, the second kept going (${before.toFixed(1)}% -> ${later.progress.toFixed(1)}%).`);
});
