/**
 * Export progress helpers. Kept separate from render.cjs so tests do not
 * boot ffmpeg discovery just to parse a time stamp.
 */
function parseFfmpegTime(text) {
  if (!text) return null;
  const src = String(text);
  let lastUs = null;
  for (const m of src.matchAll(/out_time_us=(-?\d+)/g)) lastUs = Number(m[1]);
  if (lastUs != null) return lastUs >= 0 ? lastUs / 1e6 : null;
  let lastMs = null;
  for (const m of src.matchAll(/out_time_ms=(-?\d+)/g)) lastMs = Number(m[1]);
  if (lastMs != null) return lastMs >= 0 ? lastMs / 1e3 : null;
  let lastClock = null;
  for (const m of src.matchAll(/(?:out_time|time)=\s*(\d+):(\d+):(\d+(?:\.\d+)?)/g)) {
    lastClock = Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
  }
  return lastClock;
}

function formatExportClock(seconds) {
  const t = Math.max(0, Math.floor(Number(seconds) || 0));
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const s = t % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function roundPercent(value, lo, hi) {
  const n = Math.round(Number(value) * 10) / 10;
  return Math.max(lo, Math.min(hi, n));
}

/** Map in-clip ffmpeg time onto the 0-92% window used before concat. */
function clipExportPercent(doneWork, clipOutDur, totalWork, clipTimeSeconds) {
  const total = Math.max(0.01, totalWork);
  const start = (doneWork / total) * 92;
  const span = (Math.max(0.01, clipOutDur) / total) * 92;
  const frac = Math.min(1, Math.max(0, clipTimeSeconds / Math.max(0.01, clipOutDur)));
  return roundPercent(start + frac * span, 0.1, 92);
}

function normalizeExportFormat(value, outputPath) {
  const fromValue = String(value || '').replace(/^\./, '').toLowerCase();
  const fromPath = String(outputPath || '').split('.').pop()?.toLowerCase() || '';
  const key = fromValue || fromPath || 'mp4';
  if (key === 'webm' || key === 'mov' || key === 'mp4') return key;
  return 'mp4';
}

function withExportExtension(filePath, format) {
  const ext = `.${normalizeExportFormat(format, filePath)}`;
  const src = String(filePath || '');
  return src.replace(/\.[^./\\]+$/i, '') + ext;
}

function withNoStdin(args) {
  const list = Array.isArray(args) ? [...args] : [];
  if (list.includes('-nostdin')) return list;
  return ['-nostdin', ...list];
}

function withProgressPipe(args) {
  const list = withNoStdin(args);
  if (list.includes('-progress')) return list;
  const stats = list.includes('-stats_period') ? list : ['-stats_period', '0.1', ...list];
  return ['-progress', 'pipe:1', ...stats];
}

module.exports = {
  parseFfmpegTime,
  formatExportClock,
  clipExportPercent,
  normalizeExportFormat,
  withExportExtension,
  withNoStdin,
  withProgressPipe,
};
