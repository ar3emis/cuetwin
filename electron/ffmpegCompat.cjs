'use strict';
/**
 * ffmpeg CLI differences between the bundled build and newer system builds.
 *
 * ffmpeg 7.0 added the generic "-/<option> <file>" form (read the option value
 * from a file) and deprecated -filter_complex_script / -filter_script, which
 * newer builds drop. We pick the spelling per binary: parse `-version`, and for
 * snapshot / unknown builds probe once with a tiny lavfi graph. Results are
 * cached per binary path so an export pays for this at most once per session.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const cache = new Map();

function parseFfmpegVersion(text) {
  const m = /ffmpeg version\s+(\S+)/i.exec(String(text || ''));
  if (!m) return null;
  const raw = m[1];
  const rel = /^n?(\d+)\.(\d+)/i.exec(raw);
  if (rel) return { raw, major: Number(rel[1]), minor: Number(rel[2]), snapshot: false };
  // Git snapshots: "N-118123-g..." or gyan's "2025-01-01-git-...". Unknown age.
  return { raw, major: null, minor: null, snapshot: true };
}

/** true = "-/filter_complex file", false = legacy "-filter_complex_script file", null = unknown. */
function versionSupportsFileOption(version) {
  if (!version || version.major === null || version.major === undefined) return null;
  return version.major >= 7;
}

const SCRIPT_OPTS = /^-(filter_complex_script|filter_script)(:.+)?$/;

function usesFilterScript(args) {
  return Array.isArray(args) && args.some((a) => typeof a === 'string' && SCRIPT_OPTS.test(a));
}

/** Rewrite script options to the form the binary understands. */
function rewriteFilterScriptArgs(args, modern) {
  if (!Array.isArray(args)) return [];
  if (!modern) return [...args];
  return args.map((a) => {
    if (typeof a !== 'string') return a;
    const m = SCRIPT_OPTS.exec(a);
    if (!m) return a;
    const base = m[1] === 'filter_complex_script' ? 'filter_complex' : 'filter';
    return `-/${base}${m[2] || ''}`;
  });
}

async function probeFileOption(bin, run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cuetwin-ffcompat-'));
  const script = path.join(dir, 'probe.ffgraph');
  try {
    fs.writeFileSync(script, 'anullsrc=r=8000:cl=mono,atrim=end_sample=80[o]');
    const res = await run(bin, ['-hide_banner', '-/filter_complex', script, '-map', '[o]', '-f', 'null', '-'], {
      timeoutMs: 15000,
    });
    return res && res.code === 0;
  } catch {
    return false;
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* temp */ }
  }
}

/**
 * Resolve (and cache) whether `bin` wants "-/filter_complex". `run(bin, args, opts)`
 * must resolve to { code, stdout, stderr } (media.run's contract).
 */
async function ffmpegFilterFileMode(bin, run) {
  const key = String(bin || '');
  if (cache.has(key)) return cache.get(key);
  const pending = (async () => {
    let version = null;
    try {
      const res = await run(bin, ['-hide_banner', '-version'], { timeoutMs: 15000 });
      version = parseFfmpegVersion(`${res?.stdout || ''}\n${res?.stderr || ''}`);
    } catch {
      version = null;
    }
    let modern = versionSupportsFileOption(version);
    if (modern === null) modern = await probeFileOption(bin, run);
    return { modern, version: version ? version.raw : 'unknown' };
  })();
  cache.set(key, pending);
  return pending;
}

/** args with any filter-script option rewritten for this binary. No-op when none is used. */
async function filterScriptArgv(bin, args, run) {
  if (!usesFilterScript(args)) return args;
  const { modern } = await ffmpegFilterFileMode(bin, run);
  return rewriteFilterScriptArgs(args, modern);
}

function clearFfmpegCompatCache() {
  cache.clear();
}

module.exports = {
  parseFfmpegVersion,
  versionSupportsFileOption,
  usesFilterScript,
  rewriteFilterScriptArgs,
  ffmpegFilterFileMode,
  filterScriptArgv,
  clearFfmpegCompatCache,
};
