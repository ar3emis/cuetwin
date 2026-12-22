const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  sanitizeJobId,
  fileName,
  recoverInterrupted,
  visibleJobs,
  pruneJobs,
  traySummary,
  findActiveOutput,
  publicJob,
  currentSessionJobs,
} = require('../electron/exportJobState.cjs');

test('job ids stay filesystem-safe', () => {
  assert.equal(sanitizeJobId('export-abc_123'), 'export-abc_123');
  assert.equal(sanitizeJobId('../weird id!'), 'weirdid');
  assert.equal(sanitizeJobId(''), '');
});

test('file names come from the last path segment', () => {
  assert.equal(fileName('C:\\\\Exports\\\\scene.mp4'), 'scene.mp4');
  assert.equal(fileName('/tmp/out.mov'), 'out.mov');
});

test('a killed encode is queued again so a worker can finish it', () => {
  const recovered = recoverInterrupted([
    { id: 'a', status: 'rendering', progress: 40, message: 'Encoding…', payload: { outputPath: 'x.mp4' } },
    { id: 'b', status: 'done', progress: 100, message: 'Export successful' },
    { id: 'c', status: 'preparing', cancelled: true, message: 'Starting…' },
  ]);
  assert.equal(recovered[0].status, 'queued');
  assert.equal(recovered[0].progress, 0);
  assert.match(recovered[0].message, /resume/i);
  assert.equal(recovered[1].status, 'done');
  assert.equal(recovered[2].status, 'cancelled');
});

test('dismissed jobs stay out of the tray until pruned', () => {
  const jobs = [
    { id: '1', status: 'done', dismissed: true, createdAt: 1, outputPath: 'a.mp4' },
    { id: '2', status: 'rendering', dismissed: false, createdAt: 2, progress: 12, message: 'Writing…', fileName: 'b.mp4' },
  ];
  const vis = visibleJobs(jobs);
  assert.equal(vis.length, 1);
  assert.equal(vis[0].id, '2');
  const summary = traySummary(jobs);
  assert.equal(summary.running, 1);
  assert.match(summary.title, /Exporting/);
});

test('old dismissed jobs are pruned, active ones are not', () => {
  const now = 1_000_000_000_000;
  const kept = pruneJobs([
    { id: 'old', status: 'done', dismissed: true, finishedAt: now - 8 * 24 * 60 * 60 * 1000 },
    { id: 'live', status: 'queued', dismissed: true, payload: {} },
    { id: 'fresh', status: 'error', dismissed: false, finishedAt: now - 1000 },
  ], now);
  assert.deepEqual(kept.map((job) => job.id).sort(), ['fresh', 'live']);
});

test('two exports cannot target the same live output path', () => {
  const jobs = [
    { id: '1', status: 'queued', outputPath: 'C:/out/show.mp4' },
    { id: '2', status: 'done', outputPath: 'C:/out/show.mp4' },
  ];
  const clash = findActiveOutput(jobs, 'c:/out/show.mp4');
  assert.equal(clash && clash.id, '1');
  assert.equal(findActiveOutput(jobs, 'C:/out/other.mp4'), undefined);
});

test('public jobs hide the encode payload', () => {
  const view = publicJob({
    id: 'export-1',
    status: 'rendering',
    progress: 33,
    message: 'Encoding…',
    outputPath: '/tmp/a.mp4',
    payload: { clips: [1, 2, 3] },
  });
  assert.equal(view.id, 'export-1');
  assert.equal(view.fileName, 'a.mp4');
  assert.equal('payload' in view, false);
});

test('startup does not restore finished notices from an earlier session or another project', () => {
  const started = 10_000;
  const jobs = [
    { id: 'old', status: 'done', finishedAt: 9_999, projectPath: 'C:\\Projects\\One' },
    { id: 'fresh', status: 'done', finishedAt: 10_001, projectPath: 'C:\\Projects\\One' },
    { id: 'active', status: 'rendering', finishedAt: 0, projectPath: 'C:\\Projects\\One' },
    { id: 'other', status: 'done', finishedAt: 10_002, projectPath: 'C:\\Projects\\Two' },
  ];
  assert.deepEqual(currentSessionJobs(jobs, started, 'c:/projects/one').map((job) => job.id).sort(), ['active', 'fresh']);
});

test('quit hands the encode to a hidden worker and still notifies', () => {
  const fs = require('fs');
  const path = require('path');
  const main = fs.readFileSync(path.join(__dirname, '../electron/main.cjs'), 'utf8');
  const jobs = fs.readFileSync(path.join(__dirname, '../electron/exportJobs.cjs'), 'utf8');
  assert.match(main, /--cuetwin-export-worker/);
  assert.match(main, /exportJobs\.handoff/);
  assert.match(jobs, /new Notification/);
  assert.match(jobs, /silent:\s*true/, 'export notifications never request a system ping');
  assert.match(jobs, /windowsHide:\s*true/);
  assert.match(jobs, /detached:\s*true/);
});
