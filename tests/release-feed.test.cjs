const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { parseLatestYml, compareVersions, feedUrls, createReleaseFeed } = require('../electron/releaseFeed.cjs');
const { createAppUpdate } = require('../electron/appUpdate.cjs');

const installer = crypto.randomBytes(512 * 1024);
const sha512 = crypto.createHash('sha512').update(installer).digest('base64');
const yml = (version, hash = sha512) => `version: ${version}
files:
  - url: CueTwin-Beta-Setup-x64.exe
    sha512: ${hash}
    size: ${installer.length}
path: CueTwin-Beta-Setup-x64.exe
sha512: ${hash}
releaseDate: '2026-09-25T07:00:00.000Z'
`;

function serve(routes) {
  const hits = [];
  const srv = http.createServer((req, res) => {
    hits.push(req.url);
    const body = routes[req.url];
    if (body === undefined) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'Content-Length': Buffer.byteLength(body) });
    res.end(body);
  });
  return new Promise(r => srv.listen(0, '127.0.0.1', () => r({ srv, hits, base: `http://127.0.0.1:${srv.address().port}` })));
}
const fakeApp = (userData, version = '1.0.0') => ({ getPath: () => userData, getVersion: () => version, isPackaged: true });

test('latest.yml from electron-builder parses, stable installer name', () => {
  const info = parseLatestYml(yml('1.0.1'));
  assert.equal(info.version, '1.0.1');
  assert.equal(info.path, 'CueTwin-Beta-Setup-x64.exe');
  assert.equal(info.sha512, sha512);
  assert.equal(info.size, installer.length);
});

test('version ordering handles betas', () => {
  assert.equal(compareVersions('1.0.1', '1.0.0'), 1);
  assert.equal(compareVersions('1.0.0', '1.0.0-beta.9'), 1);
  assert.equal(compareVersions('1.0.0-beta.10', '1.0.0-beta.9'), 1);
  assert.equal(compareVersions('v1.2.0', '1.2.0'), 0);
  assert.equal(compareVersions('0.9.9', '1.0.0'), -1);
});

test('default feed points at the stable GitHub latest/download URLs', () => {
  const u = feedUrls({}, {});
  assert.equal(u.latestUrl, 'https://github.com/ar3emis/cuetwin/releases/latest/download/latest.yml');
  assert.equal(u.installerUrl({ version: '1.0.1', path: 'CueTwin-Beta-Setup-x64.exe' }),
    'https://github.com/ar3emis/cuetwin/releases/download/v1.0.1/CueTwin-Beta-Setup-x64.exe');
  assert.equal(feedUrls({}, { CUETWIN_UPDATE_FEED_URL: 'http://evil.example/latest.yml' }).latestUrl,
    'https://github.com/ar3emis/cuetwin/releases/latest/download/latest.yml', 'plain http only for localhost');
});

test('newer release downloads, verifies, and is offered in the bell; install is user-triggered', async () => {
  const { srv, base } = await serve({ '/feed/latest.yml': yml('1.0.1'), '/feed/CueTwin-Beta-Setup-x64.exe': installer });
  const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'cuetwin-feed-'));
  const spawned = [];
  try {
    const feed = createReleaseFeed({
      app: fakeApp(ud), env: { CUETWIN_UPDATE_FEED_URL: `${base}/feed/latest.yml` },
      spawnImpl: (exe, args) => { spawned.push([exe, args]); return { pid: 1, unref() {} }; },
    });
    assert.equal(feed.enabled(), true);
    assert.equal(feed.status().ready, false);
    const r = await feed.check({ force: true });
    assert.equal(r.ok, true, r.error);
    assert.equal(r.ready, true);
    assert.equal(r.update.kind, 'installer');
    assert.equal(r.update.id, 'release-1.0.1');
    assert.deepEqual(fs.readFileSync(path.join(ud, 'pending-installer', 'CueTwin-Beta-Setup-x64.exe')), installer);
    assert.equal(spawned.length, 0, 'nothing runs until the user clicks');

    const updates = createAppUpdate({ app: fakeApp(ud), BrowserWindow: { getAllWindows: () => [] }, isDev: false, releaseFeed: feed });
    assert.equal(updates.status().ready, true);
    assert.equal(updates.status().update.kind, 'installer');
    const req = updates.requestRestart();
    assert.equal(req.ok, true);
    updates.cancelRestart();
    assert.equal(updates.restartKind(), 'installer');
    const launched = feed.launchInstaller({ relaunch: true });
    assert.equal(launched.ok, true);
    assert.deepEqual(spawned[0][1], ['--updated', '/S', '--force-run']);
    assert.ok(spawned[0][0].endsWith(path.join('pending-installer', 'CueTwin-Beta-Setup-x64.exe')));
  } finally { srv.close(); fs.rmSync(ud, { recursive: true, force: true }); }
});

test('same or older version is up to date; no release yet (404) is not an error', async () => {
  const { srv, base } = await serve({ '/a/latest.yml': yml('1.0.0') });
  const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'cuetwin-feed-'));
  try {
    const same = createReleaseFeed({ app: fakeApp(ud), env: { CUETWIN_UPDATE_FEED_URL: `${base}/a/latest.yml` } });
    const r = await same.check({ force: true });
    assert.equal(r.upToDate, true);
    assert.equal(r.ready, false);
    const none = createReleaseFeed({ app: fakeApp(ud), env: { CUETWIN_UPDATE_FEED_URL: `${base}/missing/latest.yml` } });
    const n = await none.check({ force: true });
    assert.equal(n.ok, true);
    assert.equal(n.upToDate, true);
  } finally { srv.close(); fs.rmSync(ud, { recursive: true, force: true }); }
});

test('tampered installer is rejected and never offered', async () => {
  const bad = crypto.createHash('sha512').update('other').digest('base64');
  const { srv, base } = await serve({ '/b/latest.yml': yml('1.0.2', bad), '/b/CueTwin-Beta-Setup-x64.exe': installer });
  const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'cuetwin-feed-'));
  try {
    const feed = createReleaseFeed({ app: fakeApp(ud), env: { CUETWIN_UPDATE_FEED_URL: `${base}/b/latest.yml` } });
    const r = await feed.check({ force: true });
    assert.equal(r.ok, false);
    assert.match(r.error, /integrity/);
    assert.equal(feed.status().ready, false);
  } finally { srv.close(); fs.rmSync(ud, { recursive: true, force: true }); }
});

test('developer installs (locally staged builds applied) stay on the local flow', () => {
  const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'cuetwin-feed-'));
  try {
    fs.mkdirSync(path.join(ud, 'pending-update'));
    fs.writeFileSync(path.join(ud, 'pending-update', 'applied.json'), '{"id":"x"}');
    assert.equal(createReleaseFeed({ app: fakeApp(ud), env: {} }).enabled(), false);
    assert.equal(createReleaseFeed({ app: fakeApp(ud), env: { CUETWIN_RELEASE_FEED: '1' } }).enabled(), true);
    assert.equal(createReleaseFeed({ app: { ...fakeApp(ud), isPackaged: false }, env: {} }).enabled(), false);
    fs.rmSync(path.join(ud, 'pending-update', 'applied.json'));
    fs.writeFileSync(path.join(ud, 'pending-update', 'manifest.json'), '{"id":"y","title":"t"}');
    assert.equal(createReleaseFeed({ app: fakeApp(ud), env: {} }).enabled(), false, 'a staged manifest also marks a dev install');
    fs.rmSync(path.join(ud, 'pending-update'), { recursive: true });
    assert.equal(createReleaseFeed({ app: fakeApp(ud), env: {} }).enabled(), !fs.existsSync(path.join(__dirname, '../electron/build-stamp.json')));
  } finally { fs.rmSync(ud, { recursive: true, force: true }); }
});
