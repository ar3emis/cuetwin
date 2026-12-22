'use strict';
/**
 * Cursor track for screen recordings (used by Auto zoom from cursor).
 *
 * While a whole-monitor take records, main samples the global cursor position
 * ~30x a second, normalised to that monitor (0..1), on the footage clock
 * (pauses excluded), and writes it beside the finished file as
 * `<recording>.cursor.json`. Window captures get no track: their on-screen
 * rectangle moves and is not known to us. Nothing here touches the video.
 */
const fs = require('fs');

const SIDE_SUFFIX = '.cursor.json';
const MAX_SIDE_BYTES = 32 * 1024 * 1024;

function sidecarPath(mediaPath) {
  return `${String(mediaPath || '')}${SIDE_SUFFIX}`;
}

/**
 * getPoint(): {x, y} in the same (DIP) space as `bounds` {x, y, width, height}.
 * Samples are [footageSeconds, x, y]; only stored when the cursor moved or
 * every `keepaliveMs`, so a still cursor costs almost nothing.
 */
function createCursorSampler({ getPoint, bounds, hz = 30, now = () => Date.now(), keepaliveMs = 500, maxSamples = 500000, setIntervalFn = setInterval, clearIntervalFn = clearInterval }) {
  if (!bounds || !(bounds.width > 0) || !(bounds.height > 0)) return null;
  const samples = [];
  const startedAt = now();
  let pausedTotal = 0;
  let pausedSince = null;
  let lastAt = -Infinity;
  let lastX = NaN;
  let lastY = NaN;
  const footage = () => (now() - startedAt - pausedTotal - (pausedSince !== null ? now() - pausedSince : 0)) / 1000;
  function tick() {
    if (pausedSince !== null || samples.length >= maxSamples) return;
    let p;
    try { p = getPoint(); } catch { return; }
    if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y)) return;
    const x = Math.round(((p.x - bounds.x) / bounds.width) * 10000) / 10000;
    const y = Math.round(((p.y - bounds.y) / bounds.height) * 10000) / 10000;
    const t = Math.round(footage() * 1000) / 1000;
    const moved = Math.abs(x - lastX) > 0.0004 || Math.abs(y - lastY) > 0.0004;
    if (!moved && (t - lastAt) * 1000 < keepaliveMs) return;
    samples.push([t, x, y]);
    lastAt = t; lastX = x; lastY = y;
  }
  tick();
  const timer = setIntervalFn(tick, Math.max(10, Math.round(1000 / hz)));
  if (timer && typeof timer.unref === 'function') timer.unref();
  return {
    tick,
    setPaused(paused) {
      if (paused && pausedSince === null) pausedSince = now();
      else if (!paused && pausedSince !== null) { pausedTotal += now() - pausedSince; pausedSince = null; }
    },
    stop() {
      clearIntervalFn(timer);
      return { version: 1, width: bounds.width, height: bounds.height, hz, samples };
    },
  };
}

function writeTrack(mediaPath, track) {
  if (!track || !Array.isArray(track.samples) || track.samples.length < 2) return false;
  try {
    fs.writeFileSync(sidecarPath(mediaPath), JSON.stringify(track));
    return true;
  } catch {
    return false;
  }
}

async function readTrack(mediaPath) {
  const file = sidecarPath(mediaPath);
  let st;
  try { st = await fs.promises.stat(file); } catch { return { ok: true, track: null }; }
  if (!st.isFile() || st.size > MAX_SIDE_BYTES) return { ok: false, error: 'Cursor track is missing or too large.' };
  try {
    const raw = JSON.parse(await fs.promises.readFile(file, 'utf8'));
    const samples = (Array.isArray(raw.samples) ? raw.samples : [])
      .filter((s) => Array.isArray(s) && s.length >= 3 && s.slice(0, 3).every((v) => typeof v === 'number' && Number.isFinite(v)))
      .map((s) => [s[0], s[1], s[2]]);
    return { ok: true, track: { version: Number(raw.version) || 1, width: raw.width, height: raw.height, samples } };
  } catch (err) {
    return { ok: false, error: `Could not read the cursor track: ${err.message}` };
  }
}

/** Monitor bounds for a desktopCapturer screen source id. */
function boundsForSource(sourceId, knownDisplayIds, displays, primary) {
  if (!/^screen:/.test(String(sourceId || ''))) return null;
  const displayId = knownDisplayIds && knownDisplayIds.get(sourceId);
  const list = Array.isArray(displays) ? displays : [];
  const hit = displayId != null ? list.find((d) => String(d.id) === String(displayId)) : null;
  if (hit) return hit.bounds;
  if (list.length === 1) return list[0].bounds;
  return displayId == null && primary ? primary.bounds : null;
}

module.exports = { SIDE_SUFFIX, sidecarPath, createCursorSampler, writeTrack, readTrack, boundsForSource };
