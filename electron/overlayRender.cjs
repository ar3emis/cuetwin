/**
 * Titles and cards for the export.
 *
 * The ffmpeg renderer only cuts and concatenates media, so text clips used to
 * vanish from every export. This draws them the way the preview does: a
 * hidden, transparent Electron window loads the app bundle in overlay mode,
 * shows one frame at a time, and each frame is captured to a PNG with alpha.
 * ffmpeg then composites the PNG runs over the finished picture.
 *
 * The drawing happens in a child Electron process so it can force a device
 * scale factor of 1 (the editor window keeps the user's DPI) and so a renderer
 * crash cannot take the export process down.
 */
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const FRAME_PAD = 6;

// Exports run side by side, and two Electron processes must not share one
// Chromium profile. Each title render borrows a free one; they are kept so
// later exports start with a warm cache.
const profilesInUse = new Set();
function claimProfile(userData) {
  for (let slot = 1; ; slot++) {
    const dir = path.join(userData, slot === 1 ? 'overlay-render-profile' : `overlay-render-profile-${slot}`);
    if (!profilesInUse.has(dir)) {
      profilesInUse.add(dir);
      return dir;
    }
  }
}

/**
 * Contiguous runs of frames where at least one overlay is visible, clamped to
 * the timeline. Sorted, merged, end exclusive.
 */
/** Most overlay runs laid over the picture in one ffmpeg pass. */
const MAX_RANGES = 40;

function overlayRanges(clips, totalFrames, maxRanges = MAX_RANGES) {
  const spans = (clips || [])
    .map((c) => ({ start: Math.max(0, Math.round(c.startFrame || 0)), end: Math.round((c.startFrame || 0) + (c.durationFrames || 0)) }))
    .map((s) => ({ start: s.start, end: Number.isFinite(totalFrames) ? Math.min(s.end, totalFrames) : s.end }))
    .filter((s) => s.end > s.start)
    .sort((a, b) => a.start - b.start);
  const merged = [];
  for (const s of spans) {
    const last = merged[merged.length - 1];
    if (last && s.start <= last.end) last.end = Math.max(last.end, s.end);
    else merged.push({ ...s });
  }
  // Each run is one ffmpeg input when the titles are laid over the picture.
  // Captions make hundreds of short runs; past a few dozen the command line
  // and the decoder count get out of hand, so the closest runs are joined
  // (their gap frames draw as transparent).
  const limit = Math.max(1, Math.floor(maxRanges) || MAX_RANGES);
  while (merged.length > limit) {
    let best = 0;
    for (let i = 1; i < merged.length - 1; i++) {
      if (merged[i + 1].start - merged[i].end < merged[best + 1].start - merged[best].end) best = i;
    }
    merged[best].end = merged[best + 1].end;
    merged.splice(best + 1, 1);
  }
  return merged;
}

function framePattern(dir) {
  return path.join(dir, `ov-%0${FRAME_PAD}d.png`);
}

function frameFile(dir, frame) {
  return path.join(dir, `ov-${String(frame).padStart(FRAME_PAD, '0')}.png`);
}

/** A motionless text run needs one captured frame, held by ffmpeg for its duration. */
function staticOverlayRange(range, clips) {
  const visible = (clips || []).filter((c) => c.startFrame < range.end && c.startFrame + c.durationFrames > range.start);
  return visible.length > 0 && visible.every((c) => c.kind === 'text' && !c.preset
    && c.textMotion === 'none' && !c.keyframes?.length
    && c.startFrame <= range.start && c.startFrame + c.durationFrames >= range.end);
}

/** Reuse the motionless middle of an isolated animated title. */
function overlayCaptureRanges(clips, totalFrames) {
  const ranges = overlayRanges(clips, totalFrames);
  const planned = [];
  for (let i = 0; i < ranges.length; i++) {
    const range = ranges[i];
    if (staticOverlayRange(range, clips)) {
      planned.push({ ...range, static: true });
      continue;
    }
    const visible = (clips || []).filter((c) => c.startFrame < range.end && c.startFrame + c.durationFrames > range.start);
    const clip = visible.length === 1 ? visible[0] : null;
    if (!clip || clip.kind !== 'text' || clip.preset || clip.keyframes?.length || clip.textMotion === 'typewriter'
      || clip.startFrame !== range.start || clip.startFrame + clip.durationFrames !== range.end
      || planned.length + (ranges.length - i) + 2 > MAX_RANGES) {
      planned.push({ ...range, static: false });
      continue;
    }
    const animation = Math.max(1, Math.min(clip.animationFrames || 18, Math.floor(clip.durationFrames / 2)));
    const stillStart = range.start + Math.max(12, animation) + 2;
    const stillEnd = range.end - Math.max(8, animation) - 2;
    if (stillEnd - stillStart < 24) {
      planned.push({ ...range, static: false });
      continue;
    }
    planned.push({ start: range.start, end: stillStart, static: false });
    planned.push({ start: stillStart, end: stillEnd, static: true });
    planned.push({ start: stillEnd, end: range.end, static: false });
  }
  return planned;
}

/**
 * Capture moving frames and one frame per still span into `workDir/overlays`.
 * The caller composites the returned runs.
 */
function renderOverlayFrames({ overlays, width, height, fps, canvasWidth, totalFrames, workDir, onProgress, timeoutMs = 60 * 60 * 1000 }) {
  return new Promise((resolve, reject) => {
    const ranges = overlayCaptureRanges(overlays, totalFrames);
    if (!ranges.length) return resolve({ ranges: [], frames: 0 });
    const outDir = path.join(workDir, 'overlays');
    fs.mkdirSync(outDir, { recursive: true });
    const jobFile = path.join(outDir, 'overlay-job.json');
    const resultFile = path.join(outDir, 'overlay-result.json');
    fs.writeFileSync(jobFile, JSON.stringify({
      payload: { width, height, fps, canvasWidth: canvasWidth || width, clips: overlays },
      ranges,
      outDir,
      resultFile,
    }));
    const { app } = require('electron');
    const exe = process.execPath;
    const args = app.isPackaged ? ['--cuetwin-overlay-render', jobFile] : ['.', '--cuetwin-overlay-render', jobFile];
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    // Its own profile folder: two Electron processes must not share one Chromium profile.
    const profile = claimProfile(app.getPath('userData'));
    env.CUETWIN_USER_DATA = profile;
    let child;
    try {
      child = spawn(exe, args, {
        cwd: app.isPackaged ? path.dirname(exe) : path.join(__dirname, '..'),
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env,
      });
    } catch (err) {
      profilesInUse.delete(profile);
      return reject(err);
    }
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      profilesInUse.delete(profile);
    };
    let stderr = '';
    let buffer = '';
    const total = ranges.reduce((sum, r) => sum + (r.end - r.start), 0);
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* gone */ }
      reject(new Error('Title render timed out.'));
    }, timeoutMs);
    child.stdout.on('data', (d) => {
      buffer += d.toString();
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() || '';
      for (const line of lines) {
        const m = /^\[overlay\] frame (\d+)\/(\d+)/.exec(line);
        if (m && onProgress) onProgress(`Drawing titles ${m[1]} / ${m[2]}`, Number(m[1]) / Math.max(1, Number(m[2])));
      }
    });
    child.stderr.on('data', (d) => { stderr += d.toString(); if (stderr.length > 20000) stderr = stderr.slice(-10000); });
    child.on('error', (err) => { clearTimeout(timer); release(); reject(err); });
    child.on('close', (code) => {
      clearTimeout(timer);
      release();
      let result = null;
      try { result = JSON.parse(fs.readFileSync(resultFile, 'utf8')); } catch { /* missing */ }
      if (!result || !Array.isArray(result.ranges)) {
        return reject(new Error(`Title render failed (exit ${code}). ${stderr.trim().slice(-600)}`));
      }
      resolve({ ranges: result.ranges.map((r) => ({ ...r, pattern: framePattern(outDir), imagePath: r.static ? frameFile(outDir, r.start) : undefined })), frames: total });
    });
  });
}

/**
 * Child-process entry: draw the frames listed in the job file, then quit. The
 * caller has already forced device-scale-factor 1 before app ready.
 */
async function runOverlayChild(jobFile) {
  const { app, BrowserWindow, ipcMain } = require('electron');
  const job = JSON.parse(fs.readFileSync(jobFile, 'utf8'));
  const { payload, ranges, outDir, resultFile } = job;
  const width = Math.round(payload.width);
  const height = Math.round(payload.height);
  const log = (m) => { try { fs.writeSync(1, `${m}\n`); } catch { /* parent closed its pipe */ } };

  ipcMain.handle('overlay:payload', () => payload);
  const ready = new Promise((resolve) => ipcMain.once('overlay:ready', () => resolve()));

  const win = new BrowserWindow({
    show: false,
    width,
    height,
    useContentSize: true,
    transparent: true,
    frame: false,
    resizable: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      offscreen: true,
      backgroundThrottling: false,
      webSecurity: false,
      sandbox: false,
    },
  });
  win.setBackgroundColor('#00000000');
  // Windows clamps a new window to the screen; grow it back to the canvas.
  win.setContentSize(width, height);
  win.webContents.setFrameRate(60);
  win.webContents.on('render-process-gone', (_e, details) => {
    log(`[overlay] renderer gone: ${details.reason}`);
    app.exit(4);
  });

  const indexHtml = path.join(__dirname, '..', 'dist', 'index.html');
  const devUrl = process.env.CUETWIN_DEV_URL;
  if (devUrl) await win.loadURL(`${devUrl}#overlay-render`);
  else await win.loadFile(indexHtml, { hash: 'overlay-render' });

  await Promise.race([
    ready,
    new Promise((_, reject) => setTimeout(() => reject(new Error('overlay page did not become ready')), 120000)),
  ]);
  const size = win.getContentSize();
  log(`[overlay] view ${size[0]}x${size[1]} for ${width}x${height}`);

  const total = ranges.reduce((sum, r) => sum + (r.end - r.start), 0);
  let done = 0;
  const written = [];
  for (const r of ranges) {
    for (let f = r.start; f < (r.static ? r.start + 1 : r.end); f++) {
      await win.webContents.executeJavaScript(`window.__cuetwinOverlaySeek(${f})`, true);
      const image = await win.webContents.capturePage();
      const got = image.getSize();
      if (got.width !== width || got.height !== height) {
        throw new Error(`captured ${got.width}x${got.height}, expected ${width}x${height}`);
      }
      fs.writeFileSync(frameFile(outDir, f), image.toPNG());
      done += r.static ? r.end - r.start : 1;
      if (done % 10 === 0 || done === total) log(`[overlay] frame ${done}/${total}`);
    }
    written.push({ start: r.start, count: r.end - r.start, static: r.static });
  }
  fs.writeFileSync(resultFile, JSON.stringify({ ranges: written, width, height }));
  log('[overlay] done');
  win.destroy();
  app.exit(0);
}

module.exports = { overlayRanges, overlayCaptureRanges, staticOverlayRange, renderOverlayFrames, runOverlayChild, framePattern, frameFile };
