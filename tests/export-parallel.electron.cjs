/**
 * Several exports run at once, up to the encoder slot cap; one past the cap
 * waits for a free slot and then runs; runUntilIdle (the after-quit worker)
 * resolves only once every export has finished.
 */
const { app } = require('electron');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cuetwin-parallel-export-'));
app.setPath('userData', path.join(dir, 'profile'));
const root = path.resolve(__dirname, '..');
const resultPath = path.join(root, 'scratch-parallel-export.result.json');

function finish(ok, detail) {
  try { fs.writeFileSync(resultPath, JSON.stringify({ ok, detail, at: new Date().toISOString() }, null, 1)); }
  finally { app.exit(ok ? 0 : 1); }
}
process.on('uncaughtException', (error) => finish(false, error.stack || String(error)));
process.on('unhandledRejection', (error) => finish(false, String(error)));
setTimeout(() => finish(false, 'Parallel export test timed out'), 240000).unref();

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const JOBS = 7;
const CAP = 6;

app.whenReady().then(async () => {
  const exportJobs = require('../electron/exportJobs.cjs');
  exportJobs.configure({ authorizeExport: async () => {} });
  const SECONDS = 12;
  const source = path.join(dir, 'source.mp4');
  execFileSync('ffmpeg', ['-hide_banner', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=30',
    '-t', String(SECONDS), '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', source], { stdio: 'pipe' });
  const payload = (name) => ({
    outputPath: path.join(dir, name),
    width: 640, height: 360, fps: 30, quality: 60, format: 'mp4',
    clips: [{ kind: 'video', sourcePath: source, timelineStartSeconds: 0, startSeconds: 0,
      durationSeconds: SECONDS, playbackRate: 1, hasAudio: false }],
  });

  const ids = [];
  for (let i = 0; i < JOBS; i++) {
    const res = exportJobs.enqueue(payload(`out-${i}.mp4`));
    if (!res.ok) return finish(false, `enqueue ${i} failed: ${res.error}`);
    ids.push(res.job.id);
  }
  const statuses = () => ids.map((id) => exportJobs.listJobs().find((j) => j.id === id));
  const startedRightAway = statuses().filter((j) => j && j.status !== 'queued').length;
  const last = statuses()[JOBS - 1];
  if (startedRightAway !== CAP) return finish(false, `expected ${CAP} exports to start at once, ${startedRightAway} did: ${JSON.stringify(statuses().map((j) => j?.status))}`);
  if (last.status !== 'queued' || !/free slot/i.test(last.message)) return finish(false, `the export past the cap should wait for a slot: ${last.status} "${last.message}"`);

  let peak = 0;
  let idle = false;
  const sampler = setInterval(() => {
    const busy = statuses().filter((j) => j && (j.status === 'preparing' || j.status === 'rendering')).length;
    peak = Math.max(peak, busy);
  }, 100);
  const startedAt = Date.now();
  await exportJobs.runUntilIdle().then(() => { idle = true; });
  clearInterval(sampler);
  const final = statuses();
  const notDone = final.filter((j) => !j || j.status !== 'done');
  if (!idle || notDone.length) return finish(false, `runUntilIdle resolved with unfinished exports: ${JSON.stringify(final.map((j) => [j?.status, j?.message]))}`);
  for (let i = 0; i < JOBS; i++) {
    if (!fs.existsSync(payload(`out-${i}.mp4`).outputPath)) return finish(false, `out-${i}.mp4 is missing`);
  }
  if (peak > CAP) return finish(false, `${peak} exports ran at once, over the cap of ${CAP}`);
  finish(true, { started: startedRightAway, peak, seconds: (Date.now() - startedAt) / 1000,
    files: JOBS, lastWaitedThenRan: true });
});
