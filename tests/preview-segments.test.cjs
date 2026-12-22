/* Does an edit turn ITS stretch red and leave the rest green?
 * Runs the real sectionSegments() out of src/media/previewCachePlan.ts. */
const { test } = require('node:test');
const assert = require('node:assert');
const { execFileSync } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');

const root = path.resolve(__dirname, '..');
const out = path.join(__dirname, 'preview-segments.bundle.cjs');
execFileSync('npx', ['esbuild', 'src/media/previewCachePlan.ts', '--bundle', '--platform=node',
  '--format=cjs', `--outfile=${out}`, '--log-level=error'], { cwd: root, shell: true });
const { sectionSegments, markSourceSeeksFast, markSourceFailed, sourceBuildFailed, sourceSeeksFast } = require(out);

const FPS = 30;
const assets = [
  { id: 'a1', path: 'C:/rec1.mp4', url: 'file:///C:/cache/rec1-abc-p720g8.mp4' }, // proxied
  { id: 'a2', path: 'C:/rec2.mp4', url: 'file:///C:/rec2.mp4' },                   // raw 4K
];
const clip = (id, assetId, startSec, durSec, trimSec) => ({
  id, kind: 'video', assetId,
  startFrame: startSec * FPS, durationFrames: durSec * FPS, trimBefore: trimSec * FPS,
});
// Windows are 12 s of source. Pretend everything under 24 s of rec1 is cached.
const cachedWindows = new Set(['C:/rec1.mp4|0', 'C:/rec1.mp4|1']);
const hasWindow = (p, i) => cachedWindows.has(`${p}|${i}`);
const run = (clips) => sectionSegments({ clips, assets, fps: FPS, hasWindow, segmentSeconds: 2 });

test('a fully cached section is green everywhere', () => {
  const segs = run([clip('c1', 'a1', 0, 10, 0)]);
  assert.ok(segs.length >= 5);
  assert.ok(segs.every((s) => s.ready), segs.map((s) => s.ready).join(','));
});

test('a source with no proxy reddens only the stretch it occupies', () => {
  const segs = run([clip('c1', 'a1', 0, 10, 0), clip('c2', 'a2', 10, 4, 0)]);
  const red = segs.filter((s) => !s.ready);
  assert.ok(red.length > 0, 'the un-proxied clip must show red');
  // Every red slice lies inside the second clip, and none before it.
  for (const s of red) assert.ok(s.startFrame >= 10 * FPS, `red at frame ${s.startFrame} is outside the edit`);
  assert.ok(segs.filter((s) => s.startFrame < 10 * FPS).every((s) => s.ready), 'the untouched head went red');
});

test('trimming into uncached source turns that stretch red, and only it', () => {
  const before = run([clip('c1', 'a1', 0, 10, 0)]);
  assert.ok(before.every((s) => s.ready), 'precondition: starts green');
  // Slip the LAST 4 s of the clip to source 40 s, whose window (index 3) is not cached.
  const edited = run([clip('c1', 'a1', 0, 6, 0), clip('c2', 'a1', 6, 4, 40)]);
  const red = edited.filter((s) => !s.ready);
  assert.ok(red.length > 0, 'the slipped stretch must go red');
  for (const s of red) assert.ok(s.startFrame >= 6 * FPS, `red at ${s.startFrame} should be inside the slipped part`);
  assert.ok(edited.filter((s) => s.endFrame <= 6 * FPS).every((s) => s.ready), 'the untouched head went red');
});

test('a gap is neither red nor work', () => {
  const segs = run([clip('c1', 'a1', 0, 4, 0), clip('c2', 'a1', 10, 4, 0)]);
  const gap = segs.filter((s) => s.startFrame >= 4 * FPS && s.endFrame <= 10 * FPS);
  assert.ok(gap.length > 0);
  assert.ok(gap.every((s) => s.empty && s.ready), 'a gap must not ask to be cached');
});

test('a long section is capped so the bar stays a bar', () => {
  const segs = run([clip('c1', 'a1', 0, 3600, 0)]);
  assert.ok(segs.length <= 240, `got ${segs.length} slices`);
});


test('a source the builder declined as already fast counts as ready, not red forever', () => {
  const raw = { id: 'a3', path: 'C:/small1080.mp4', url: 'file:///C:/small1080.mp4' };
  const list = [...assets, raw];
  const mk = () => sectionSegments({ clips: [clip('c1', 'a3', 0, 6, 0)], assets: list, fps: FPS,
    hasWindow: () => true, segmentSeconds: 2 });
  assert.ok(mk().every((s) => !s.ready), 'precondition: an un-proxied source starts red');
  markSourceSeeksFast(raw.path);
  assert.equal(sourceSeeksFast(raw), true);
  assert.ok(mk().every((s) => s.ready), 'once declined as already fast it must stop being red');
});

test('a source the builder failed on is remembered so it is not retried in a loop', () => {
  assert.equal(sourceBuildFailed('C:/broken.mp4'), false);
  markSourceFailed('C:/broken.mp4');
  assert.equal(sourceBuildFailed('C:/broken.mp4'), true);
  // Failing is not the same as being ready: the bar must stay honest about it.
  assert.equal(sourceSeeksFast({ path: 'C:/broken.mp4', url: 'file:///C:/broken.mp4' }), false);
});

process.on('exit', () => { try { fs.unlinkSync(out); } catch {} });
