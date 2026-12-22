#!/usr/bin/env node
/**
 * One-command public release, using the signed-in GitHub CLI for the token:
 *
 *   1. Bump "version" in package.json and beta-release.json.
 *   2. npm run release -- --notes "What changed"
 *
 * Runs scripts/publish-release.cjs (payload checks -> build -> verify latest.yml -> draft release ->
 * upload -> publish) and then the package privacy audit on the build it just made. Installed copies
 * see the new version on their next update check; the website's download button always points at
 * the latest release, so the site needs no change.
 */
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
let token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN || '';
if (!token) {
  try { token = execFileSync('gh', ['auth', 'token'], { encoding: 'utf8' }).trim(); }
  catch { console.error('[release] Sign in to GitHub first: gh auth login'); process.exit(1); }
}
const env = { ...process.env, GH_TOKEN: token };
const args = process.argv.slice(2);

// Build first and audit before anything is uploaded.
if (!args.includes('--skip-build')) execFileSync('npm', ['run', 'dist:beta'], { cwd: root, stdio: 'inherit', shell: true, env });
const { audit } = require('./audit-beta-package.cjs');
audit(path.join(root, 'release', 'beta', 'win-unpacked')).then((report) => {
  if (!report.ok) { console.error(`[release] Package audit failed:\n- ${report.blockers.join('\n- ')}`); process.exit(1); }
  console.log('[release] package audit passed (no private files, voices, keys or model weights)');
  execFileSync('node', [path.join(__dirname, 'publish-release.cjs'), '--skip-build', ...args.filter((a) => a !== '--skip-build')], { cwd: root, stdio: 'inherit', env });
}).catch((e) => { console.error(`[release] ${e.message}`); process.exit(1); });
