/* The still-window scheduler in src/media/scrubCache.ts: what it asks the main
 * process for, when it retries, and when it must leave a source alone.
 * Runs the real module with a stubbed bridge. */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');

const root = path.resolve(__dirname, '..');
const out = path.join(os.tmpdir(), `scrub-cache-windows-${process.pid}.bundle.cjs`);
require('esbuild').buildSync({
  stdin: {
    contents: "export * from './src/media/scrubCache'; export { markSourceFailed } from './src/media/previewCachePlan';",
    resolveDir: root,
    loader: 'ts',
  },
  bundle: true, platform: 'node', format: 'cjs', outfile: out, logLevel: 'error',
});

// Minimal browser surface the module touches.
const store = new Map();
global.localStorage = { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)) };
let calls = [];
let reply = null;
global.window = {
  // Unref'd: releaseScrubWarming() starts the module's idle cache loop, which reschedules itself for good.
  setTimeout: (fn, ms) => { const t = setTimeout(fn, ms); if (t.unref) t.unref(); return t; },
  clearTimeout: (id) => clearTimeout(id),
  cuetwin: {
    thumbnailStrip: async (file, opts) => {
      calls.push({ file, from: opts.startSeconds, to: opts.endSeconds, maxTiles: opts.maxTiles });
      if (reply) return reply(file, opts);
      const thumbs = [];
      for (let t = opts.startSeconds; t <= opts.endSeconds + 1e-9; t += opts.step) {
        thumbs.push({ seconds: t, path: `${file}-${t}`, url: `file:///${file}-${t}` });
      }
      return { ok: true, thumbs };
    },
  },
};
const sc = require(out);

const FPS = 30;
const PROXIED = { id: 'a1', kind: 'video', path: 'C:/rec1.mp4', url: 'file:///C:/cache/rec1-abc-p1080g8.mp4', durationFrames: 100 * FPS };
const RAW = { id: 'a2', kind: 'video', path: 'C:/rec2.mp4', url: 'file:///C:/rec2.mp4', durationFrames: 100 * FPS };
const clipOf = (asset, id) => ({ id, kind: 'video', assetId: asset.id, startFrame: 0, durationFrames: 100 * FPS, trimBefore: 0 });
const scope = (asset) => ({ id: `s-${asset.id}`, rank: 0, clips: [clipOf(asset, `c-${asset.id}`)], assets: [asset], fps: FPS });
const abort = () => new AbortController().signal;
const progress = (asset) => sc.sectionCacheProgress([clipOf(asset, 'c')], [asset], FPS);

function fresh(asset) {
  sc.invalidateScrubCache();
  calls = [];
  reply = null;
  sc.setPreviewCacheScopes([scope(asset)]);
}

test('neighbouring windows go in one request, and every one of them ends up cached', async () => {
  fresh(PROXIED);
  // 100 s of source = 9 windows of 12 s.
  await sc.warmMissingWindows([clipOf(PROXIED, 'c')], [PROXIED], FPS, abort());
  assert.ok(calls.length <= 3, `9 windows should take 3 requests of up to 4, saw ${calls.length}`);
  assert.equal(calls[0].to - calls[0].from, 48, 'first request spans four windows');
  assert.equal(progress(PROXIED).done, 9);
  assert.equal(progress(PROXIED).done, progress(PROXIED).total);
  // Nothing left to ask for.
  calls = [];
  await sc.warmMissingWindows([clipOf(PROXIED, 'c')], [PROXIED], FPS, abort());
  assert.equal(calls.length, 0);
});

test('a failed window is retried after a pause, not left red for the session', async () => {
  fresh(PROXIED);
  const realNow = Date.now;
  let now = realNow();
  Date.now = () => now;
  try {
    reply = () => ({ ok: false, error: 'timeout' });
    await sc.warmMissingWindows([clipOf(PROXIED, 'c')], [PROXIED], FPS, abort());
    assert.equal(progress(PROXIED).done, 0, 'nothing is cached after a failing run');
    const firstRound = calls.length;
    assert.ok(firstRound > 0);

    // Straight away: still cooling down, so it must not hammer the source.
    await sc.warmMissingWindows([clipOf(PROXIED, 'c')], [PROXIED], FPS, abort());
    assert.equal(calls.length, firstRound, 'no retry inside the cool-down');

    // After the pause the same windows are tried again - and now they work.
    now += 25_000;
    reply = null;
    await sc.warmMissingWindows([clipOf(PROXIED, 'c')], [PROXIED], FPS, abort());
    assert.ok(calls.length > firstRound, 'retried after the cool-down');
    assert.equal(progress(PROXIED).done, 9, 'every window recovered');
  } finally {
    Date.now = realNow;
  }
});

test('a source still waiting for its proxy is not cut from the 4K original', async () => {
  fresh(RAW);
  await sc.warmMissingWindows([clipOf(RAW, 'c')], [RAW], FPS, abort());
  assert.equal(calls.length, 0, 'stills wait for the proxy instead of decoding 4K and being thrown away');
  // Once the proxy exists the same call goes through.
  const proxied = { ...RAW, url: 'file:///C:/cache/rec2-abc-p1080g8.mp4' };
  sc.setPreviewCacheScopes([scope(proxied)]);
  await sc.warmMissingWindows([clipOf(proxied, 'c')], [proxied], FPS, abort());
  assert.ok(calls.length > 0);
  assert.ok(calls.every((c) => /p1080g8/.test(c.file)), 'extraction reads the proxy file');
});

test('a source whose proxy could not be built falls back to the original', async () => {
  fresh(RAW);
  const failedPath = 'C:/rec3.mp4';
  const RAW3 = { ...RAW, id: 'a3', path: failedPath, url: 'file:///C:/rec3.mp4' };
  sc.markSourceFailed(failedPath);
  sc.setPreviewCacheScopes([scope(RAW3)]);
  await sc.warmMissingWindows([clipOf(RAW3, 'c')], [RAW3], FPS, abort());
  assert.ok(calls.length > 0, 'with no proxy coming, the original is the only source there is');
});

test('a run waits out an editing hold instead of finishing having fetched nothing', async () => {
  fresh(PROXIED);
  const keepAlive = setInterval(() => {}, 100); // the module's own timers are unref'd, this keeps the loop up while we wait
  sc.holdScrubWarming('editor-interaction');
  let finished = false;
  const run = sc.warmMissingWindows([clipOf(PROXIED, 'c')], [PROXIED], FPS, abort()).then(() => { finished = true; });
  await new Promise((r) => setTimeout(r, 700));
  assert.equal(finished, false, 'still waiting while the user is working');
  assert.equal(calls.length, 0);
  sc.releaseScrubWarming('editor-interaction');
  await run;
  clearInterval(keepAlive);
  assert.equal(progress(PROXIED).done, 9);
});
