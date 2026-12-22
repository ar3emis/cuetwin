/**
 * Public-beta update feed: GitHub Releases + electron-builder's latest.yml.
 *
 * The installer is published under a STABLE name (CueTwin-Beta-Setup-x64.exe),
 * so the website can link .../releases/latest/download/CueTwin-Beta-Setup-x64.exe.
 * latest.yml (written by electron-builder next to the installer) carries the
 * version, file name, size and SHA-512. CueTwin:
 *   1. fetches .../releases/latest/download/latest.yml (no API token, no rate limit),
 *   2. if the version is newer, downloads the installer from the versioned tag
 *      URL (.../releases/download/v<version>/<file>) in the background,
 *      resumable, and verifies size + SHA-512,
 *   3. reports it through the existing update bell; the user clicks
 *      "Install update & restart". It never restarts CueTwin by itself.
 *
 * Installs that receive locally staged builds (a build-stamp.json in the
 * bundle, or a pending-update/ manifest - i.e. the developer machine) keep
 * using the local stage flow; the feed stays off there unless CUETWIN_RELEASE_FEED=1.
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { downloadVerified } = require('./modelStore.cjs');

const DEFAULT_FEED = { owner: 'ar3emis', repo: 'cuetwin' };
const CHECK_EVERY_MS = 6 * 60 * 60 * 1000;

function unquote(v) {
  const t = String(v ?? '').trim();
  if ((t.startsWith("'") && t.endsWith("'")) || (t.startsWith('"') && t.endsWith('"'))) return t.slice(1, -1);
  return t;
}

/** Minimal parser for electron-builder's latest.yml (flat keys + a files list). */
function parseLatestYml(text) {
  const out = { files: [] };
  let inFiles = false;
  let current = null;
  for (const raw of String(text || '').split(/\r?\n/)) {
    if (!raw.trim() || raw.trim().startsWith('#')) continue;
    const top = /^([A-Za-z][\w]*):\s*(.*)$/.exec(raw);
    if (top) {
      inFiles = top[1] === 'files' && top[2] === '';
      current = null;
      if (!inFiles) out[top[1]] = unquote(top[2]);
      continue;
    }
    if (!inFiles) continue;
    const item = /^\s*-\s+([\w]+):\s*(.*)$/.exec(raw);
    if (item) { current = { [item[1]]: unquote(item[2]) }; out.files.push(current); continue; }
    const cont = /^\s+([\w]+):\s*(.*)$/.exec(raw);
    if (cont && current) current[cont[1]] = unquote(cont[2]);
  }
  const main = out.files.find(f => f.url === out.path) || out.files[0] || {};
  return {
    version: out.version || '',
    path: out.path || main.url || '',
    sha512: out.sha512 || main.sha512 || '',
    size: Number(main.size) || 0,
    releaseDate: out.releaseDate || '',
    releaseName: out.releaseName || '',
    releaseNotes: out.releaseNotes || '',
  };
}

function splitVersion(v) {
  const [core, pre = ''] = String(v || '').trim().replace(/^v/i, '').split('+')[0].split(/-(.*)/s);
  return { nums: core.split('.').map(n => Number.parseInt(n, 10) || 0), pre };
}

/** semver-ish: 1.2.0 > 1.2.0-beta.3 > 1.2.0-beta.2 > 1.1.9 */
function compareVersions(a, b) {
  const A = splitVersion(a), B = splitVersion(b);
  for (let i = 0; i < 3; i++) {
    const d = (A.nums[i] || 0) - (B.nums[i] || 0);
    if (d) return Math.sign(d);
  }
  if (A.pre === B.pre) return 0;
  if (!A.pre) return 1;
  if (!B.pre) return -1;
  const pa = A.pre.split('.'), pb = B.pre.split('.');
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    if (pa[i] === undefined) return -1;
    if (pb[i] === undefined) return 1;
    const na = /^\d+$/.test(pa[i]), nb = /^\d+$/.test(pb[i]);
    if (na && nb && Number(pa[i]) !== Number(pb[i])) return Math.sign(Number(pa[i]) - Number(pb[i]));
    if (na !== nb) return na ? -1 : 1;
    if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
  }
  return 0;
}

function allowedUrl(url) {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' || (u.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname));
  } catch { return false; }
}

function feedUrls(config = {}, env = process.env) {
  const feed = { ...DEFAULT_FEED, ...(config.updateFeed || {}) };
  const base = `https://github.com/${feed.owner}/${feed.repo}/releases`;
  const override = env.CUETWIN_UPDATE_FEED_URL;
  const latestUrl = override && allowedUrl(override) ? override : `${base}/latest/download/latest.yml`;
  return {
    latestUrl,
    installerUrl: info => (override && allowedUrl(override)
      ? new URL(encodeURIComponent(info.path), latestUrl).toString()
      : `${base}/download/v${info.version}/${encodeURIComponent(info.path)}`),
  };
}

function createReleaseFeed({ app, config = {}, fetchImpl = fetch, env = process.env, spawnImpl = spawn, onChange = () => {}, now = () => Date.now() } = {}) {
  const userData = () => app.getPath('userData');
  const dir = () => path.join(userData(), 'pending-installer');
  const manifestFile = () => path.join(dir(), 'manifest.json');
  const logFile = () => path.join(userData(), 'update-feed.log');
  const log = line => { try { fs.appendFileSync(logFile(), `[${new Date().toISOString()}] ${line}\n`); } catch { /* best effort */ } };
  let lastCheck = 0;
  let checking = null;
  let progress = null;
  let lastError = '';
  const urls = feedUrls(config, env);

  function enabled() {
    // Private personal installs follow the owner's source/release workflow.
    if (fs.existsSync(path.join(process.resourcesPath || '', 'personal-setup', 'profile.bundle.json'))) return false;
    if (env.CUETWIN_RELEASE_FEED === '0' || config.updateFeed?.enabled === false) return false;
    if (env.CUETWIN_RELEASE_FEED === '1') return true;
    if (!app.isPackaged) return false;
    // Developer installs receive locally staged builds (scripts/stage-app-update.cjs
    // writes electron/build-stamp.json into the bundle and uses pending-update/);
    // keep them on that flow so a public release never replaces a dev build.
    const markers = [
      path.join(__dirname, 'build-stamp.json'),
      path.join(userData(), 'pending-update', 'manifest.json'),
      path.join(userData(), 'pending-update', 'applied.json'),
    ];
    return !markers.some(file => fs.existsSync(file));
  }

  function readManifest() {
    try { return JSON.parse(fs.readFileSync(manifestFile(), 'utf8')); } catch { return null; }
  }

  function clear() {
    try { fs.rmSync(dir(), { recursive: true, force: true }); } catch { /* in use */ }
  }

  function status() {
    const m = readManifest();
    const current = app.getVersion();
    if (m?.verified && m.version && compareVersions(m.version, current) > 0 && fs.existsSync(path.join(dir(), m.file))) {
      return {
        ready: true,
        update: {
          id: `release-${m.version}`,
          kind: 'installer',
          version: m.version,
          title: m.releaseName || `CueTwin ${m.version}`,
          notes: m.releaseNotes || `CueTwin ${m.version} is downloaded and verified.`,
          createdAt: m.releaseDate || m.verifiedAt,
        },
      };
    }
    return { ready: false, downloading: progress, error: lastError || null };
  }

  async function check({ force = false } = {}) {
    if (!enabled()) return { ok: true, enabled: false, ...status() };
    if (checking) return checking;
    if (!force && now() - lastCheck < CHECK_EVERY_MS) return { ok: true, ...status() };
    lastCheck = now();
    checking = (async () => {
      lastError = '';
      const res = await fetchImpl(urls.latestUrl, { redirect: 'follow', signal: AbortSignal.timeout(20000), headers: { 'User-Agent': 'CueTwin-updater' } });
      if (res.status === 404) { log('no published release yet'); return { ok: true, upToDate: true, ...status() }; }
      if (!res.ok) throw new Error(`Update feed HTTP ${res.status}`);
      const info = parseLatestYml(await res.text());
      if (!info.version || !info.path || !info.sha512) throw new Error('Update feed is missing version, path or sha512.');
      if (/[\\/]/.test(info.path) || info.path.includes('..')) throw new Error('Update feed has an unsafe file name.');
      const current = app.getVersion();
      if (compareVersions(info.version, current) <= 0) {
        const m = readManifest();
        if (m && compareVersions(m.version, current) <= 0) clear();
        return { ok: true, upToDate: true, latest: info.version, ...status() };
      }
      const m = readManifest();
      if (m?.verified && m.version === info.version && m.sha512 === info.sha512 && fs.existsSync(path.join(dir(), m.file))) {
        return { ok: true, ...status() };
      }
      if (m && m.version !== info.version) clear();
      const url = urls.installerUrl(info);
      if (!allowedUrl(url)) throw new Error('Refusing a non-HTTPS installer URL.');
      log(`downloading ${info.version} from ${url}`);
      fs.mkdirSync(dir(), { recursive: true });
      fs.writeFileSync(manifestFile(), JSON.stringify({ ...info, file: info.path, verified: false }, null, 2));
      let bytes = info.size;
      if (!bytes) {
        const head = await fetchImpl(url, { method: 'HEAD', redirect: 'follow' });
        bytes = Number(head.headers.get('content-length')) || 0;
      }
      if (!bytes) throw new Error('Update feed has no installer size.');
      progress = { version: info.version, received: 0, total: bytes };
      await downloadVerified(
        { url, file: info.path, bytes, digest: info.sha512, algorithm: 'sha512', encoding: 'base64' },
        { dir: dir(), fetchImpl, log, onProgress: p => { progress = { version: info.version, received: p.received, total: bytes }; } },
      );
      progress = null;
      fs.writeFileSync(manifestFile(), JSON.stringify({ ...info, file: info.path, size: bytes, verified: true, verifiedAt: new Date().toISOString() }, null, 2));
      log(`verified ${info.path} ${info.version}`);
      onChange(status());
      return { ok: true, ...status() };
    })().catch(error => {
      progress = null;
      lastError = error.message;
      log(`check failed: ${error.message}`);
      return { ok: false, error: error.message, ...status() };
    }).finally(() => { checking = null; });
    return checking;
  }

  /**
   * Run the verified NSIS installer silently over the current install.
   * `--updated` keeps shortcuts/install dir, `--force-run` relaunches CueTwin
   * when the user chose "Install update & restart".
   */
  function launchInstaller({ relaunch = true } = {}) {
    const st = status();
    const m = readManifest();
    if (!st.ready || !m) return { ok: false, error: 'No verified installer is waiting.' };
    const exe = path.join(dir(), m.file);
    const args = ['--updated', '/S', ...(relaunch ? ['--force-run'] : [])];
    log(`launching installer ${m.version} ${args.join(' ')}`);
    const child = spawnImpl(exe, args, { detached: true, stdio: 'ignore', windowsHide: false });
    child.unref?.();
    return { ok: true, pid: child.pid };
  }

  function start() {
    if (!enabled()) return;
    const run = () => { void check(); };
    setTimeout(run, 15000).unref?.();
    setInterval(run, CHECK_EVERY_MS).unref?.();
  }

  return { enabled, status, check, launchInstaller, start, urls, clear };
}

module.exports = { parseLatestYml, compareVersions, feedUrls, createReleaseFeed, allowedUrl };
