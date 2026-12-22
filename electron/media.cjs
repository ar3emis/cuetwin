/**
 * Media inspection helpers backed by ffmpeg / ffprobe.
 *
 * Three jobs:
 *   probe() - real duration / size / fps so the timeline is accurate
 *   prepare() - remux containers Chromium cannot play (.mkv) into .mp4
 *   analyzeSilence() - find dead air so the AI can cut the useless parts.
 *                      Envelope pass also drops leftover hiss and short clicks
 *                      that a fixed dB floor treats as speech. Optional
 *                      speechAware pass uses local Whisper word timestamps so
 *                      breaths and gulps are cut the same way true silence is.
 */
const { execFile } = require('child_process');
const { spawnTracked } = require('./childJobs.cjs');
const { createThumbnailQueue } = require('./thumbnailQueue.cjs');
const crypto = require('crypto');
const fs = require('fs');
const dataRoot = require('./dataRoot.cjs');
const cacheJanitor = require('./cacheJanitor.cjs');
const os = require('os');
const path = require('path');
const speechTrim = require('./speechTrim.cjs');
const { compensationGainDb, limiterLinear, canUseLinearLoudnorm } = require('./loudnessMath.cjs');

const isWin = process.platform === 'win32';

let cachedFfmpeg = null;
let cachedFfprobe = null;

function whichSync(name) {
  return new Promise((resolve) => {
    execFile(isWin ? 'where' : 'which', [name], { windowsHide: true, timeout: 8000 }, (err, stdout) => {
      if (err) return resolve(null);
      const first = String(stdout || '')
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean)[0];
      resolve(first || null);
    });
  });
}

/** Known install locations when the binary is present but not on PATH (common on Windows). */
function candidateBins(name) {
  const home = os.homedir();
  const local = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  const programFiles = process.env.ProgramFiles || 'C:\\Program Files';
  const programFilesX86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const exe = isWin ? `${name}.exe` : name;
  const fixed = [
    path.join(local, 'Programs', 'ffmpeg', 'bin', exe),
    path.join(local, 'Microsoft', 'WinGet', 'Links', exe),
    path.join(home, 'scoop', 'shims', exe),
    path.join(home, 'scoop', 'apps', 'ffmpeg', 'current', 'bin', exe),
    path.join(programFiles, 'ffmpeg', 'bin', exe),
    path.join(programFiles, 'Gyan', 'ffmpeg', 'bin', exe),
    path.join(programFilesX86, 'ffmpeg', 'bin', exe),
    path.join('C:\\', 'ffmpeg', 'bin', exe),
    path.join('C:\\', 'tools', 'ffmpeg', 'bin', exe),
  ];
  // Winget packages land under a versioned folder: ?/Gyan.FFmpeg_?/ffmpeg-*-full_build/bin/ffmpeg.exe
  try {
    const wingetRoot = path.join(local, 'Microsoft', 'WinGet', 'Packages');
    if (fs.existsSync(wingetRoot)) {
      for (const pkg of fs.readdirSync(wingetRoot)) {
        if (!/ffmpeg/i.test(pkg)) continue;
        const pkgDir = path.join(wingetRoot, pkg);
        let builds = [];
        try {
          builds = fs.readdirSync(pkgDir).filter((n) => /ffmpeg/i.test(n));
        } catch {
          continue;
        }
        for (const build of builds) {
          fixed.push(path.join(pkgDir, build, 'bin', exe));
        }
      }
    }
  } catch {
    // Discovery must never throw - fall through to PATH-only.
  }
  return fixed;
}

function firstExisting(paths) {
  for (const candidate of paths) {
    try {
      if (candidate && fs.existsSync(candidate)) return candidate;
    } catch {
      // ignore
    }
  }
  return null;
}

async function resolveBinary(name, cached) {
  if (cached) return cached;
  const exe = isWin ? `${name}.exe` : name;
  const bundled = firstExisting([
    process.resourcesPath && path.join(process.resourcesPath, 'ffmpeg', exe),
    path.join(__dirname, '..', 'bundled-ffmpeg', exe),
  ]);
  if (bundled) return bundled;
  const fromPath = await whichSync(name);
  if (fromPath) return fromPath;
  return firstExisting(candidateBins(name));
}

async function ffmpegPath() {
  cachedFfmpeg = await resolveBinary('ffmpeg', cachedFfmpeg);
  return cachedFfmpeg;
}

async function ffprobePath() {
  cachedFfprobe = await resolveBinary('ffprobe', cachedFfprobe);
  return cachedFfprobe;
}

function ffmpegArgv(bin, args) {
  const list = Array.isArray(args) ? [...args] : [];
  const name = path.basename(String(bin || ''));
  // Only ffmpeg understands -nostdin. Whisper (openai-whisper) treats it as an
  // unknown CLI flag and dies with "unrecognized arguments: -nostdin".
  if (!/^ffmpeg(\.exe)?$/i.test(name)) return list;
  if (list.includes('-nostdin')) return list;
  return ['-nostdin', ...list];
}

function run(bin, args, { onLine, timeoutMs = 60 * 60 * 1000, env, lowPriority = false } = {}) {
  const IO_CAP = 64 * 1024;
  const cap = (buf, chunk) => {
    const next = buf + chunk;
    return next.length > IO_CAP ? next.slice(-IO_CAP) : next;
  };
  return new Promise((resolve) => {
    const child = spawnTracked(bin, ffmpegArgv(bin, args), {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: env ? { ...process.env, ...env } : undefined,
    });
    if (lowPriority && child.pid) {
      try { os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); }
      catch { /* The OS may not allow changing child priority. */ }
    }
    let stdout = '';
    let stderr = '';
    let tail = '';

    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        /* gone */
      }
    }, timeoutMs);

    child.stdout.on('data', (d) => {
      stdout = cap(stdout, d.toString());
    });
    child.stderr.on('data', (d) => {
      const chunk = d.toString();
      stderr = cap(stderr, chunk);
      if (!onLine) return;
      tail += chunk;
      if (tail.length > 8192) tail = tail.slice(-4096);
      const lines = tail.split(/\r?\n|\r/);
      tail = lines.pop() || '';
      for (const l of lines) onLine(l);
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: `${stderr}\n${err.message}` });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

/**
 * Kill a decode child that stops producing output (corrupt file, a stalled
 * network drive). Every data chunk resets the clock; the child's own close
 * handler then resolves as usual.
 */
function armStallKill(child, ms = 120000) {
  let timer = null;
  const arm = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => { try { child.kill(); } catch { /* gone */ } }, ms);
  };
  arm();
  child.on('close', () => { if (timer) clearTimeout(timer); });
  child.on('error', () => { if (timer) clearTimeout(timer); });
  return arm;
}

function parseFraction(value) {
  if (!value) return 0;
  const [a, b] = String(value).split('/');
  const num = Number(a);
  const den = Number(b || 1);
  if (!den) return 0;
  return num / den;
}

/**
 * A declared video stream is not the same as frames we can decode. Interrupted
 * MediaRecorder captures often leave a 4K avc1 track with no packets, pix_fmt
 * none, and a container of a few kilobytes. Encoding that into a proxy writes
 * an empty MP4 and ffmpeg exits with "received no packets".
 */
function videoStreamLooksDecodable(video, sizeBytes) {
  if (!video) return false;
  const pix = String(video.pix_fmt || '').toLowerCase();
  if (pix && pix !== 'none' && pix !== 'unknown') return true;
  const frames = Number(video.nb_frames);
  if (Number.isFinite(frames) && frames > 0) return true;
  const fps = parseFraction(video.avg_frame_rate || video.r_frame_rate);
  if (fps > 0 && (Number(sizeBytes) || 0) > 50_000) return true;
  return false;
}

const PROBE_MEMO_MAX = 400;
const probeMemo = new Map();

function probeMemoKey(filePath, skipDurationDecode) {
  try {
    const st = fs.statSync(filePath);
    return `${filePath}|${st.size}|${st.mtimeMs}|${skipDurationDecode ? 1 : 0}`;
  } catch {
    return `${filePath}|missing|${skipDurationDecode ? 1 : 0}`;
  }
}

async function probe(filePath, { skipDurationDecode = false } = {}) {
  const fullKey = probeMemoKey(filePath, false);
  const skipKey = probeMemoKey(filePath, true);
  if (probeMemo.has(fullKey)) return probeMemo.get(fullKey);
  if (skipDurationDecode && probeMemo.has(skipKey)) return probeMemo.get(skipKey);

  const pending = probeUncached(filePath, skipDurationDecode);
  probeMemo.set(skipDurationDecode ? skipKey : fullKey, pending);
  try {
    const result = await pending;
    if (!result.ok) {
      probeMemo.delete(fullKey);
      probeMemo.delete(skipKey);
      return result;
    }
    const key = skipDurationDecode && !(Number(result.durationSeconds) > 0) ? skipKey : fullKey;
    probeMemo.set(key, result);
    if (probeMemo.size > PROBE_MEMO_MAX) {
      probeMemo.delete(probeMemo.keys().next().value);
    }
    return result;
  } catch (err) {
    probeMemo.delete(fullKey);
    probeMemo.delete(skipKey);
    throw err;
  }
}

/** Length by decoding the whole file - for containers that carry no duration. 0 when unknown. */
async function decodedDurationSeconds(filePath, timeoutMs) {
  const ff = await ffmpegPath();
  if (!ff) return 0;
  const decoded = await run(
    ff,
    ['-hide_banner', '-nostats', '-progress', 'pipe:1', '-i', filePath, '-f', 'null', '-'],
    { timeoutMs },
  );
  const progressTimes = [...(decoded.stdout || '').matchAll(/out_time_us=(\d+)/g)];
  const lastProgress = progressTimes[progressTimes.length - 1];
  if (lastProgress) {
    const secs = Number(lastProgress[1]) / 1e6;
    if (Number.isFinite(secs) && secs > 0) return secs;
  }
  const times = [...(decoded.stderr || '').matchAll(/time=(\d+):(\d\d):(\d\d(?:\.\d+)?)/g)];
  const last = times[times.length - 1];
  if (last) {
    const secs = Number(last[1]) * 3600 + Number(last[2]) * 60 + Number(last[3]);
    if (Number.isFinite(secs) && secs > 0) return secs;
  }
  return 0;
}

async function probeUncached(filePath, skipDurationDecode) {
  const bin = await ffprobePath();
  if (!bin) return { ok: false, error: 'ffprobe not found on PATH.' };
  if (!fs.existsSync(filePath)) return { ok: false, error: `File not found: ${filePath}` };

  const res = await run(
    bin,
    [
      '-v',
      'error',
      '-print_format',
      'json',
      '-show_format',
      '-show_streams',
      filePath,
    ],
    { timeoutMs: 120000 },
  );

  let data;
  try {
    data = JSON.parse(res.stdout);
  } catch {
    return { ok: false, error: res.stderr.trim().slice(-400) || 'ffprobe returned no data.' };
  }

  const streams = data.streams || [];
  const video = streams.find((s) => s.codec_type === 'video');
  const audio = streams.find((s) => s.codec_type === 'audio');
  let duration =
    Number(data.format?.duration) ||
    Number(video?.duration) ||
    Number(audio?.duration) ||
    0;

  // Streaming-written containers (MediaRecorder WebM) carry no Duration
  // element. Decoding the whole take to learn the length used to make Stop
  // feel like a second encode - 12s of ffmpeg -f null on a long capture.
  // Recordings already know their length from the wall clock; skip that pass.
  const container = `${data.format?.format_name || ''}${path.extname(filePath)}`;
  const streamingContainer = /webm|matroska/i.test(container);
  if ((!Number.isFinite(duration) || duration <= 0) && !skipDurationDecode && !streamingContainer) {
    duration = await decodedDurationSeconds(filePath, 12000);
  }

  return {
    ok: true,
    path: filePath,
    durationSeconds: duration,
    sizeBytes: Number(data.format?.size) || 0,
    container: data.format?.format_name || '',
    width: video ? Number(video.width) : undefined,
    height: video ? Number(video.height) : undefined,
    fps: video ? Number(parseFraction(video.avg_frame_rate || video.r_frame_rate).toFixed(3)) : undefined,
    // Nominal rate the file was recorded at. avg_frame_rate above is what a
    // variable-rate screen capture averaged (~20 for a mostly static 60 fps
    // take); the timeline and "Same as video" export need this one.
    frameRate: video ? (Number(parseFraction(video.r_frame_rate).toFixed(3)) || undefined) : undefined,
    videoCodec: video?.codec_name,
    // YUV matrix tag (bt709, bt470bg, ...); absent when the file has none.
    colorSpace: video?.color_space && video.color_space !== 'unknown' ? video.color_space : undefined,
    audioCodec: audio?.codec_name,
    sampleRate: audio ? Number(audio.sample_rate) || undefined : undefined,
    hasVideo: !!video,
    hasAudio: !!audio,
    hasVideoFrames: videoStreamLooksDecodable(video, Number(data.format?.size) || 0),
  };
}

/** Containers Chromium refuses to play even when the codecs inside are fine. */
const NEEDS_REMUX = new Set(['.mkv', '.avi', '.flv', '.wmv', '.ts', '.m2ts', '.mpg', '.mpeg']);
const COPYABLE_VIDEO = new Set(['h264', 'hevc', 'av1', 'vp8', 'vp9', 'mpeg4']);
const COPYABLE_AUDIO = new Set(['aac', 'mp3', 'opus', 'flac', 'vorbis']);


/**
 * Preview cache lives under userData/cuetwin-cache (proxies, thumbs, waveforms).
 * It can grow large; live cache is kept across sessions. Older builds may leave
 * cuetwin-cache.pending-delete-* folders that startup sweeps. Voice-runtime / autosave / projects are untouched.
 */
function previewCacheRoots(baseDir) {
  // Prefer A:\CueTwin\cuetwin-cache when the data root is available.
  let rootDir = baseDir || os.tmpdir();
  try {
    const preferred = dataRoot.previewCacheDir(dataRoot.getDataRoot());
    const preferredParent = path.dirname(preferred);
    if (preferredParent && fs.existsSync(path.parse(preferredParent).root)) {
      rootDir = preferredParent;
    }
  } catch {}
  return {
    rootDir,
    live: path.join(rootDir, 'cuetwin-cache'),
  };
}

function rmTreeBestEffort(target) {
  try {
    fs.rmSync(target, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 });
    return true;
  } catch {
    return false;
  }
}

/** Delete live cache + any pending-delete folders from a previous quit. */
function clearPreviewCache(baseDir) {
  const { rootDir, live } = previewCacheRoots(baseDir);
  let removed = 0;
  let failed = 0;
  if (fs.existsSync(live)) {
    if (rmTreeBestEffort(live)) removed += 1;
    else failed += 1;
  }
  try {
    for (const name of fs.readdirSync(rootDir)) {
      if (!name.startsWith('cuetwin-cache.pending-delete-')) continue;
      const full = path.join(rootDir, name);
      if (rmTreeBestEffort(full)) removed += 1;
      else failed += 1;
    }
  } catch {
    /* ignore */
  }
  try {
    fs.mkdirSync(live, { recursive: true });
  } catch {
    /* next prepare() will mkdir */
  }
  return { ok: failed === 0, path: live, removed, failed };
}

/**
 * Instant retire on quit: rename the live cache so the process can exit without
 * waiting to delete tens of GB. Startup clearPreviewCache finishes the delete.
 */
/** Delete only cuetwin-cache.pending-delete-* folders; leave the live cache alone. */
function sweepPendingPreviewCacheDeletes(baseDir) {
  const { rootDir, live } = previewCacheRoots(baseDir);
  let removed = 0;
  let failed = 0;
  try {
    for (const name of fs.readdirSync(rootDir)) {
      if (!name.startsWith('cuetwin-cache.pending-delete-')) continue;
      const full = path.join(rootDir, name);
      if (rmTreeBestEffort(full)) removed += 1;
      else failed += 1;
    }
  } catch {
    /* ignore */
  }
  try {
    fs.mkdirSync(live, { recursive: true });
  } catch {
    /* next prepare() will mkdir */
  }
  return { ok: failed === 0, path: live, removed, failed };
}

function retirePreviewCache(baseDir) {
  const { rootDir, live } = previewCacheRoots(baseDir);
  if (!fs.existsSync(live)) {
    return { ok: true, path: live, retired: false };
  }
  const dest = path.join(rootDir, `cuetwin-cache.pending-delete-${Date.now()}`);
  try {
    fs.renameSync(live, dest);
    return { ok: true, path: dest, retired: true };
  } catch (err) {
    // Fall back to best-effort delete if rename fails (e.g. cross-device).
    const cleared = clearPreviewCache(baseDir);
    return { ok: cleared.ok, path: live, retired: false, error: err?.message || String(err) };
  }
}

function cacheDir(baseDir) {
  // Prefer a populated cache so we do not throw away tens of GB of JPEGs/proxies.
  // New installs land on A:\CueTwin\cuetwin-cache (CUETWIN_DATA_ROOT).
  const rootDir = baseDir || os.tmpdir();
  const appDataDir = path.join(rootDir, 'cuetwin-cache');
  let preferred = null;
  try {
    preferred = dataRoot.previewCacheDir(dataRoot.getDataRoot());
  } catch {
    /* ignore */
  }
  const populated = (dir) => {
    try {
      if (!dir || !fs.existsSync(dir)) return false;
      return fs.readdirSync(dir).some((name) => !name.startsWith('.'));
    } catch {
      return false;
    }
  };
  if (populated(preferred)) {
    fs.mkdirSync(preferred, { recursive: true });
    return preferred;
  }
  if (populated(appDataDir)) {
    return appDataDir;
  }
  if (preferred) {
    fs.mkdirSync(preferred, { recursive: true });
    return preferred;
  }
  for (const name of ['doppelcut-cache', 'luminacut-cache']) {
    const legacy = path.join(rootDir, name);
    if (fs.existsSync(legacy)) return legacy;
  }
  fs.mkdirSync(appDataDir, { recursive: true });
  return appDataDir;
}

function cacheKey(filePath) {
  const stat = fs.statSync(filePath);
  return crypto
    .createHash('sha1')
    .update(`${filePath}:${stat.size}:${stat.mtimeMs}`)
    .digest('hex')
    .slice(0, 16);
}

/**
 * Make a file playable in the Remotion preview. Remuxes (stream-copy, no
 * re-encode) when the container is unsupported. Non-48000 audio, including
 * .wav PCM, is resampled with ffmpeg -ar 48000 into a cuetwin-cache proxy
 * keyed by cacheKey. playablePath points at that proxy; the original file is
 * never touched. Already-48000 audio is left as-is.
 */
async function prepareAudioRateProxy(filePath, info, { baseDir, onProgress, inputPath } = {}) {
  const src = inputPath || filePath;
  const bin = await ffmpegPath();
  if (!bin) {
    return { ok: true, playablePath: src, remuxed: false, proxied: false, info, warning: 'ffmpeg not found - preview may not play non-48kHz audio.' };
  }
  const dir = cacheDir(baseDir);
  const outExt = info.hasVideo ? '.mp4' : '.wav';
  const target = path.join(dir, `${path.parse(filePath).name}-${cacheKey(filePath)}-ar48000${outExt}`);
  if (fs.existsSync(target) && fs.statSync(target).size > 0) {
    cacheJanitor.touch(target);
    return { ok: true, playablePath: target, remuxed: false, proxied: true, cached: true, info };
  }
  if (onProgress) onProgress(`Building 48 kHz preview for ${path.basename(filePath)}...`);
  const args = info.hasVideo
    ? ['-hide_banner', '-y', '-i', src, '-c:v', 'copy', '-ar', '48000', '-ac', '1', '-c:a', 'aac', '-movflags', '+faststart']
    : ['-hide_banner', '-y', '-i', src, '-vn', '-ar', '48000', '-ac', '1', '-c:a', 'pcm_s16le'];
  const partial = `${target}.part${outExt}`;
  args.push(partial);
  const res = await run(bin, args);
  if (res.code !== 0 || !fs.existsSync(partial) || fs.statSync(partial).size === 0) {
    try { if (fs.existsSync(partial)) fs.unlinkSync(partial); } catch { /* best effort */ }
    return { ok: true, playablePath: src, remuxed: false, proxied: false, info, warning: `48 kHz preview failed: ${(res.stderr || '').trim().slice(-300)}` };
  }
  fs.renameSync(partial, target);
  return { ok: true, playablePath: target, remuxed: false, proxied: true, info };
}

async function prepare(filePath, { baseDir, onProgress } = {}) {
  const ext = path.extname(filePath).toLowerCase();
  const info = await probe(filePath);
  if (!info.ok) return { ok: false, error: info.error };

  let playablePath = filePath;
  let remuxed = false;
  let cached = false;
  let warning;

  if (NEEDS_REMUX.has(ext)) {
    const bin = await ffmpegPath();
    if (!bin) {
      warning = 'ffmpeg not found - preview may not play .mkv.';
    } else {
      const dir = cacheDir(baseDir);
      const target = path.join(dir, `${path.parse(filePath).name}-${cacheKey(filePath)}.mp4`);
      if (fs.existsSync(target) && fs.statSync(target).size > 0) {
        playablePath = target;
        remuxed = true;
        cached = true;
      } else {
        const canCopyVideo = !info.videoCodec || COPYABLE_VIDEO.has(info.videoCodec);
        const canCopyAudio = !info.audioCodec || COPYABLE_AUDIO.has(info.audioCodec);
        const args = [
          '-hide_banner',
          '-y',
          '-i',
          filePath,
          '-c:v',
          canCopyVideo ? 'copy' : 'libx264',
          '-c:a',
          canCopyAudio ? 'copy' : 'aac',
          '-movflags',
          '+faststart',
          target,
        ];

        if (onProgress) onProgress(`Remuxing ${path.basename(filePath)}  ->  mp4 for preview...`);

        const total = info.durationSeconds || 0;
        const res = await run(bin, args, {
          onLine: (line) => {
            const m = line.match(/time=(\d+):(\d+):(\d+\.\d+)/);
            if (m && onProgress && total) {
              const secs = +m[1] * 3600 + +m[2] * 60 + +m[3];
              onProgress(`Remuxing preview... ${Math.min(100, Math.round((secs / total) * 100))}%`);
            }
          },
        });

        if (res.code !== 0 || !fs.existsSync(target)) {
          warning = `Remux failed: ${res.stderr.trim().slice(-300)}`;
        } else {
          playablePath = target;
          remuxed = true;
        }
      }
    }
  }

  // Preview proxy for anything Chromium/Remotion will not clock at 48 kHz,
  // including .wav PCM. Skip when ffprobe already reports 48000.
  if (info.hasAudio && info.sampleRate && info.sampleRate !== 48000) {
    const proxied = await prepareAudioRateProxy(filePath, info, { baseDir, onProgress, inputPath: playablePath });
    return {
      ok: true,
      playablePath: proxied.playablePath,
      remuxed: remuxed || proxied.playablePath !== filePath,
      proxied: !!proxied.proxied || proxied.playablePath !== filePath,
      cached: cached || !!proxied.cached,
      info,
      ...(proxied.warning || warning ? { warning: proxied.warning || warning } : {}),
    };
  }

  return {
    ok: true,
    playablePath,
    remuxed,
    proxied: false,
    cached,
    info,
    ...(warning ? { warning } : {}),
  };
}

/**
 * Detect dead air with ffmpeg's silencedetect (audio-only decode, so a 100-minute
 * 4K recording analyses in a couple of minutes).
 *
 * Returns both the silent windows and their complement (the keep-worthy segments).
 */
/**
 * Integrated loudness (LUFS) of one region of a file, via ffmpeg's `loudnorm`
 * analysis pass.
 *
 * LUFS rather than peak level because matching peaks does not match what a
 * listener hears: a compressed voiceover and a dynamic one can share a peak
 * and still sit at very different perceived volumes. `loudnorm` prints its
 * measurements as JSON on stderr, which is what gets parsed back out here.
 *
 * `-ss`/`-t` go before `-i` so they bound the source read rather than the
 * output, matching how the renderer cuts its segments.
 */
async function analyzeLoudness(filePath, { startSeconds = 0, durationSeconds } = {}) {
  const bin = await ffmpegPath();
  if (!bin) return { ok: false, error: 'ffmpeg not found on PATH.' };
  if (!fs.existsSync(filePath)) return { ok: false, error: `File not found: ${filePath}` };

  const args = ['-hide_banner', '-nostats'];
  if (startSeconds > 0) args.push('-ss', String(startSeconds));
  if (durationSeconds > 0) args.push('-t', String(durationSeconds));
  args.push(
    '-i', filePath,
    '-map', '0:a:0?',
    '-af', 'loudnorm=I=-20:TP=-3:LRA=11:print_format=json',
    '-f', 'null', '-',
  );

  const res = await run(bin, args, { timeoutMs: 10 * 60 * 1000 });
  const m = parseLoudnormJson(res.stderr);
  if (!m) {
    return { ok: false, error: 'Could not measure loudness (no audio track?).' };
  }
  const lufs = Number(m.input_i);
  if (!Number.isFinite(lufs)) return { ok: false, error: 'Loudness measurement was not a number.' };
  return {
    ok: true,
    lufs,
    truePeakDb: Number(m.input_tp),
    lra: Number(m.input_lra),
    threshold: Number(m.input_thresh),
  };
}

function parseLoudnormJson(stderr) {
  const match = String(stderr || '').match(/\{[^{}]*"input_i"[\s\S]*?\}/);
  if (!match) return null;
  try {
    return JSON.parse(match[0]);
  } catch {
    return null;
  }
}

function uniqueSibling(filePath, suffix) {
  const dir = path.dirname(filePath);
  let stem = path.basename(filePath, path.extname(filePath));
  stem = stem.replace(/-(pcm|leveled|enhanced)(-\d+)...$/i, '');
  let candidate = path.join(dir, `${stem}${suffix}.wav`);
  for (let i = 2; fs.existsSync(candidate) && i < 1000; i++) {
    candidate = path.join(dir, `${stem}${suffix}-${i}.wav`);
  }
  return candidate;
}

async function measureRmsDb(bin, filePath, startSeconds, durationSeconds) {
  const args = ['-hide_banner', '-nostats'];
  if (startSeconds > 0) args.push('-ss', String(startSeconds));
  if (durationSeconds > 0) args.push('-t', String(durationSeconds));
  args.push(
    '-i', filePath,
    '-map', '0:a:0?',
    '-af', 'astats=metadata=0:reset=0',
    '-f', 'null', '-',
  );
  const res = await run(bin, args, { timeoutMs: 2 * 60 * 1000 });
  // astats prints the whole-file RMS at the end. Per-frame metadata starts
  // with the opening silence and must not decide whether a take is silent.
  const matches = [...String(res.stderr || '').matchAll(/RMS level dB:\s*(-?(?:inf|[\d.]+))/gi)];
  const match = matches[matches.length - 1];
  if (!match) return null;
  if (/inf/i.test(match[1])) return -Infinity;
  const db = Number(match[1]);
  return Number.isFinite(db) ? db : null;
}

function openingVolumeFilter(gain0, windowSec = 0.85) {
  const g = Number(gain0).toFixed(4);
  const w = Number(windowSec).toFixed(2);
  // Commas inside the expression must be escaped so they are not filter separators.
  return `volume=if(lt(t\\,${w})\\,${g}+(1-${g})*t/${w}\\,1):eval=frame`;
}

async function extractAudioRegion(bin, filePath, startSeconds, durationSeconds) {
  const start = Number(startSeconds) || 0;
  const dur = Number(durationSeconds) || 0;
  if (start <= 0.02 && !(dur > 0)) return { ok: true, path: filePath, extracted: false };
  const out = uniqueSibling(filePath, '-pcm');
  const args = ['-hide_banner', '-y'];
  if (start > 0.02) args.push('-ss', String(start));
  if (dur > 0) args.push('-t', String(dur));
  args.push('-i', filePath, '-vn', '-ac', '1', '-c:a', 'pcm_s16le', out);
  const res = await run(bin, args, { timeoutMs: 10 * 60 * 1000 });
  if (res.code !== 0 || !fs.existsSync(out)) {
    return { ok: false, error: 'Could not isolate this clip\'s audio.' };
  }
  return { ok: true, path: out, extracted: true };
}

async function applyVolumeDb(bin, filePath, gainDb, truePeakDb) {
  const out = uniqueSibling(filePath, '-leveled');
  const limit = limiterLinear(truePeakDb);
  const af = `volume=${gainDb.toFixed(2)}dB,alimiter=limit=${limit.toFixed(5)}:attack=5:release=50:level=false`;
  const write = await run(bin, [
    '-hide_banner', '-y', '-i', filePath, '-vn', '-ac', '1',
    '-af', af,
    '-c:a', 'pcm_s16le',
    out,
  ], { timeoutMs: 10 * 60 * 1000 });
  if (write.code !== 0 || !fs.existsSync(out)) {
    return { ok: false, error: 'Could not match loudness on this take.' };
  }
  return { ok: true, path: out };
}

/**
 * Rewrite a take to WAV at a target LUFS, optionally pulling a hot opening
 * clause down first. Never overwrites the source file.
 */
async function transcodeWav(filePath) {
  const bin = await ffmpegPath();
  if (!bin) return { ok: false, error: 'ffmpeg not found on PATH.' };
  if (!fs.existsSync(filePath)) return { ok: false, error: `File not found: ${filePath}` };
  if (/\.wav$/i.test(filePath)) return { ok: true, path: filePath };
  const out = uniqueSibling(filePath, '-pcm');
  const args = ['-hide_banner', '-y', '-i', filePath, '-vn', '-ac', '1', '-c:a', 'pcm_s16le', out];
  const res = await run(bin, args, { timeoutMs: 10 * 60 * 1000 });
  if (res.code !== 0 || !fs.existsSync(out)) {
    return { ok: false, error: 'Could not convert this take to WAV.' };
  }
  return { ok: true, path: out };
}

async function levelAudio(filePath, {
  targetLufs = -20,
  truePeakDb = -3,
  evenDynamics = true,
  skipOpeningTame = false,
  startSeconds = 0,
  durationSeconds = 0,
} = {}) {
  const bin = await ffmpegPath();
  if (!bin) return { ok: false, error: 'ffmpeg not found on PATH.' };
  if (!fs.existsSync(filePath)) return { ok: false, error: `File not found: ${filePath}` };

  const region = await extractAudioRegion(bin, filePath, startSeconds, durationSeconds);
  if (!region.ok) return region;
  const source = region.path;

  // Match the Audio tab's own range. Its slider stops at -14, so a louder
  // target can only come from a stale or foreign stored value - and it made
  // takes several dB hotter than anything the app itself can ask for.
  const I = Math.min(-14, Math.max(-24, Number(targetLufs) || -20));
  const TP = Math.min(-0.1, Math.max(-6, Number(truePeakDb) || -3));
  // Keep programme-wide LRA. A tight LRA plus a makeup boost is what made
  // short voice takes jump at the ear.
  const LRA = 11;

  // Already sitting at the target? Running the chain again only stacks
  // another compressor generation - and another "-leveled" file - onto a take
  // that was already right, which is what turned repeated Normalize clicks
  // into a flatter, louder take instead of a no-op.
  const before = await analyzeLoudness(source);
  const beforeTp = Number(before?.truePeakDb);
  // Silence is not a quiet take. Lifting something this low to the target
  // means 30-50 dB of makeup gain, which turns the noise floor - and every
  // tick in it - into the programme. Measure it directly: loudnorm reports
  // nothing useful at all for a file that is effectively silent.
  const rms = await measureRmsDb(bin, source, 0, 0);
  if (rms != null && rms < -60) {
    return {
      ok: false,
      path: source,
      extracted: !!region.extracted,
      error: rms === -Infinity
        ? 'This take is silent, so levelling it would only amplify the noise.'
        : `This take is silent (${rms.toFixed(1)} dB), so levelling it would only amplify the noise.`,
    };
  }
  if (
    before?.ok
    && Number.isFinite(before.lufs)
    && Math.abs(before.lufs - I) <= 0.5
    && (!Number.isFinite(beforeTp) || beforeTp <= TP + 0.35)
  ) {
    let durationKept;
    try {
      const info = await probe(source);
      if (info?.ok) durationKept = info.durationSeconds;
    } catch {
      /* duration is optional */
    }
    return {
      ok: true,
      path: source,
      durationSeconds: durationKept,
      extracted: !!region.extracted,
      unchanged: true,
    };
  }

  const filters = [
    'highpass=f=80',
    // ElevenLabs can return isolated digital impulses inside words. Remove
    // those before compression and loudness gain make them audible clicks.
    'adeclick=t=2',
    // Catch plosives without makeup gain - the loudness pass sets the level.
    'acompressor=threshold=0.15:ratio=2.5:attack=6:release=90:makeup=1:knee=4',
  ];

  if (evenDynamics && !skipOpeningTame) {
    const first = await measureRmsDb(bin, source, 0, 0.85);
    const rest = await measureRmsDb(bin, source, 0.85, 0);
    if (first != null && rest != null && rest > -50 && first - rest >= 1.2) {
      const cut = Math.min(9, first - rest);
      filters.push(openingVolumeFilter(Math.pow(10, -cut / 20)));
    }
  }

  const measureAf = `${filters.join(',')},loudnorm=I=${I}:TP=${TP}:LRA=${LRA}:print_format=json`;
  const measure = await run(bin, [
    '-hide_banner', '-nostats', '-i', source, '-map', '0:a:0?',
    '-af', measureAf, '-f', 'null', '-',
  ], { timeoutMs: 10 * 60 * 1000 });
  const measured = parseLoudnormJson(measure.stderr);
  const measuredI = Number(measured?.input_i);

  let loudnorm = `loudnorm=I=${I}:TP=${TP}:LRA=${LRA}`;
  if (canUseLinearLoudnorm({ ...measured, input_i: measuredI })) {
    loudnorm =
      `loudnorm=I=${I}:TP=${TP}:LRA=${LRA}` +
      `:measured_I=${measured.input_i}` +
      `:measured_LRA=${measured.input_lra}` +
      `:measured_TP=${measured.input_tp}` +
      `:measured_thresh=${measured.input_thresh}` +
      `:offset=${measured.target_offset}` +
      `:linear=true`;
  }
  const limit = limiterLinear(TP);
  filters.push(loudnorm);
  filters.push(`alimiter=limit=${limit.toFixed(5)}:attack=5:release=50:level=false`);
  // loudnorm oversamples to 192 kHz. Keep playback WAVs at the project rate
  // so decoding many speech clips does not stall the audio thread.
  filters.push('aresample=48000');

  let out = uniqueSibling(source, '-leveled');
  const write = await run(bin, [
    '-hide_banner', '-y', '-i', source, '-vn', '-ac', '1',
    '-af', filters.join(','),
    '-c:a', 'pcm_s16le',
    out,
  ], { timeoutMs: 10 * 60 * 1000 });
  if (write.code !== 0 || !fs.existsSync(out)) {
    return { ok: false, error: 'Could not match loudness on this take.' };
  }

  const after = await analyzeLoudness(out);
  let extraDb = compensationGainDb(after.lufs, I);
  // If integrated LUFS looks fine but the true peak is still hot, cut to the
  // ceiling — hot openings / clipped mics often measure "OK" on average.
  const afterTp = Number(after.truePeakDb);
  if (Number.isFinite(afterTp) && afterTp > TP + 0.35) {
    extraDb = Math.min(extraDb, TP - afterTp);
  }
  if (extraDb !== 0) {
    const boosted = await applyVolumeDb(bin, out, extraDb, TP);
    if (boosted.ok && boosted.path) out = boosted.path;
  }

  let durationOut;
  try {
    const info = await probe(out);
    if (info?.ok) durationOut = info.durationSeconds;
  } catch {
    /* duration is optional */
  }
  return { ok: true, path: out, durationSeconds: durationOut, extracted: !!region.extracted };
}

function pythonWhisperEnv() {
  return { PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' };
}

/**
 * ffmpeg silencedetect timestamps are relative to the decoded window. When we
 * seek with `-ss`, add `windowStart` so callers still see source time.
 */
async function collectSilencedetect(
  bin,
  filePath,
  { filter, onProgress, windowStart = 0, windowDuration, durationHint } = {},
) {
  const silences = [];
  let pendingStart = null;
  const args = ['-hide_banner', '-nostats', '-vn'];
  if (windowStart > 0.001) args.push('-ss', String(windowStart));
  if (windowDuration > 0 && Number.isFinite(windowDuration)) args.push('-t', String(windowDuration));
  args.push('-i', filePath, '-af', filter, '-f', 'null', '-');

  const res = await run(bin, args, {
    onLine: (line) => {
      const start = line.match(/silence_start:\s*(-?[\d.]+)/);
      if (start) {
        pendingStart = Math.max(0, Number(start[1])) + windowStart;
        return;
      }
      const end = line.match(/silence_end:\s*([\d.]+)/);
      if (end && pendingStart != null) {
        silences.push({ start: pendingStart, end: Number(end[1]) + windowStart });
        pendingStart = null;
        return;
      }
      const time = line.match(/time=(\d+):(\d+):(\d+\.\d+)/);
      if (time && onProgress && durationHint) {
        const secs = +time[1] * 3600 + +time[2] * 60 + +time[3];
        onProgress(
          `Analysing audio... ${Math.min(100, Math.round((secs / durationHint) * 100))}% (${silences.length} quiet stretches)`,
        );
      }
    },
  });

  return { silences, pendingStart, code: res.code, stderr: res.stderr };
}

const ENERGY_FRAME_SECONDS = 0.01;
// 16 kHz keeps the 4-8 kHz band where a trailing s/f/th lives; at 8 kHz those
// endings measured as silence. Hour-long screen recordings drop to 8 kHz so the
// decoded window stays under ~60 MB.
const ENERGY_SAMPLE_RATE = 16000;
const ENERGY_LONG_SAMPLE_RATE = 8000;
const ENERGY_LONG_WINDOW_SECONDS = 20 * 60;

/**
 * 10 ms dB envelope of the analysis window - what Trim silence reads to tell
 * room tone, soft word edges, and speech apart.
 */
async function collectEnergyDbFrames(bin, filePath, { windowStart = 0, windowDuration } = {}) {
  const rate = windowDuration > ENERGY_LONG_WINDOW_SECONDS ? ENERGY_LONG_SAMPLE_RATE : ENERGY_SAMPLE_RATE;
  const args = ['-hide_banner', '-nostats', '-vn'];
  if (windowStart > 0.001) args.push('-ss', String(windowStart));
  if (windowDuration > 0 && Number.isFinite(windowDuration)) args.push('-t', String(windowDuration));
  args.push('-i', filePath, '-ac', '1', '-ar', String(rate), '-f', 's16le', '-');
  const res = await runBinary(bin, args, { timeoutMs: 10 * 60 * 1000 });
  const pcm = res.stdout;
  const sampleCount = Math.floor((pcm?.length || 0) / 2);
  if (!sampleCount) return { ok: false, frames: [], frameSeconds: ENERGY_FRAME_SECONDS };
  const frameSize = Math.max(1, Math.round(rate * ENERGY_FRAME_SECONDS));
  const frames = [];
  for (let i = 0; i < sampleCount; i += frameSize) {
    const end = Math.min(sampleCount, i + frameSize);
    if (end - i < 4) break;
    let sum = 0;
    for (let s = i; s < end; s++) {
      const v = pcm.readInt16LE(s * 2) / 32768;
      sum += v * v;
    }
    const rms = Math.sqrt(sum / (end - i));
    frames.push(rms > 1e-8 ? 20 * Math.log10(rms) : -100);
  }
  return { ok: frames.length > 0, frames, frameSeconds: ENERGY_FRAME_SECONDS };
}

async function analyzeSilence(filePath, options = {}) {
  const thresholdDb = options.thresholdDb ?? -32;
  const minSilenceSeconds = options.minSilenceSeconds ?? 1.0;
  const padSeconds = options.padSeconds ?? 0.25;
  const onProgress = options.onProgress;
  const speechAware = options.speechAware === true;
  const minNonSpeechSeconds = options.minNonSpeechSeconds ?? 0.28;

  const bin = await ffmpegPath();
  if (!bin) return { ok: false, error: 'ffmpeg not found on PATH.' };

  const info = await probe(filePath);
  if (!info.ok) return { ok: false, error: info.error };
  if (!info.hasAudio) return { ok: false, error: 'This file has no audio track, so silence detection cannot run.' };

  let duration = Number(info.durationSeconds) || 0;
  const windowStart = Math.max(0, Number(options.startSeconds) || 0);
  const requestedDur = Number(options.durationSeconds);
  if (!(duration > 0)) {
    // A fresh voice recording is streaming-written WebM with no length header,
    // so probe says 0 until its processed WAV replaces it. Treating 0 as the
    // real length made the first Trim report "too short" and the next one
    // (after the swap) work. Trust the clip's own window, else decode.
    duration =
      requestedDur > 0 && Number.isFinite(requestedDur)
        ? windowStart + requestedDur
        : await decodedDurationSeconds(filePath, 10 * 60 * 1000);
  }
  const windowDur =
    requestedDur > 0 && Number.isFinite(requestedDur) ? requestedDur : Math.max(0, duration - windowStart);
  const windowEnd = Math.min(duration, windowStart + windowDur);
  if (windowEnd - windowStart < 0.05) {
    return { ok: false, error: 'That clip is too short to analyse.' };
  }

  if (onProgress) {
    onProgress(
      speechAware
        ? `Listening for speech, breaths, and dead air in ${Math.round(windowEnd - windowStart)}s...`
        : `Scanning ${Math.round(windowEnd - windowStart)}s of audio for dead air...`,
    );
  }

  // Edge pads stay generous so soft sentence endings are not clipped. Internal
  // pads stay tight so mid-clip flat gaps (>= minSilence) are not glued shut.
  const energyPad = Math.max(padSeconds, 0.24);
  const endPad = Math.max(energyPad, 0.32);
  const internalPad = Math.min(padSeconds, 0.12);

  const envelope = await collectEnergyDbFrames(bin, filePath, {
    windowStart,
    windowDuration: windowEnd - windowStart,
  });

  let cuts;
  let method;
  let gateDb = thresholdDb;
  let noiseFloor;
  let speechDb;
  let pauses;
  let longestPause;
  if (envelope.ok && envelope.frames.length >= 8) {
    const plan = speechTrim.planEnergyTrim(envelope.frames, {
      frameSeconds: envelope.frameSeconds,
      windowStart,
      windowEnd,
      thresholdDb,
      minSilenceSeconds,
      padSeconds: energyPad,
      endPadSeconds: endPad,
      internalPadSeconds: internalPad,
    });
    cuts = plan.cuts;
    method = 'energy-envelope';
    gateDb = plan.gateDb;
    noiseFloor = plan.floorDb;
    speechDb = plan.speechDb;
    pauses = plan.pauses;
    longestPause = plan.longestPauseSeconds;
  } else {
    // No envelope (odd codec): ffmpeg's fixed-floor silencedetect, padded the same way.
    const energy = await collectSilencedetect(bin, filePath, {
      filter: `silencedetect=noise=${thresholdDb}dB:d=${minSilenceSeconds}`,
      onProgress: speechAware ? undefined : onProgress,
      windowStart,
      windowDuration: windowEnd - windowStart,
      durationHint: windowEnd - windowStart,
    });
    if (energy.code !== 0 && !energy.silences.length && energy.pendingStart == null) {
      return { ok: false, error: energy.stderr.trim().slice(-400) || 'silencedetect failed.' };
    }
    if (energy.pendingStart != null) energy.silences.push({ start: energy.pendingStart, end: windowEnd });
    const keepFallback = speechTrim.keepFromCuts(energy.silences, {
      windowStart,
      windowEnd,
      padSeconds: energyPad,
      endPadSeconds: endPad,
      internalPadSeconds: internalPad,
      minKeepSeconds: 0.15,
    });
    cuts = speechTrim.silencesFromKeep(keepFallback, windowStart, windowEnd);
    method = 'energy';
    pauses = energy.silences.filter((s) => s.start > windowStart + 0.01 && s.end < windowEnd - 0.01);
    longestPause = speechTrim.longestRunSeconds(pauses);
  }

  let warning;
  let wordCount = 0;
  if (speechAware) {
    onProgress?.('Finding spoken words (this also catches breaths and gulps)...');
    let transcript;
    try {
      transcript = await transcribeMedia(
        filePath,
        {
          wordTimestamps: true,
          startSeconds: windowStart,
          durationSeconds: windowEnd - windowStart,
          model: options.whisperModel || process.env.CUETWIN_WHISPER_MODEL || 'tiny.en',
        },
        onProgress,
      );
    } catch (err) {
      transcript = { ok: false, error: err.message };
    }
    const rawWords = transcript.ok
      ? transcript.words?.length
        ? transcript.words
        : speechTrim.extractWordsFromTranscript({ segments: transcript.segments || [] })
      : [];
    wordCount = rawWords.length;
    if (transcript.ok && rawWords.length && envelope.ok) {
      // Breaths go only where Whisper heard no word AND nothing is as loud as speech.
      cuts = [
        ...cuts,
        ...speechTrim.breathCuts(envelope.frames, rawWords, {
          frameSeconds: envelope.frameSeconds,
          windowStart,
          windowEnd,
          speechDb,
          minNonSpeechSeconds,
        }),
      ];
      method = 'speech';
    } else {
      warning = transcript.ok
        ? 'Speech detection heard no words, so only quiet stretches were cut.'
        : `Speech detection unavailable (${transcript.error || 'no Whisper'}). Only quiet stretches were cut; breaths stay in.`;
    }
  }

  const keep = speechTrim.complementIntervals(cuts, windowStart, windowEnd);
  const keptSeconds = speechTrim.keptSeconds(keep);
  const silences = speechTrim.silencesFromKeep(keep, windowStart, windowEnd);

  return {
    ok: true,
    path: filePath,
    durationSeconds: duration,
    thresholdDb,
    minSilenceSeconds,
    minNonSpeechSeconds: speechAware ? minNonSpeechSeconds : undefined,
    speechAware,
    method,
    wordCount,
    warning,
    silences,
    segments: speechTrim.formatSegments(keep),
    // For the "nothing to cut" message: what the detector actually heard.
    gateDb: Math.round(gateDb),
    noiseFloorDb: noiseFloor == null ? undefined : Math.round(noiseFloor),
    pausesFound: pauses.length,
    internalPausesFound: pauses.length,
    longestPauseSeconds: Number.isFinite(longestPause) ? Number(longestPause.toFixed(2)) : undefined,
    keptSeconds: Number(keptSeconds.toFixed(2)),
    removedSeconds: Number((windowEnd - windowStart - keptSeconds).toFixed(2)),
  };
}

/**
 * Find the moments where the picture actually changes.
 *
 * Silence alone is a bad proxy for "useless" - a screen recording where someone
 * works quietly is silent but far from dead. This decodes keyframes only
 * (`-skip_frame nokey`, so a 100-minute 4K file is seconds of work, not minutes)
 * at thumbnail size and reports the timestamps whose scene score clears
 * `sceneThreshold`.
 */
async function analyzeMotion(
  filePath,
  { sceneThreshold = 0.03, onProgress } = {},
) {
  const bin = await ffmpegPath();
  if (!bin) return { ok: false, error: 'ffmpeg not found on PATH.' };

  const info = await probe(filePath);
  if (!info.ok) return { ok: false, error: info.error };
  if (!info.hasVideo) return { ok: false, error: 'This file has no video track.' };

  const duration = info.durationSeconds;
  if (onProgress) onProgress('Scanning the picture for visual activity...');

  const changes = [];
  const res = await run(
    bin,
    [
      '-hide_banner',
      '-nostats',
      '-skip_frame',
      'nokey',
      '-i',
      filePath,
      '-an',
      '-vf',
      `scale=192:-2,select='gt(scene,${sceneThreshold})',metadata=print`,
      '-f',
      'null',
      '-',
    ],
    {
      onLine: (line) => {
        const m = line.match(/pts_time:([\d.]+)/);
        if (m) {
          changes.push(Number(m[1]));
          return;
        }
        const time = line.match(/time=(\d+):(\d+):(\d+\.\d+)/);
        if (time && onProgress && duration) {
          const secs = +time[1] * 3600 + +time[2] * 60 + +time[3];
          onProgress(
            `Scanning picture... ${Math.min(100, Math.round((secs / duration) * 100))}% (${changes.length} changes)`,
          );
        }
      },
    },
  );

  if (res.code !== 0 && !changes.length) {
    return { ok: false, error: res.stderr.trim().slice(-400) || 'scene detection failed.' };
  }

  changes.sort((a, b) => a - b);
  return {
    ok: true,
    path: filePath,
    durationSeconds: duration,
    sceneThreshold,
    changeCount: changes.length,
    changes,
  };
}

/**
 * Region-aware visual activity.
 *
 * `analyzeMotion` answers "did the picture change", which is too blunt for a
 * screen recording: an AI agent streaming a wall of text into a chat pane scores
 * as much motion as a 3D viewport being rebuilt, but only one of them is worth
 * watching at full speed.
 *
 * So decode a small greyscale copy and score each half of the screen separately.
 * The caller says where the split is (`splitX`, a 0-1 fraction of the width);
 * for a Blender-left / agent-right layout that yields, per second:
 *
 *   left  high, right any   -> the 3D scene is being rebuilt   (keep at 1x)
 *   left  ~0,   right high  -> the agent is only typing        (safe to speed up)
 *   both  ~0                -> nothing is happening            (cut)
 *
 * `leftLuma` catches the other failure mode: when an unrelated app (a browser,
 * Discord, an inbox) is fullscreen, the normally-dark viewport half turns bright.
 *
 * Decoding is done at `sampleFps` on a tiny frame, so cost is bounded by decode
 * speed rather than resolution - a 100-minute 4K file is a few minutes.
 */
async function analyzeActivity(
  filePath,
  { sampleFps = 2, splitX = 0.48, width = 160, onProgress } = {},
) {
  const bin = await ffmpegPath();
  if (!bin) return { ok: false, error: 'ffmpeg not found on PATH.' };

  const info = await probe(filePath);
  if (!info.ok) return { ok: false, error: info.error };
  if (!info.hasVideo) return { ok: false, error: 'This file has no video track.' };

  const duration = info.durationSeconds || 0;
  const w = Math.max(32, Math.round(width / 2) * 2);
  const h = Math.max(18, Math.round((w * 9) / 16 / 2) * 2);
  const frameBytes = w * h;
  const cut = Math.max(1, Math.min(w - 1, Math.round(w * splitX)));

  if (onProgress) onProgress(`Scanning ${Math.round(duration)}s for region activity...`);

  return new Promise((resolve) => {
    const child = spawnTracked(
      bin,
      [
        '-hide_banner', '-nostats', '-i', filePath,
        '-an',
        '-vf', `fps=${sampleFps},scale=${w}:${h},format=gray`,
        '-f', 'rawvideo', '-pix_fmt', 'gray', 'pipe:1',
      ],
      { windowsHide: true },
    );
    const touchStall = armStallKill(child);

    /** @type {number[]} */ const left = [];
    /** @type {number[]} */ const right = [];
    /** @type {number[]} */ const leftLuma = [];
    /** @type {number[]} */ const rightLuma = [];

    let carry = Buffer.alloc(0);
    let prev = null;
    let frames = 0;
    let stderr = '';

    const consume = (frame) => {
      let lSum = 0, rSum = 0, lLum = 0, rLum = 0;
      for (let y = 0; y < h; y++) {
        const row = y * w;
        for (let x = 0; x < w; x++) {
          const v = frame[row + x];
          if (x < cut) {
            lLum += v;
            if (prev) lSum += Math.abs(v - prev[row + x]);
          } else {
            rLum += v;
            if (prev) rSum += Math.abs(v - prev[row + x]);
          }
        }
      }
      const lCount = cut * h;
      const rCount = (w - cut) * h;
      // Mean absolute difference per pixel, 0-255. Independent of region size,
      // so the two halves are directly comparable.
      left.push(prev ? Number((lSum / lCount).toFixed(3)) : 0);
      right.push(prev ? Number((rSum / rCount).toFixed(3)) : 0);
      leftLuma.push(Number((lLum / lCount).toFixed(1)));
      rightLuma.push(Number((rLum / rCount).toFixed(1)));
      prev = frame;
      frames++;
      if (onProgress && frames % (sampleFps * 60) === 0 && duration) {
        const secs = frames / sampleFps;
        onProgress(`Scanning regions... ${Math.min(100, Math.round((secs / duration) * 100))}%`);
      }
    };

    child.stdout.on('data', (chunk) => {
      touchStall();
      carry = carry.length ? Buffer.concat([carry, chunk]) : chunk;
      let off = 0;
      while (carry.length - off >= frameBytes) {
        consume(carry.subarray(off, off + frameBytes));
        off += frameBytes;
      }
      carry = off ? carry.subarray(off) : carry;
    });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('error', (err) => resolve({ ok: false, error: err.message }));
    child.on('close', () => {
      if (!frames) {
        return resolve({ ok: false, error: stderr.trim().slice(-400) || 'No frames decoded.' });
      }
      resolve({
        ok: true,
        path: filePath,
        durationSeconds: duration,
        sampleFps,
        splitX,
        frameCount: frames,
        left, right, leftLuma, rightLuma,
      });
    });
  });
}

/**
 * Grab still frames at specific timestamps.
 *
 * This is what lets the assistant actually look at the footage instead of
 * asking the user what is in it. One ffmpeg invocation per frame, seeking with
 * `-ss` before `-i` so it jumps to the nearest keyframe rather than decoding
 * from zero - a handful of frames out of a 100-minute 4K file takes well under
 * a second each.
 */
async function extractFrames(filePath, timestamps, { baseDir, width = 512, onProgress } = {}) {
  const bin = await ffmpegPath();
  if (!bin) return { ok: false, error: 'ffmpeg not found on PATH.' };
  if (!fs.existsSync(filePath)) return { ok: false, error: `File not found: ${filePath}` };
  if (!Array.isArray(timestamps) || !timestamps.length) {
    return { ok: false, error: 'No timestamps requested.' };
  }

  const dir = path.join(cacheDir(baseDir), 'frames');
  fs.mkdirSync(dir, { recursive: true });
  const key = cacheKey(filePath);

  const frames = [];
  for (let i = 0; i < timestamps.length; i++) {
    const t = Math.max(0, Number(timestamps[i]) || 0);
    const target = path.join(dir, `${key}-w${width}-${t.toFixed(2).replace('.', '_')}.jpg`);

    if (!fs.existsSync(target) || fs.statSync(target).size === 0) {
      if (onProgress) onProgress(`Grabbing frame ${i + 1}/${timestamps.length} at ${t.toFixed(1)}s...`);
      const res = await run(
        bin,
        [
          '-hide_banner', '-nostats', '-y',
          '-ss', String(t),
          '-i', filePath,
          '-frames:v', '1',
          '-vf', `scale=${width}:-2`,
          '-q:v', '4',
          target,
        ],
        { timeoutMs: 120000 },
      );
      if (res.code !== 0 || !fs.existsSync(target)) continue;
    }

    frames.push({ seconds: t, path: target });
  }

  if (!frames.length) return { ok: false, error: 'Could not extract any frames.' };
  return { ok: true, path: filePath, width, frames };
}

/**
 * Like run(), but keeps stdout as bytes. Decoding raw PCM through a string
 * mangles every sample above 0x7f, so the waveform reader needs its own spawn.
 */
function runBinary(bin, args, { timeoutMs = 10 * 60 * 1000, maxBytes = 512 * 1024 * 1024 } = {}) {
  return new Promise((resolve) => {
    const child = spawnTracked(bin, ffmpegArgv(bin, args), {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const chunks = [];
    let total = 0;
    let stderr = '';
    let truncated = false;

    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        /* gone */
      }
    }, timeoutMs);

    child.stdout.on('data', (d) => {
      total += d.length;
      if (total > maxBytes) {
        // A pathologically long file must not take the whole app down with it.
        truncated = true;
        try {
          child.kill();
        } catch {
          /* gone */
        }
        return;
      }
      chunks.push(d);
    });
    child.stderr.on('data', (d) => {
      stderr += d.toString();
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ code: -1, stdout: Buffer.concat(chunks), stderr: `${stderr}\n${err.message}`, truncated });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout: Buffer.concat(chunks), stderr, truncated });
    });
  });
}

/** Run tasks with a ceiling on how many ffmpeg processes exist at once. */
async function mapLimit(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      results[i] = await worker(items[i], i);
    }
  });
  await Promise.all(runners);
  return results;
}

/**
 * Sampling intervals a filmstrip may use, in seconds.
 *
 * Snapping to a fixed ladder rather than dividing the range is what makes the
 * cache pay off: two clips over the same part of a recording, or the two halves
 * of a clip that was just split, land on the same grid and therefore reuse the
 * very same JPEGs instead of each extracting its own near-identical set.
 */
const THUMBNAIL_STEPS_SECONDS = [
  0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 1800, 3600,
];

/** Coarsest-but-densest step that covers a span without exceeding the tile budget. */
function pickThumbnailStep(spanSeconds, maxTiles) {
  for (const step of THUMBNAIL_STEPS_SECONDS) {
    if (spanSeconds / step <= maxTiles) return step;
  }
  return THUMBNAIL_STEPS_SECONDS[THUMBNAIL_STEPS_SECONDS.length - 1];
}

/** Ceiling on tiles per request, so one clip cannot monopolise ffmpeg. */
const MAX_THUMBNAILS = 48;
const queueThumbnail = createThumbnailQueue(2);

/**
 * A row of small JPEGs across one span of a file, for the timeline filmstrip.
 *
 * Takes the *clip's* source range rather than the whole file. Spreading a fixed
 * number of samples over an entire recording is useless the moment a clip shows
 * a small part of it - a 30-second cut out of a two-hour capture would land
 * inside a single sample and draw the same frame end to end.
 *
 * Samples land on absolute multiples of a chosen step, never on the range's own
 * subdivisions, so overlapping clips share tiles (see THUMBNAIL_STEPS_SECONDS).
 *
 * Seeking with -ss before -i means each grab jumps to the nearest keyframe
 * instead of decoding from zero, which is what keeps a strip over an hour of 4K
 * down to a few seconds. Everything lands in the same on-disk cache as the
 * proxies, keyed by size+mtime, so reopening a project is instant.
 */
function lastPictureTime(duration) {
  if (!(duration > 0)) return 0;
  return Math.max(0, duration - 1 / 60);
}

function thumbnailTimestamps(from, to, duration, step, budget) {
  const firstIndex = Math.floor(from / step);
  const lastIndex = Math.max(firstIndex, Math.ceil(to / step));
  const cap = duration > 0 ? lastPictureTime(duration) : Infinity;
  const timestamps = [];
  for (let k = firstIndex; k <= lastIndex && timestamps.length <= budget; k++) {
    let t = k * step;
    if (t > cap) {
      if (!timestamps.length || timestamps[timestamps.length - 1] < cap - 1e-6) timestamps.push(cap);
      break;
    }
    timestamps.push(Math.min(t === 0 ? Math.min(step / 4, 0.5) : t, cap));
  }
  if (!timestamps.length) timestamps.push(Math.min(from, Number.isFinite(cap) ? cap : from));
  return timestamps;
}

function thumbnailTarget(dir, key, height, seconds) {
  const stamp = seconds.toFixed(2).replace('.', '_');
  return path.join(dir, `${key}-h${height}-t${stamp}.jpg`);
}

/**
 * A dense row of stills (a scrub window is 49 of them) comes out of ONE decode
 * instead of one ffmpeg process per tile.
 *
 * Spawning per tile costs a process start, a parse of the file's index (5 MB of
 * it on a 90-minute proxy) and a seek, every single time. Measured on a 1.8 GB
 * 1080p proxy: 48 tiles took 5.2 s that way and 0.4 s as one `fps` pass - a
 * 92-minute recording was 40 minutes of exclusive cache work and is now about
 * a minute. `start_time=0` pads a recording that was static when the span begins
 * so frame N is always the picture at `first + N * step`, which is what makes
 * the files interchangeable with the per-tile ones (compared pixel for pixel,
 * mean difference 0.00-0.03 of 255).
 *
 * Returns how many tiles it wrote; whatever it could not do is left for the
 * per-tile path, so a failure here costs speed and nothing else.
 */
const SPAN_MIN_TILES = 8;
let spanSeq = 0;
async function extractThumbnailSpan(bin, filePath, { dir, key, height, step, slots, timeoutMs }) {
  const first = slots[0];
  const frames = slots[slots.length - 1] - first + 1;
  const tmp = path.join(dir, `.span-${process.pid}-${Date.now().toString(36)}-${spanSeq++}`);
  fs.mkdirSync(tmp, { recursive: true });
  let written = 0;
  try {
    const rate = Number((1 / step).toFixed(6));
    const res = await queueThumbnail(() => run(
      bin,
      [
        '-hide_banner', '-nostats', '-y',
        '-threads', '2', '-filter_threads', '1',
        '-ss', String(first * step),
        '-i', filePath,
        '-an',
        '-vf', `fps=fps=${rate}:start_time=0,scale=-2:${height}:flags=fast_bilinear`,
        '-frames:v', String(frames),
        '-threads', '1',
        '-q:v', '5',
        '-start_number', '0',
        path.join(tmp, 's_%05d.jpg'),
      ],
      { timeoutMs, lowPriority: true },
    ));
    const produced = fs.readdirSync(tmp).filter((name) => /^s_\d+\.jpg$/.test(name)).sort();
    // A killed run can leave its last JPEG half written; a finished one cannot.
    const usable = res.code === 0 ? produced.length : Math.max(0, produced.length - 1);
    const wanted = new Set(slots);
    for (let i = 0; i < usable; i++) {
      const slot = first + i;
      if (!wanted.has(slot)) continue;
      const target = thumbnailTarget(dir, key, height, slot === 0 ? Math.min(step / 4, 0.5) : slot * step);
      try {
        if (fs.existsSync(target) && fs.statSync(target).size > 0) continue;
        fs.renameSync(path.join(tmp, produced[i]), target);
        written++;
      } catch {
        /* another request wrote it first, or the file vanished: the tile exists or the per-tile pass will make it */
      }
    }
  } catch {
    /* the per-tile path below picks up whatever is still missing */
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* best effort */ }
  }
  return written;
}

async function thumbnailStrip(
  filePath,
  { baseDir, startSeconds = 0, endSeconds, height = 72, step: forcedStep, maxTiles, concurrency, onProgress, timeoutMs } = {},
) {
  const bin = await ffmpegPath();
  if (!bin) return { ok: false, error: 'ffmpeg not found on PATH.' };
  if (!fs.existsSync(filePath)) return { ok: false, error: `File not found: ${filePath}` };

  const from = Math.max(0, Number(startSeconds) || 0);
  const requestedEnd = Number(endSeconds);
  const windowed = Number.isFinite(requestedEnd) && requestedEnd > from;
  const budget = Math.max(1, Math.min(Number(maxTiles) || MAX_THUMBNAILS, 240));
  const dir = path.join(cacheDir(baseDir), 'thumbs');
  fs.mkdirSync(dir, { recursive: true });
  const key = cacheKey(filePath);
  const parallel = Math.max(1, Math.min(8, Number(concurrency) || 4));

  // Scrub windows already know their span. If those JPEGs are on disk, skip
  // ffprobe and the full-file duration decode that used to run on every window.
  if (windowed) {
    const guessStep = Number(forcedStep) > 0 ? Number(forcedStep) : pickThumbnailStep(requestedEnd - from, budget);
    // Duration 0 = unknown, so the last tile stays on its grid line. Passing
    // requestedEnd here clamped it to one frame short of the window's end, a
    // file name the real pass never writes, so this shortcut could not match
    // an interior window and every one of them went on to ffprobe and a
    // per-tile check.
    const guessTimes = thumbnailTimestamps(from, requestedEnd, 0, guessStep, budget);
    const cached = guessTimes.map((t) => {
      const target = thumbnailTarget(dir, key, height, t);
      if (fs.existsSync(target) && fs.statSync(target).size > 0) return { seconds: t, path: target };
      return null;
    });
    if (guessTimes.length && cached.every(Boolean)) {
      return {
        ok: true,
        path: filePath,
        durationSeconds: requestedEnd,
        startSeconds: from,
        endSeconds: requestedEnd,
        step: guessStep,
        height,
        aspect: 16 / 9,
        thumbs: cached,
        cached: true,
      };
    }
  }

  const info = await probe(filePath, { skipDurationDecode: windowed });
  if (!info.ok) return { ok: false, error: info.error };
  if (!info.hasVideo) return { ok: false, error: 'No video stream to thumbnail.' };

  const duration = Number(info.durationSeconds) || 0;
  const to = Math.max(
    from,
    Math.min(duration || Infinity, windowed ? requestedEnd : duration),
  );
  const step =
    Number(forcedStep) > 0
      ? Number(forcedStep)
      : pickThumbnailStep(Math.max(0, to - from), budget);
  const timestamps = thumbnailTimestamps(from, to, duration, step, budget);

  const tileTimeout = Math.max(3000, Number(timeoutMs) || 120000);
  const tiles = timestamps.length;
  let done = 0;

  // A dense grid is one decode for the whole row (see extractThumbnailSpan).
  // Sparse ladders (2 s and up) stay per tile: there the seeks are the cheap part.
  if (step <= 1) {
    const slotOf = (t) => {
      const k = Math.round(t / step);
      const grid = k === 0 ? Math.min(step / 4, 0.5) : k * step;
      return Math.abs(grid - t) < 1e-6 ? k : null;
    };
    const slots = [];
    for (const t of timestamps) {
      const k = slotOf(t);
      if (k === null) continue;
      const target = thumbnailTarget(dir, key, height, t);
      if (!fs.existsSync(target) || fs.statSync(target).size === 0) slots.push(k);
    }
    if (slots.length >= SPAN_MIN_TILES) {
      await extractThumbnailSpan(bin, filePath, {
        dir, key, height, step, slots, timeoutMs: Math.max(10000, tileTimeout * 2),
      });
    }
  }

  const results = await mapLimit(timestamps, parallel, async (t) => {
    const target = thumbnailTarget(dir, key, height, t);
    if (!fs.existsSync(target) || fs.statSync(target).size === 0) {
      const res = await queueThumbnail(() => run(
        bin,
        [
          '-hide_banner', '-nostats', '-y',
          // Bound decoder, filter and encoder threads separately. Auto threading
          // multiplied each concurrent 4K thumbnail into several busy CPU cores.
          '-threads', '1', '-filter_threads', '1',
          '-ss', String(t),
          '-i', filePath,
          '-an',
          '-frames:v', '1',
          '-vf', `scale=-2:${height}:flags=fast_bilinear`,
          '-threads', '1',
          '-q:v', '5',
          target,
        ],
        { timeoutMs: tileTimeout, lowPriority: true },
      ), timestamps.length === 1);
      if (res.code !== 0 || !fs.existsSync(target)) return null;
    }
    done++;
    if (onProgress) onProgress(`Thumbnails ${done}/${tiles}...`);
    return { seconds: t, path: target };
  });

  const thumbs = results.filter(Boolean);
  if (!thumbs.length) return { ok: false, error: 'Could not extract any thumbnails.' };

  return {
    ok: true,
    path: filePath,
    durationSeconds: duration,
    startSeconds: from,
    endSeconds: to,
    step,
    height,
    aspect: info.width && info.height ? info.width / info.height : 16 / 9,
    thumbs,
  };
}

/** Peak buckets per second of audio. Fine enough to stay smooth when zoomed in. */
const WAVEFORM_BUCKETS_PER_SECOND = 40;
const WAVEFORM_SAMPLE_RATE = 8000;

/**
 * Per-bucket peak and RMS amplitude for the timeline waveform.
 *
 * Decodes to 8 kHz mono s16 - an amplitude envelope needs nothing better, and
 * downmixing in ffmpeg keeps the transfer to a few MB even for a long take.
 * The buckets are cached as JSON beside the frame cache, so a project with a
 * dozen voice tracks only pays this once.
 */
async function waveform(filePath, { baseDir, bucketsPerSecond, onProgress } = {}) {
  const bin = await ffmpegPath();
  if (!bin) return { ok: false, error: 'ffmpeg not found on PATH.' };
  if (!fs.existsSync(filePath)) return { ok: false, error: `File not found: ${filePath}` };

  const info = await probe(filePath);
  if (!info.ok) return { ok: false, error: info.error };
  if (!info.hasAudio) return { ok: false, error: 'No audio stream to draw.' };

  const duration = Number(info.durationSeconds) || 0;
  const perSecond = Math.max(1, Number(bucketsPerSecond) || WAVEFORM_BUCKETS_PER_SECOND);
  const buckets = Math.min(24000, Math.max(200, Math.round(duration * perSecond) || 200));

  const dir = path.join(cacheDir(baseDir), 'waveforms');
  fs.mkdirSync(dir, { recursive: true });
  const target = path.join(dir, `${cacheKey(filePath)}-${buckets}.json`);

  if (fs.existsSync(target)) {
    try {
      const cached = JSON.parse(fs.readFileSync(target, 'utf8'));
      if (cached?.ok && !cached.truncated && cached.durationSeconds > 0 && Array.isArray(cached.peaks) && cached.peaks.length) {
        return { ...cached, cached: true };
      }
    } catch {
      // A truncated cache file just means we recompute it.
    }
  }

  if (onProgress) onProgress('Reading audio levels...');
  const res = await runBinary(bin, [
    '-hide_banner', '-nostats', '-vn',
    '-i', filePath,
    '-ac', '1',
    '-ar', String(WAVEFORM_SAMPLE_RATE),
    '-f', 's16le',
    '-',
  ]);

  const pcm = res.stdout;
  const sampleCount = Math.floor(pcm.length / 2);
  if (!sampleCount || res.code !== 0 || res.truncated) {
    return { ok: false, error: (res.stderr || '').trim().slice(-300) || 'ffmpeg decoded no audio.' };
  }

  const peaks = new Array(buckets).fill(0);
  const rms = new Array(buckets).fill(0);
  const perBucket = sampleCount / buckets;

  for (let b = 0; b < buckets; b++) {
    const start = Math.floor(b * perBucket);
    const end = Math.min(sampleCount, Math.max(start + 1, Math.floor((b + 1) * perBucket)));
    let peak = 0;
    let sum = 0;
    for (let i = start; i < end; i++) {
      const v = pcm.readInt16LE(i * 2) / 32768;
      const a = v < 0 ? -v : v;
      if (a > peak) peak = a;
      sum += v * v;
    }
    peaks[b] = peak;
    rms[b] = Math.sqrt(sum / (end - start));
  }

  // Normalise so a quietly-recorded track still shows shape. The reference is
  // the 99th percentile rather than the outright maximum: one door slam or one
  // encoder overshoot at the top of the file would otherwise squash every
  // syllable after it into a flat line. The rare louder moments just clip.
  const sorted = peaks.slice().sort((a, b) => a - b);
  const reference = sorted[Math.floor(sorted.length * 0.99)] || sorted[sorted.length - 1] || 0;
  const gain = reference > 0.005 ? 1 / reference : 0;
  const round = (v) => Math.round(Math.min(1, v * gain) * 1000) / 1000;

  const result = {
    ok: true,
    path: filePath,
    durationSeconds: duration || sampleCount / WAVEFORM_SAMPLE_RATE,
    buckets,
    truncated: res.truncated || false,
    peaks: peaks.map(round),
    rms: rms.map(round),
  };

  try {
    fs.writeFileSync(target, JSON.stringify(result), 'utf8');
  } catch {
    // Failing to cache costs time on the next open, nothing more.
  }

  return result;
}

let cachedEncoder = null;

async function detectEncoder(bin) {
  if (cachedEncoder) return cachedEncoder;
  const res = await run(bin, ['-hide_banner', '-encoders'], { timeoutMs: 30000 });
  const out = `${res.stdout || ''}${res.stderr || ''}`;
  cachedEncoder = /h264_nvenc/.test(out)
    ? 'h264_nvenc'
    : /h264_qsv/.test(out)
      ? 'h264_qsv'
      : /h264_amf/.test(out)
        ? 'h264_amf'
        : 'libx264';
  return cachedEncoder;
}

/**
 * Build a small preview proxy.
 *
 * What makes a scrub feel laggy is not the picture size, it is the keyframe
 * spacing. Seeking a <video> to an arbitrary time means decoding forward from
 * the nearest keyframe, so a 2-second GOP at 60fps is up to 120 frames of work
 * per seek. Measured on a 1080p/60 OBS proxy that is ~62ms per seek when the
 * handle slides and ~77ms when it is thrown across the timeline - about 15
 * seeks a second, which is exactly the "it shows a frame from a moment ago"
 * complaint.
 *
 * Cutting the GOP to PROXY_GOP frames makes a seek decode at most that many
 * frames. Same media, same measurement rig: 3.5ms sliding, 5.4ms thrown -
 * roughly 200 seeks a second, so the picture can follow the pointer at display
 * rate. All-intra (GOP 1) measured the same speed but 4.5x the file size, so a
 * short GOP is the better trade.
 *
 * The original file is untouched and remains what analysis and the final render
 * read - this only backs the preview.
 */

/**
 * Frames between keyframes in a preview proxy.
 *
 * 8 is where the curve flattens: at 8 a seek is already as fast as all-intra,
 * and every step below it only costs bitrate. Written into the proxy filename
 * so a cache built by an older build is replaced rather than reused.
 */
const PROXY_GOP = 8;

/** Keyframe spacing a source must already beat for us to skip proxying it. */
const PROXY_GOP_ACCEPTABLE = 16;

/**
 * Longest run of frames without a keyframe near the start of a file.
 *
 * Only the first few seconds are inspected: encoders do not change keyframe
 * policy mid-file, and a full scan of an hour-long recording would cost more
 * than the proxy it is deciding about.
 */
async function keyframeGapFrames(filePath, fps) {
  const bin = await ffprobePath();
  if (!bin) return Infinity;
  const res = await run(
    bin,
    ['-v', 'error', '-select_streams', 'v:0', '-skip_frame', 'nokey',
     '-show_entries', 'frame=pts_time', '-read_intervals', '%+8',
     '-of', 'csv=p=0', filePath],
    { timeoutMs: 20000 },
  );
  if (res.code !== 0) return Infinity;
  const times = String(res.stdout || '')
    .split(/\r?\n/)
    .map((line) => Number(line.split(',')[0]))
    .filter((n) => Number.isFinite(n));
  if (times.length < 2) return Infinity;
  let widest = 0;
  for (let i = 1; i < times.length; i++) widest = Math.max(widest, times[i] - times[i - 1]);
  return widest * Math.max(1, fps || 30);
}

async function validPreviewProxy(bin, target, duration) {
  for (const fraction of [0, .5, .95]) {
    const decoded = await run(bin, ['-v', 'error', '-xerror', '-ss', String(Math.max(0, duration * fraction)), '-i', target, '-an', '-frames:v', '2', '-f', 'null', '-'], { timeoutMs: 10000 });
    if (decoded.code !== 0 || decoded.stderr.trim()) return false;
  }
  return true;
}

async function makeProxy(filePath, { baseDir, height = 1080, onProgress } = {}) {
  const bin = await ffmpegPath();
  if (!bin) return { ok: false, error: 'ffmpeg not found on PATH.' };

  const info = await probe(filePath, { skipDurationDecode: true });
  if (!info.ok) return { ok: false, error: info.error };
  if (!info.hasVideo) return { ok: false, error: 'No video track to proxy.' };
  if (!info.hasVideoFrames) {
    return { ok: false, error: 'This recording has no video frames (empty or interrupted capture).' };
  }

  // Small AND already dense with keyframes: seeking it is already cheap, so a
  // proxy would only cost disk. Size alone is not enough - a 1080p recording
  // with a 2-second GOP is the slowest thing to scrub in the whole app.
  if ((info.height || 0) <= height * 1.34) {
    const gap = await keyframeGapFrames(filePath, info.fps || 30);
    if (gap <= PROXY_GOP_ACCEPTABLE) {
      return { ok: true, proxyPath: filePath, skipped: true, reason: 'source is already small and seeks fast', info };
    }
  }

  const dir = cacheDir(baseDir);
  // `g{PROXY_GOP}` in the name is the cache key for the keyframe policy: a proxy
  // written by a build with a different policy simply does not match, so it is
  // rebuilt instead of being reused as if it were current.
  const target = path.join(dir, `${path.parse(filePath).name}-${cacheKey(filePath)}-p${height}g${PROXY_GOP}.mp4`);
  if (fs.existsSync(target) && fs.statSync(target).size > 0) {
    if (await validPreviewProxy(bin, target, info.durationSeconds || 0)) {
      cacheJanitor.touch(target);
      return { ok: true, proxyPath: target, cached: true, info };
    }
    // Leave playback on the original while an invalid cache is replaced.
    fs.renameSync(target, `${target}.invalid-${Date.now()}`);
  }

  const sharp = height >= 1080;
  // A short GOP spends more bits on keyframes, so the quality knob is opened a
  // step versus the old long-GOP proxy to keep the files a sane size.
  // `-bf 0` matters as much as the GOP: B-frames force the decoder to hold and
  // reorder pictures, which shows up as a seek that lands one frame late.
  // libx264's `fastdecode` tune drops CABAC and the deblocking filter - both
  // are decode-side costs we pay on every scrub tick and never see at 720p.
  const qualityFor = (enc) =>
    enc === 'libx264'
      ? ['-preset', 'veryfast', '-tune', 'fastdecode', '-crf', sharp ? '23' : '27']
      : enc === 'h264_nvenc'
        // Measured on a 1080p60 screen recording, which is about the worst case
        // for compression: cq 26 wrote 62 MB/min, cq 28 wrote 49 MB/min, and
        // cq 30 only reached 43 MB/min. 28 is where the curve bends, and at
        // preview scale the difference from 26 is not visible.
        ? ['-preset', 'p4', '-rc', 'vbr', '-cq', sharp ? '28' : '32']
        : ['-b:v', sharp ? '6M' : '3M'];

  const total = info.durationSeconds || 0;
  const partial = `${target}.part.mp4`;

  const encode = (enc) =>
    run(
      bin,
      [
        '-hide_banner', '-nostats', '-y',
        '-i', filePath,
        // bilinear, not lanczos: this runs over hour-long recordings and the
        // sharpening is invisible on a preview that is about to be downscaled
        // again into the monitor.
        '-vf', `scale=-2:${height}:flags=bilinear`,
        '-c:v', enc, ...qualityFor(enc),
        // The whole point of the proxy: a seek decodes at most PROXY_GOP frames.
        '-g', String(PROXY_GOP), '-bf', '0',
        '-c:a', 'aac', '-b:a', '128k',
        '-movflags', '+faststart',
        partial,
      ],
      {
        onLine: (line) => {
          const m = line.match(/time=(\d+):(\d+):(\d+\.\d+)/);
          if (m && onProgress && total) {
            const secs = +m[1] * 3600 + +m[2] * 60 + +m[3];
            onProgress(`Building preview proxy... ${Math.min(100, Math.round((secs / total) * 100))}%`);
          }
        },
      },
    );

  const wrote = () => fs.existsSync(partial) && fs.statSync(partial).size >= 64;
  const dropPartial = () => {
    try {
      if (fs.existsSync(partial)) fs.unlinkSync(partial);
    } catch {
      /* best effort */
    }
  };

  // Hardware encoders reject GOP/B-frame combinations that libx264 accepts, and
  // which combination they dislike varies by driver. A refused proxy would drop
  // the preview back onto the long-GOP original, so fall back to software
  // rather than give up - slower to build, identical to scrub.
  let encoder = await detectEncoder(bin);
  if (onProgress) onProgress(`Building preview proxy (${height}p, ${encoder})...`);
  let res = await encode(encoder);
  if ((res.code !== 0 || !wrote()) && encoder !== 'libx264') {
    dropPartial();
    encoder = 'libx264';
    if (onProgress) onProgress(`Building preview proxy (${height}p, ${encoder})...`);
    res = await encode(encoder);
  }

  if (res.code !== 0 || !wrote()) {
    dropPartial();
    const stderr = (res.stderr || '').trim();
    if (/received no packets|nothing was written into output file/i.test(stderr)) {
      return { ok: false, error: 'This recording has no video frames (empty or interrupted capture).' };
    }
    return { ok: false, error: 'Could not encode a preview proxy.' };
  }

  if (!(await validPreviewProxy(bin, partial, total))) {
    fs.unlinkSync(partial);
    return { ok: false, error: 'Encoded preview could not be decoded. Using the original recording.' };
  }
  // Rename only on success, so an interrupted encode never looks like a cache hit.
  fs.renameSync(partial, target);
  return { ok: true, proxyPath: target, encoder, gop: PROXY_GOP, info };
}

/**
 * Sample a fixed strip of the screen and report its brightness and saturation.
 *
 * Built for the case region activity cannot see: the layout is unchanged - the
 * app still on the left, a chat pane still on the right - but the pane is
 * showing a *different project*, or a browser has taken its place. The motion
 * signature is identical; the strip is not.
 *
 * Point `region` at whatever identifies the app: a window title bar, a tab
 * strip, a document header. On a Claude Code pane that strip is near-white and
 * achromatic (brightness ~230, saturation ~3); browser toolbars are darker or
 * coloured, which separates the two cleanly.
 *
 * Returns per-sample arrays - deciding what counts as "wrong app ?? is the
 * caller's job, since thresholds depend on which strip was chosen.
 */
async function analyzeTitleBar(
  filePath,
  { region, sampleFps = 1, onProgress } = {},
) {
  const bin = await ffmpegPath();
  if (!bin) return { ok: false, error: 'ffmpeg not found on PATH.' };

  const info = await probe(filePath);
  if (!info.ok) return { ok: false, error: info.error };
  if (!info.hasVideo) return { ok: false, error: 'This file has no video track.' };

  const srcW = info.width || 1920;
  const srcH = info.height || 1080;
  // Default: the header band of the right-hand pane, where an app that owns
  // that half of the screen puts its title.
  const r = {
    x: Math.round(region?.x ?? srcW * 0.62),
    y: Math.round(region?.y ?? 0),
    w: Math.round(region?.w ?? srcW * 0.18),
    h: Math.round(region?.h ?? Math.max(8, srcH * 0.02)),
  };
  r.x = Math.max(0, Math.min(srcW - 2, r.x));
  r.y = Math.max(0, Math.min(srcH - 2, r.y));
  r.w = Math.max(2, Math.min(srcW - r.x, r.w));
  r.h = Math.max(2, Math.min(srcH - r.y, r.h));

  const W = 40, H = 8, frameBytes = W * H * 3;
  const duration = info.durationSeconds || 0;
  if (onProgress) onProgress('Checking which app is on screen...');

  return new Promise((resolve) => {
    const child = spawnTracked(
      bin,
      [
        '-hide_banner', '-nostats', '-i', filePath, '-an',
        '-vf', `fps=${sampleFps},crop=${r.w}:${r.h}:${r.x}:${r.y},scale=${W}:${H},format=rgb24`,
        '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1',
      ],
      { windowsHide: true },
    );
    const touchStall = armStallKill(child);

    const brightness = [];
    const saturation = [];
    let carry = Buffer.alloc(0);
    let stderr = '';

    const consume = (f) => {
      let sb = 0, ss = 0;
      for (let p = 0; p < W * H; p++) {
        const o = p * 3;
        const rr = f[o], gg = f[o + 1], bb = f[o + 2];
        const mx = Math.max(rr, gg, bb);
        const mn = Math.min(rr, gg, bb);
        sb += mx;
        ss += mx > 0 ? ((mx - mn) / mx) * 255 : 0;
      }
      brightness.push(Number((sb / (W * H)).toFixed(1)));
      saturation.push(Number((ss / (W * H)).toFixed(1)));
      if (onProgress && brightness.length % (sampleFps * 120) === 0 && duration) {
        const secs = brightness.length / sampleFps;
        onProgress(`Checking app... ${Math.min(100, Math.round((secs / duration) * 100))}%`);
      }
    };

    child.stdout.on('data', (chunk) => {
      touchStall();
      carry = carry.length ? Buffer.concat([carry, chunk]) : chunk;
      let off = 0;
      while (carry.length - off >= frameBytes) {
        consume(carry.subarray(off, off + frameBytes));
        off += frameBytes;
      }
      carry = off ? carry.subarray(off) : carry;
    });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('error', (err) => resolve({ ok: false, error: err.message }));
    child.on('close', () => {
      if (!brightness.length) {
        return resolve({ ok: false, error: stderr.trim().slice(-400) || 'No frames decoded.' });
      }
      resolve({
        ok: true,
        path: filePath,
        durationSeconds: duration,
        sampleFps,
        region: r,
        frameCount: brightness.length,
        brightness,
        saturation,
      });
    });
  });
}

let cachedWhisper = null;

async function whisperPath() {
  if (cachedWhisper) return cachedWhisper;
  // 'main' is whisper.cpp\'s legacy binary name and is generic enough to collide
  // with an unrelated executable, so it is only tried once the specific names miss.
  for (const name of ['whisper-cli', 'whisper', 'main']) {
    const p = await whichSync(name);
    if (p) {
      cachedWhisper = p;
      return p;
    }
  }
  return null;
}

/** Python warning boilerplate that openai-whisper writes to stderr, not real progress. */
function isWhisperWarningNoise(line) {
  const s = line.trim();
  if (!s) return true;
  if (/UserWarning|FutureWarning|DeprecationWarning|RuntimeWarning/.test(s)) return true;
  if (/^warnings\.warn\(/.test(s)) return true;
  return false;
}

let asrWorkerOverride;
/** Tests swap the worker (or pass null to force the CLI path). */
function setAsrWorkerForTest(worker) { asrWorkerOverride = worker; }
function asrWorkerForMedia() {
  if (asrWorkerOverride !== undefined) return asrWorkerOverride;
  if (process.env.CUETWIN_ASR_WORKER === '0') return null;
  try { return require('./asrWorker.cjs').sharedWorker(); } catch { return null; }
}

/**
 * Load the transcription model before there is anything to transcribe (the
 * chat mic opening), or with `processOnly` just start the worker. Never throws.
 */
async function warmTranscriber(options = {}) {
  const worker = asrWorkerForMedia();
  if (!worker?.warm) return { ok: false, unavailable: true };
  return worker.warm({
    purpose: options.purpose,
    processOnly: !!options.processOnly,
    model: options.model || process.env.CUETWIN_WHISPER_MODEL || undefined,
  }).catch((err) => ({ ok: false, error: err.message }));
}

/**
 * Transcribe a media file's speech entirely on-device - no audio ever leaves
 * the machine. First choice is the warm faster-whisper worker running in the
 * voice runtime's venv (asrWorker.cjs: GPU, model kept loaded). When that is
 * missing or fails, a Whisper CLI on PATH is used (whisper.cpp's
 * `whisper-cli`/`main`, or the openai-whisper Python CLI).
 *
 * `startSeconds`/`durationSeconds` bound the region of the file that is read,
 * so a trimmed clip is transcribed as what it actually plays instead of the
 * whole take it was cut from. As with analyzeLoudness, `-ss`/`-t` go before
 * `-i` so they bound the source read. Returned segment times are always in
 * SOURCE time (the window offset is added back), so callers that mix these
 * with their own source-relative timings do not have to shift them.
 */
async function transcribeMedia(filePath, options = {}, onProgress) {
  const ffmpeg = await ffmpegPath();
  if (!ffmpeg) return { ok: false, error: 'ffmpeg not found on PATH - needed to extract audio for transcription.' };

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cuetwin-whisper-'));
  const wavPath = path.join(tmpDir, 'audio.wav');

  const windowStart = Math.max(0, Number(options.startSeconds) || 0);
  const windowDuration = Number(options.durationSeconds) > 0 ? Number(options.durationSeconds) : 0;

  try {
    onProgress?.(windowStart > 0 || windowDuration > 0 ? 'Extracting this cut...' : 'Extracting audio...');
    const extractArgs = ['-y'];
    if (windowStart > 0) extractArgs.push('-ss', String(windowStart));
    if (windowDuration > 0) extractArgs.push('-t', String(windowDuration));
    extractArgs.push('-i', filePath, '-ac', '1', '-ar', '16000', wavPath);
    const extract = await run(ffmpeg, extractArgs);
    if (extract.code !== 0 || !fs.existsSync(wavPath)) {
      return { ok: false, error: 'Could not extract audio for transcription.' };
    }

    // Preferred: the warm faster-whisper worker in the voice runtime (GPU,
    // model stays loaded). The PATH CLI below is only the fallback - on the
    // owner's PC it is CPU-only openai-whisper, RTF ~1.8 under load.
    let workerError = null;
    const worker = asrWorkerForMedia();
    if (worker) {
      const res = await worker.transcribe(wavPath, {
        model: options.model || process.env.CUETWIN_WHISPER_MODEL || undefined,
        purpose: options.purpose,
        language: options.language,
        wordTimestamps: !!options.wordTimestamps,
        // Word timings feed the speech-aware trim; VAD can drop short tokens
        // at pauses there, so it only runs for plain transcripts.
        vad: !options.wordTimestamps,
      }, onProgress).catch((err) => ({ ok: false, error: err.message }));
      if (res.ok) {
        const shift = (t) => windowStart + (Number(t) || 0);
        const segments = (res.segments || []).map((s) => ({ start: shift(s.start), end: shift(s.end), text: String(s.text || '').trim() }));
        const out = { ok: true, text: res.text || segments.map((s) => s.text).join(' ').trim(), segments, engine: res.engine };
        if (Array.isArray(res.words)) out.words = res.words.map((w) => ({ start: shift(w.start), end: shift(w.end), text: w.text, probability: w.probability }));
        return out;
      }
      if (!res.unavailable) workerError = res.error || 'GPU transcription failed';
    }

    const whisper = await whisperPath();
    if (!whisper) {
      return {
        ok: false,
        error: workerError
          ? `Local transcription failed: ${workerError}`
          : 'Local transcription needs the CueTwin voice runtime (Voice Studio setup) or a Whisper install on PATH.',
      };
    }
    onProgress?.(workerError ? 'GPU transcription failed - falling back to the slower Whisper CLI...' : 'Transcribing locally with Whisper CLI (CPU, this can take a while)...');
    const outBase = path.join(tmpDir, 'out');
    const model = options.model || process.env.CUETWIN_WHISPER_MODEL || 'base.en';
    const isCpp = /whisper-cli|main(\.exe)...$/i.test(whisper);
    const args = isCpp
      ? ['-m', model, '-f', wavPath, '-oj', '-of', outBase, '-nt']
      : [wavPath, '--model', model, '--output_format', 'json', '--output_dir', tmpDir];

    const res = await run(whisper, args, {
      timeoutMs: 30 * 60 * 1000,
      // openai-whisper prints Python's UserWarning noise (e.g. "FP16 is not
      // supported on CPU; using FP32 instead") straight to stderr - harmless
      // and expected on every CPU run, but raw enough to look like an error
      // if it reaches the user. Whisper always falls back to FP32 on CPU on
      // its own; there is nothing here for the user to act on.
      onLine: (line) => {
        if (isWhisperWarningNoise(line)) return;
        onProgress?.(line);
      },
    });

    let json = null;
    for (const candidate of [`${outBase}.json`, path.join(tmpDir, `${path.parse(wavPath).name}.json`)]) {
      if (fs.existsSync(candidate)) {
        try {
          json = JSON.parse(fs.readFileSync(candidate, 'utf8'));
        } catch {
          // Malformed output file - fall back to raw stdout below.
        }
        break;
      }
    }

    if (!json) {
      const text = res.stdout.trim();
      if (!text) return { ok: false, error: res.stderr.trim().slice(-500) || 'Transcription produced no output.' };
      return { ok: true, text, segments: [] };
    }

    // Whisper times the window it was handed; shift back into source time.
    const segments = (json.transcription || json.segments || []).map((s) => ({
      start: windowStart + (s.offsets ? s.offsets.from / 1000 : (s.start ?? 0)),
      end: windowStart + (s.offsets ? s.offsets.to / 1000 : (s.end ?? 0)),
      text: (s.text || '').trim(),
    }));
    const text = segments.map((s) => s.text).join(' ').trim() || (json.text || '').trim();

    return { ok: true, text, segments };
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup - a leftover temp dir is not worth failing the call over.
    }
  }
}

module.exports = {
  probe, prepare, analyzeSilence, analyzeLoudness, analyzeMotion, analyzeActivity, analyzeTitleBar,
  makeProxy, PROXY_GOP, extractFrames, thumbnailStrip, waveform, thumbnailTimestamps, lastPictureTime,
  ffmpegPath, ffprobePath, whisperPath, transcribeMedia, warmTranscriber, setAsrWorkerForTest, ffmpegArgv,
  isWhisperWarningNoise, detectEncoder,
  levelAudio, transcodeWav,
  cacheDir, clearPreviewCache, retirePreviewCache, sweepPendingPreviewCacheDeletes,
};
