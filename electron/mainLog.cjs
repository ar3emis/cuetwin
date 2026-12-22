'use strict';
/**
 * Rotating main-process log: <userData>/logs/main.log (+ .1 .. .N).
 *
 * Until now the main process only wrote to the console, so a hang or crash on
 * a user's PC left nothing to read. install() mirrors console.* into the file
 * (the console still works), records unhandled rejections, uncaught exceptions
 * (observed only - Electron's own handling is unchanged), child/renderer
 * process deaths and renderer console warnings/errors (rate-limited).
 * Writes are batched off the hot path; a crash flushes synchronously.
 * The bug reporter attaches a redacted tail (bugReport.cjs logFiles()).
 */
const fs = require('fs');
const path = require('path');
const util = require('util');

const DEFAULTS = { fileName: 'main.log', maxBytes: 2 * 1024 * 1024, keep: 3, flushMs: 500, maxLine: 4000 };
const LEVELS = ['log', 'info', 'warn', 'error', 'debug'];

function formatLine(level, args, now = new Date(), maxLine = DEFAULTS.maxLine) {
  let text;
  try {
    text = util.format(...args);
  } catch {
    text = args.map((a) => String(a)).join(' ');
  }
  text = text.replace(/\r?\n/g, '\n    ');
  if (text.length > maxLine) text = `${text.slice(0, maxLine)} ...[+${text.length - maxLine} chars]`;
  return `${now.toISOString()} ${level.toUpperCase().padEnd(5)} ${text}\n`;
}

/** main.log -> main.log.1 -> ... -> main.log.<keep>; the oldest is dropped. */
function rotate(file, keep) {
  try { fs.rmSync(`${file}.${keep}`, { force: true }); } catch { /* locked */ }
  for (let i = keep - 1; i >= 1; i--) {
    try { if (fs.existsSync(`${file}.${i}`)) fs.renameSync(`${file}.${i}`, `${file}.${i + 1}`); } catch { /* locked */ }
  }
  try { if (fs.existsSync(file)) fs.renameSync(file, `${file}.1`); } catch { /* locked: keep appending */ }
}

function createMainLog(options = {}) {
  const opts = { ...DEFAULTS, ...options };
  if (!opts.dir) throw new Error('mainLog needs a directory');
  const file = path.join(opts.dir, opts.fileName);
  let queue = [];
  let size = 0;
  let timer = null;
  let writing = false;
  try {
    fs.mkdirSync(opts.dir, { recursive: true });
    size = fs.existsSync(file) ? fs.statSync(file).size : 0;
  } catch { /* first write creates it */ }

  function maybeRotate(incoming) {
    if (size + incoming <= opts.maxBytes) return;
    rotate(file, opts.keep);
    size = 0;
  }

  function flushSync() {
    if (timer) { clearTimeout(timer); timer = null; }
    if (!queue.length) return;
    const chunk = queue.join('');
    queue = [];
    try {
      maybeRotate(Buffer.byteLength(chunk));
      fs.appendFileSync(file, chunk);
      size += Buffer.byteLength(chunk);
    } catch { /* disk full / locked: logging must never throw */ }
  }

  function flush() {
    timer = null;
    if (writing || !queue.length) return;
    const chunk = queue.join('');
    queue = [];
    const bytes = Buffer.byteLength(chunk);
    maybeRotate(bytes);
    writing = true;
    fs.appendFile(file, chunk, () => {
      writing = false;
      size += bytes;
      if (queue.length && !timer) timer = setTimeout(flush, opts.flushMs);
    });
  }

  function write(level, args) {
    queue.push(formatLine(level, args, new Date(), opts.maxLine));
    if (queue.length > 5000) queue.splice(0, queue.length - 5000); // runaway logger guard
    if (!timer) {
      timer = setTimeout(flush, opts.flushMs);
      if (timer.unref) timer.unref();
    }
  }

  return { file, write, flush, flushSync, level: (lvl, ...args) => write(lvl, args) };
}

let installed = null;

/**
 * Mirror console.* into the rotating file and hook process/app diagnostics.
 * Safe to call once; later calls return the same logger.
 */
function install({ dir, app, console: target = console, proc = process, ...rest } = {}) {
  if (installed) return installed;
  const log = createMainLog({ dir, ...rest });
  // A packaged app launched from a short-lived shell can inherit stdout/stderr
  // pipes that close later. Their EPIPE arrives as a stream error after the
  // console call returns, so a try/catch around console.* cannot catch it.
  const brokenStream = { stdout: false, stderr: false };
  for (const name of ['stdout', 'stderr']) {
    proc[name]?.on?.('error', (err) => {
      brokenStream[name] = true;
      log.write('warn', [`[console] ${name} closed`, err?.message || err]);
    });
  }
  for (const level of LEVELS) {
    const original = typeof target[level] === 'function' ? target[level].bind(target) : null;
    target[level] = (...args) => {
      log.write(level === 'log' ? 'info' : level, args);
      const stream = level === 'warn' || level === 'error' ? 'stderr' : 'stdout';
      if (original && !brokenStream[stream] && !proc[stream]?.destroyed) {
        try { original(...args); } catch { /* broken stdout (EPIPE) must not crash main */ }
      }
    };
  }
  proc.on('unhandledRejection', (reason) => {
    log.write('error', ['[unhandledRejection]', reason && reason.stack ? reason.stack : reason]);
  });
  // Monitor only: does not replace Electron's own uncaught-exception handling.
  proc.on('uncaughtExceptionMonitor', (err, origin) => {
    log.write('error', [`[uncaughtException:${origin}]`, err && err.stack ? err.stack : err]);
    log.flushSync();
  });
  proc.on('exit', () => log.flushSync());
  if (app && typeof app.on === 'function') {
    app.on('child-process-gone', (_e, d) => log.write('warn', ['[child-process-gone]', d && d.type, d && d.reason, d && d.exitCode, d && (d.name || d.serviceName || '')]));
    app.on('render-process-gone', (_e, _wc, d) => log.write('warn', ['[render-process-gone]', d && d.reason, d && d.exitCode]));
    app.on('before-quit', () => log.write('info', ['[app] before-quit']));
    app.on('will-quit', () => log.flushSync());
  }
  log.write('info', [`[app] main log started pid=${proc.pid} version=${app && app.getVersion ? app.getVersion() : '?'}`]);
  installed = log;
  return log;
}

/**
 * Forward a window's console warnings/errors into the main log.
 * Handles both the Electron 35+ event-object signature and the legacy one.
 * Rate-limited so a render loop spamming errors cannot fill the disk.
 */
function attachRendererConsole(webContents, label = 'renderer', { perMinute = 120 } = {}) {
  if (!installed || !webContents || typeof webContents.on !== 'function') return;
  let windowStart = Date.now();
  let count = 0;
  let dropped = 0;
  webContents.on('console-message', (event, legacyLevel, legacyMessage, legacyLine, legacySource) => {
    const level = event && typeof event.level !== 'undefined' ? event.level : legacyLevel;
    const message = event && typeof event.message === 'string' ? event.message : legacyMessage;
    const line = event && typeof event.lineNumber === 'number' ? event.lineNumber : legacyLine;
    const source = event && typeof event.sourceId === 'string' ? event.sourceId : legacySource;
    const severity = level === 'error' || level === 3 ? 'error' : level === 'warning' || level === 2 ? 'warn' : null;
    if (!severity) return;
    const now = Date.now();
    if (now - windowStart > 60000) {
      if (dropped) installed.write('warn', [`[${label}] ${dropped} console messages dropped (rate limit)`]);
      windowStart = now; count = 0; dropped = 0;
    }
    if (++count > perMinute) { dropped++; return; }
    const where = source ? ` (${String(source).split(/[\\/]/).pop()}:${line || 0})` : '';
    installed.write(severity, [`[${label}] ${String(message).slice(0, 2000)}${where}`]);
  });
}

function _resetForTests() { installed = null; }

module.exports = { createMainLog, install, attachRendererConsole, formatLine, rotate, _resetForTests };
