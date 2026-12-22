#!/usr/bin/env node
/**
 * MANUAL public-beta release to GitHub (ar3emis/cuetwin). Never run by CI or
 * by the app. Needs a token with "Contents: read and write" on the repo:
 *
 *   set GH_TOKEN=github_pat_...            (PowerShell: $env:GH_TOKEN="...")
 *   node scripts/publish-release.cjs --notes "What changed" [--skip-build] [--draft] [--dry-run]
 *
 * Steps: payload checks -> refuses if tag v<version> already exists (bump
 * package.json "version" + beta-release.json first) -> npm run dist:beta ->
 * verifies release/beta/CueTwin-Beta-Setup-x64.exe against latest.yml ->
 * creates a DRAFT release v<version>, uploads installer + latest.yml
 * (+ blockmap), then publishes it (unless --draft). Publishing last means
 * .../releases/latest/download/* never points at a release without assets.
 * The release is a normal (non-prerelease) release: GitHub's "latest" URL
 * ignores prereleases, and both the website link and the in-app updater use it.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const publish = (pkg.build?.publish || []).find(p => p.provider === 'github') || { owner: 'ar3emis', repo: 'cuetwin' };
const OWNER = publish.owner, REPO = publish.repo;
const ARTIFACT = pkg.build?.nsis?.artifactName || 'CueTwin-Beta-Setup-x64.exe';
const OUT = path.join(root, pkg.build?.directories?.output || 'release/beta');
const args = process.argv.slice(2);
const has = f => args.includes(f);
const opt = (f, d = '') => { const i = args.indexOf(f); return i >= 0 ? String(args[i + 1] || '') : d; };
const version = pkg.version;
const tag = `v${version}`;
const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN || '';
const dryRun = has('--dry-run');

function die(msg) { console.error(`\n[publish] ${msg}`); process.exit(1); }
async function gh(method, url, body, headers = {}) {
  const res = await fetch(url.startsWith('http') ? url : `https://api.github.com${url}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'cuetwin-publish', ...(body && !Buffer.isBuffer(body) ? { 'Content-Type': 'application/json' } : {}), ...headers },
    body: body ? (Buffer.isBuffer(body) ? body : JSON.stringify(body)) : undefined,
  });
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: res.status, json, text };
}
function sha512b64(file) { return crypto.createHash('sha512').update(fs.readFileSync(file)).digest('base64'); }
function ymlValue(text, key) { const m = new RegExp(`^${key}:\\s*'?([^'\\n]+)'?`, 'm').exec(text); return m ? m[1].trim() : ''; }

(async () => {
  if (!token && !dryRun) die('Set GH_TOKEN (fine-grained PAT, Contents: read and write on ar3emis/cuetwin). Nothing was changed.');
  console.log(`[publish] ${OWNER}/${REPO} ${tag} -> ${ARTIFACT}`);

  const { checkRelease } = require('./check-beta-release.cjs');
  const report = await checkRelease({ root, reviews: false });
  if (!report.ok && !has('--ignore-checks')) die(`Payload checks failed:\n- ${report.blockers.join('\n- ')}`);

  if (token) {
    const existing = await gh('GET', `/repos/${OWNER}/${REPO}/releases/tags/${tag}`);
    if (existing.status === 200) die(`Release ${tag} already exists. Bump "version" in package.json (and beta-release.json) first.`);
  }

  if (!has('--skip-build')) execSync('npm run dist:beta', { cwd: root, stdio: 'inherit' });
  const installer = path.join(OUT, ARTIFACT);
  const latest = path.join(OUT, 'latest.yml');
  const blockmap = `${installer}.blockmap`;
  for (const f of [installer, latest]) if (!fs.existsSync(f)) die(`Missing build output ${f}`);
  const yml = fs.readFileSync(latest, 'utf8');
  if (ymlValue(yml, 'version') !== version) die(`latest.yml version ${ymlValue(yml, 'version')} != package.json ${version}`);
  if (ymlValue(yml, 'path') !== ARTIFACT) die(`latest.yml path is not ${ARTIFACT}`);
  if (ymlValue(yml, 'sha512') !== sha512b64(installer)) die('latest.yml sha512 does not match the installer; rebuild.');
  const sizeMB = (fs.statSync(installer).size / 1048576).toFixed(1);
  console.log(`[publish] verified ${ARTIFACT} (${sizeMB} MB) against latest.yml`);
  if (dryRun) { console.log('[publish] --dry-run: no release created.'); return; }

  const notes = opt('--notes', `CueTwin public beta ${version}. Free during the beta.`);
  const created = await gh('POST', `/repos/${OWNER}/${REPO}/releases`, {
    tag_name: tag, name: `CueTwin Beta ${version}`, body: `${notes}\n\nDownload: https://github.com/${OWNER}/${REPO}/releases/latest/download/${ARTIFACT}`,
    draft: true, prerelease: false,
  });
  if (created.status !== 201) die(`Create release failed (${created.status}): ${created.text.slice(0, 300)}`);
  const release = created.json;
  const uploadBase = release.upload_url.replace(/\{.*\}$/, '');
  for (const file of [installer, latest, ...(fs.existsSync(blockmap) ? [blockmap] : [])]) {
    const name = path.basename(file);
    process.stdout.write(`[publish] uploading ${name}... `);
    const up = await gh('POST', `${uploadBase}?name=${encodeURIComponent(name)}`, fs.readFileSync(file), { 'Content-Type': 'application/octet-stream' });
    if (up.status !== 201) die(`upload ${name} failed (${up.status}): ${up.text.slice(0, 300)}. The draft release ${release.html_url} was left for you to inspect/delete.`);
    console.log('ok');
  }
  if (has('--draft')) { console.log(`[publish] Draft ready: ${release.html_url}`); return; }
  const pub = await gh('PATCH', `/repos/${OWNER}/${REPO}/releases/${release.id}`, { draft: false, make_latest: 'true' });
  if (pub.status !== 200) die(`Publishing the draft failed (${pub.status}); it is still a draft: ${release.html_url}`);
  console.log(`[publish] Published ${pub.json.html_url}`);
  console.log(`[publish] Stable download: https://github.com/${OWNER}/${REPO}/releases/latest/download/${ARTIFACT}`);
})().catch(e => die(e.stack || e.message));
