/**
 * In-app bug reporter (main process).
 *
 * Reports become PUBLIC GitHub issues (ar3emis/cuetwin) through the CueTwin
 * site's relay, so everything is redacted here, before the user sees the
 * preview, and the exact previewed payload is what gets sent. The relay
 * scrubs again; this side must not rely on it. Contract:
 * D:\MyWebsite\cuetwin-site\docs\bug-report-relay.md
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { randomUUID } = require('crypto');

const DEFAULT_BASE_URL = 'https://cuetwin.netlify.app';
const LOG_TAIL_BYTES = 64 * 1024;
const SCREENSHOT_MAX_BYTES = 3 * 1024 * 1024;
const LIMITS = { title: 200, description: 20000, steps: 10000, expected: 10000 };

// ---------------------------------------------------------------- redaction

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function shannonBits(text) {
  const counts = new Map();
  for (const ch of text) counts.set(ch, (counts.get(ch) || 0) + 1);
  let bits = 0;
  for (const n of counts.values()) { const p = n / text.length; bits -= p * Math.log2(p); }
  return bits;
}

/**
 * Remove what must never be published: profile names in paths, the account
 * and machine names, emails, and anything that looks like a credential.
 * `identity` = { username, hostname } of this machine (optional).
 */
function redact(input, identity = {}) {
  if (input == null) return input;
  let text = String(input);
  // PEM private keys first - they span lines.
  text = text.replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[redacted]');
  // Windows profile paths (C:\Users\name, C:/Users/name, C:\\Users\\name), mac and Linux homes.
  // Names may contain spaces, so a name runs to the next separator, quote or line end.
  text = text.replace(/\b([A-Za-z]:)(\\\\|\\|\/)(Users|Documents and Settings)(\\\\|\\|\/)([^\\/\r\n"'<>|:*?]+?)(?=\\|\/|["'<>|]|$)/gim,
    (_m, drive, s1, users, s2) => `${drive}${s1}${users}${s2}<user>`);
  text = text.replace(/(^|[\s"'=(])\/(home|Users)\/([^/\s"']+)/g, (_m, lead, dir) => `${lead}/${dir}/<user>`);
  // Credentials.
  const secret = '[redacted]';
  text = text
    .replace(/\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g, secret)
    .replace(/\bhf_[A-Za-z0-9]{20,}\b/g, secret)
    .replace(/\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,}/g, secret)
    .replace(/\bxox[abposr]-[A-Za-z0-9-]{10,}/g, secret)
    .replace(/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, secret)
    .replace(/\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}/g, secret)
    .replace(/(Authorization\s*:\s*Basic\s+)[A-Za-z0-9+/=]{6,}/gi, `$1${secret}`)
    .replace(/(\bBearer\s+)(?=[A-Za-z0-9._~+/=-]*\d|[A-Za-z0-9._~+/=-]{20,})[A-Za-z0-9._~+/=-]{8,}/gi, `$1${secret}`)
    .replace(/\b((?:api[_-]?key|apikey|secret|client[_-]?secret|password|passwd|pwd|access[_-]?token|refresh[_-]?token|auth[_-]?token|token|license[_ -]?key)["']?\s*[:=]\s*["']?)([^\s"',;&]{4,})/gi, `$1${secret}`)
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[email]');
  // Long random-looking tokens (mixed case + digits, high entropy). Hashes,
  // lowercase UUIDs and CamelCase identifiers do not qualify.
  text = text.replace(/[A-Za-z0-9_\-+/=]{32,}/g, (token) => {
    const digits = (token.match(/\d/g) || []).length;
    if (!/[A-Z]/.test(token) || !/[a-z]/.test(token) || digits < 3) return token;
    return shannonBits(token) >= 4 ? secret : token;
  });
  // The account and machine names anywhere else (window titles, log lines).
  const user = String(identity.username || '').trim();
  if (user.length >= 3 && !/^(user|admin|root)$/i.test(user)) {
    text = text.replace(new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(user)}(?![A-Za-z0-9])`, 'gi'), '<user>');
  }
  const host = String(identity.hostname || '').trim();
  if (host.length >= 4) text = text.replace(new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(host)}(?![A-Za-z0-9])`, 'gi'), '<host>');
  return text;
}

// ---------------------------------------------------------------- collection

function localIdentity() {
  let username = '';
  try { username = os.userInfo().username; } catch { username = process.env.USERNAME || process.env.USER || ''; }
  return { username, hostname: os.hostname() };
}

function osLabel() {
  if (process.platform === 'win32') {
    const build = Number(String(os.release()).split('.')[2]) || 0;
    let name = typeof os.version === 'function' ? os.version() : 'Windows';
    // Windows 11 still reports "Windows 10" in its product name.
    if (build >= 22000) name = name.replace(/Windows 10/, 'Windows 11');
    return `${name} (${os.release()}) ${process.arch}`;
  }
  return `${os.type()} ${os.release()} ${process.arch}`;
}

async function gpuLabel(app) {
  try {
    const info = await Promise.race([
      app.getGPUInfo('complete'),
      new Promise((resolve) => setTimeout(() => resolve(null), 3000)),
    ]);
    if (!info) return undefined;
    const renderer = String(info.auxAttributes?.glRenderer || '');
    // "ANGLE (NVIDIA, NVIDIA GeForce RTX 4080 (0x00002704) Direct3D11 vs_5_0 ps_5_0, D3D11)"
    const angle = /^ANGLE \(([^,]+),\s*(.+?)(?:\s*\(0x[0-9a-f]+\))?\s+Direct3D.*\)$/i.exec(renderer);
    const active = (info.gpuDevice || []).find((d) => d.active) || (info.gpuDevice || [])[0];
    const driver = active?.driverVersion ? ` (driver ${active.driverVersion})` : '';
    const name = angle ? angle[2] : renderer;
    return name ? `${name}${driver}`.slice(0, 200) : undefined;
  } catch {
    return undefined;
  }
}

function systemInfo() {
  const cpu = (os.cpus()[0]?.model || '').replace(/\s+/g, ' ').trim();
  return {
    os: osLabel().slice(0, 200),
    cpu: cpu ? cpu.slice(0, 200) : undefined,
    ramGb: Math.round((os.totalmem() / 1024 ** 3) * 10) / 10,
  };
}

/** Stable random id for this install (never derived from the machine). */
function installId(userData) {
  const file = path.join(userData, 'install-id.json');
  try {
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (/^[A-Za-z0-9_-]{8,128}$/.test(saved?.installId || '')) return saved.installId;
  } catch { /* first run */ }
  const id = randomUUID();
  try {
    fs.mkdirSync(userData, { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ installId: id, createdAt: new Date().toISOString() }, null, 2));
  } catch { /* still usable for this session */ }
  return id;
}

/** The app's own log files, newest first. Conversation logs are never included. */
function logFiles(userData, extraDirs = []) {
  const candidates = [
    path.join(userData, 'logs', 'main.log'),
    path.join(userData, 'logs', 'app-health.log'),
    path.join(userData, 'export-jobs.log'),
    path.join(userData, 'voice-jobs.log'),
    path.join(userData, 'smart-music-engine.log'),
    path.join(userData, 'logs', 'builtin-ai.log'),
    path.join(userData, 'pending-update', 'apply.log'),
    path.join(userData, 'model-downloads.log'),
  ];
  for (const dir of extraDirs) {
    try {
      for (const name of fs.readdirSync(dir)) if (/\.log$/i.test(name)) candidates.push(path.join(dir, name));
    } catch { /* missing */ }
  }
  return candidates
    .map((file) => { try { const st = fs.statSync(file); return st.isFile() && st.size > 0 ? { file, mtime: st.mtimeMs, size: st.size } : null; } catch { return null; } })
    .filter(Boolean)
    .sort((a, b) => b.mtime - a.mtime);
}

function readTail(file, bytes) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const start = Math.max(0, size - bytes);
    const buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    let text = buf.toString('utf8');
    if (start > 0) text = text.slice(text.indexOf('\n') + 1); // drop the partial first line
    return text;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Recent log lines, redacted, at most `limit` UTF-8 bytes in total. The most
 * recently written files get the room first; each section is labelled.
 */
function collectLogTail(files, identity, limit = LOG_TAIL_BYTES) {
  const sections = [];
  let used = 0;
  const perFile = Math.max(8 * 1024, Math.floor(limit / Math.max(1, Math.min(files.length, 4))));
  for (const { file } of files.slice(0, 6)) {
    const room = limit - used;
    if (room < 512) break;
    let body;
    try { body = redact(readTail(file, Math.min(perFile, room) * 2), identity); } catch { continue; }
    const header = `===== ${path.basename(file)} =====\n`;
    let chunk = header + body.trimEnd() + '\n';
    while (Buffer.byteLength(chunk, 'utf8') > Math.min(perFile, room) && chunk.includes('\n', header.length + 1)) {
      // Drop the oldest lines until it fits.
      const cut = chunk.indexOf('\n', header.length);
      chunk = header + chunk.slice(cut + 1);
    }
    if (Buffer.byteLength(chunk, 'utf8') > room) continue;
    sections.push(chunk);
    used += Buffer.byteLength(chunk, 'utf8');
  }
  return sections.join('\n').trim() || undefined;
}

/** PNG of the main window, downscaled until it is under the relay's 3 MB cap. */
async function captureWindowPng(win, maxBytes = SCREENSHOT_MAX_BYTES) {
  if (!win || win.isDestroyed()) return undefined;
  let image = await win.webContents.capturePage();
  if (image.isEmpty()) return undefined;
  let { width } = image.getSize();
  if (width > 1920) { image = image.resize({ width: 1920, quality: 'best' }); width = 1920; }
  let png = image.toPNG();
  while (png.length > maxBytes * 0.95 && width > 320) {
    width = Math.round(width * 0.75);
    png = image.resize({ width, quality: 'best' }).toPNG();
  }
  return png.length <= maxBytes ? png : undefined;
}

// ---------------------------------------------------------------- payload

const clean = (value, max) => {
  if (value == null) return undefined;
  // eslint-disable-next-line no-control-regex
  const text = String(value).replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, '').trim();
  return text ? text.slice(0, max) : undefined;
};

function validEmail(value) {
  const email = String(value || '').trim();
  return email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) ? email : undefined;
}

/**
 * The exact JSON the relay receives. Every public text field is redacted;
 * `contactEmail` is private (never published) and so is left as typed.
 */
function buildPayload(draft, context) {
  const identity = context.identity || {};
  const title = clean(redact(draft.title, identity), LIMITS.title)?.replace(/\s+/g, ' ');
  const description = clean(redact(draft.description, identity), LIMITS.description);
  if (!title) throw new Error('Add a short title.');
  if (!description) throw new Error('Describe what went wrong.');
  const payload = {
    title,
    description,
    steps: clean(redact(draft.steps, identity), LIMITS.steps),
    expected: clean(redact(draft.expected, identity), LIMITS.expected),
    appVersion: clean(context.appVersion, 64) || 'unknown',
    channel: 'beta',
    os: clean(redact(context.os, identity), 200) || 'unknown',
    cpu: clean(redact(context.cpu, identity), 200),
    gpu: clean(redact(context.gpu, identity), 200),
    ramGb: Number.isFinite(context.ramGb) ? Math.min(2048, Math.max(0, Math.round(context.ramGb * 10) / 10)) : undefined,
    installId: context.installId,
    logsTail: context.logsTail || undefined,
    screenshotPngBase64: context.screenshotPngBase64 || undefined,
    contactEmail: validEmail(draft.contactEmail),
  };
  for (const key of Object.keys(payload)) if (payload[key] === undefined) delete payload[key];
  return payload;
}

/** What the public issue will say - the same layout the relay produces. */
function publicPreview(payload) {
  const rows = [
    ['App version', payload.appVersion], ['Channel', payload.channel], ['OS', payload.os],
    ['CPU', payload.cpu], ['GPU', payload.gpu], ['RAM GB', payload.ramGb],
    ['Install ID', String(payload.installId || '').slice(0, 8)],
  ].filter(([, v]) => v !== undefined && v !== '');
  const parts = [payload.description];
  if (payload.steps) parts.push(`### Steps to reproduce\n${payload.steps}`);
  if (payload.expected) parts.push(`### Expected behaviour\n${payload.expected}`);
  parts.push(`### System info\n| | |\n|---|---|\n${rows.map(([k, v]) => `| ${k} | ${v} |`).join('\n')}`);
  if (payload.screenshotPngBase64) parts.push('### Screenshot\n(the attached screenshot, shown below, is published as an image link)');
  if (payload.logsTail) parts.push(`<details><summary>Logs (last ${Math.ceil(Buffer.byteLength(payload.logsTail, 'utf8') / 1024)} KB)</summary>\n\n${payload.logsTail}\n</details>`);
  parts.push('Filed from the CueTwin app');
  return { title: `[Beta] ${payload.title}`, body: parts.join('\n\n'), labels: ['bug', 'in-app', 'beta'] };
}

// ---------------------------------------------------------------- sending

/** Relay URL: CUETWIN_BUG_REPORT_URL (full URL, e.g. a local dry run) or the configured site. */
function endpointFor(config = {}, env = process.env) {
  const raw = String(env.CUETWIN_BUG_REPORT_URL || '').trim()
    || `${String(config.bugReportBaseUrl || config.websiteUrl || DEFAULT_BASE_URL).replace(/\/+$/, '')}/api/bug-report`;
  let url;
  try { url = new URL(raw); } catch { throw new Error('The bug report address is not a valid URL.'); }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) {
    throw new Error('Bug reports are only sent over HTTPS.');
  }
  return url.toString();
}

async function sendPayload(payload, { endpoint, fetchImpl = fetch, timeoutMs = 45000 }) {
  let response;
  try {
    response = await fetchImpl(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'error',
    });
  } catch (error) {
    return { ok: false, retryable: true, status: 0, error: 'Could not reach the CueTwin site. Check your internet connection, then retry.', detail: error?.message };
  }
  let body = {};
  try { body = await response.json(); } catch { body = {}; }
  if (response.ok && body && body.ok) {
    return { ok: true, status: response.status, issueNumber: body.issueNumber, issueUrl: body.issueUrl || null,
      dryRun: Boolean(body.dryRun), preview: body.preview, screenshotStored: body.screenshotStored };
  }
  const status = response.status;
  const retryAfter = Number(response.headers?.get?.('retry-after')) || undefined;
  let error = String(body?.error || `The CueTwin site answered ${status}.`);
  if (status === 429) error = `Too many reports from this computer right now. Try again in ${retryAfter ? Math.ceil(retryAfter / 60) + ' min' : 'a while'}.`;
  if (status === 503) error = 'Bug reporting is not switched on yet on the CueTwin site. Your report is saved - retry later.';
  // 4xx other than 429 means this exact report will be refused again.
  const retryable = status === 429 || status >= 500;
  return { ok: false, retryable, status, retryAfter, error };
}

// ---------------------------------------------------------------- queue

function queueDir(userData) { return path.join(userData, 'bug-reports', 'queue'); }
function queueSave(userData, entry) {
  const dir = queueDir(userData);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${entry.id}.json`), JSON.stringify(entry));
}
function queueList(userData) {
  try {
    return fs.readdirSync(queueDir(userData)).filter((n) => /\.json$/.test(n)).map((n) => {
      try { return JSON.parse(fs.readFileSync(path.join(queueDir(userData), n), 'utf8')); } catch { return null; }
    }).filter(Boolean).sort((a, b) => String(a.queuedAt).localeCompare(String(b.queuedAt)));
  } catch { return []; }
}
function queueRemove(userData, id) {
  if (!/^[A-Za-z0-9-]{8,64}$/.test(String(id))) return;
  fs.rmSync(path.join(queueDir(userData), `${id}.json`), { force: true });
}

// ---------------------------------------------------------------- IPC

function registerBugReport({ ipcMain, app, getWindow, config, shell }) {
  const prepared = new Map();
  const userData = () => app.getPath('userData');
  const voiceLogDir = () => {
    try { return path.join(require('./voiceRuntime.cjs').getVoiceRoot(), 'logs'); } catch { return null; }
  };

  ipcMain.handle('bugReport:prepare', async (_event, draft = {}, options = {}) => {
    try {
      const identity = localIdentity();
      const sys = systemInfo();
      const context = {
        identity,
        appVersion: app.getVersion(),
        ...sys,
        gpu: await gpuLabel(app),
        installId: installId(userData()),
      };
      if (options.includeLogs !== false) {
        context.logsTail = collectLogTail(logFiles(userData(), [voiceLogDir()].filter(Boolean)), identity);
      }
      if (options.includeScreenshot !== false) {
        const png = await captureWindowPng(getWindow());
        if (png) context.screenshotPngBase64 = png.toString('base64');
      }
      const payload = buildPayload(draft, context);
      const id = randomUUID();
      prepared.clear(); // only the report on screen can be sent
      prepared.set(id, payload);
      const { contactEmail, screenshotPngBase64, ...visible } = payload;
      return {
        ok: true, id, endpoint: endpointFor(config),
        payload: visible,
        screenshotDataUrl: screenshotPngBase64 ? `data:image/png;base64,${screenshotPngBase64}` : null,
        screenshotBytes: screenshotPngBase64 ? Buffer.from(screenshotPngBase64, 'base64').length : 0,
        contactEmail: contactEmail || null,
        preview: publicPreview(payload),
      };
    } catch (error) {
      return { ok: false, error: error?.message || String(error) };
    }
  });

  const deliver = async (id, payload) => {
    let endpoint;
    try { endpoint = endpointFor(config); } catch (error) { return { ok: false, retryable: false, error: error.message }; }
    const result = await sendPayload(payload, { endpoint });
    if (result.ok) queueRemove(userData(), id);
    else if (result.retryable) {
      try { queueSave(userData(), { id, queuedAt: new Date().toISOString(), title: payload.title, error: result.error, payload }); } catch { /* disk full */ }
      result.queued = true;
    }
    return { ...result, id };
  };

  ipcMain.handle('bugReport:send', async (_event, id) => {
    const payload = prepared.get(id);
    if (!payload) return { ok: false, retryable: false, error: 'This report preview expired. Review it again before sending.' };
    const result = await deliver(id, payload);
    if (result.ok) prepared.delete(id);
    return result;
  });
  ipcMain.handle('bugReport:queue', () => queueList(userData()).map(({ id, queuedAt, title, error }) => ({ id, queuedAt, title, error })));
  ipcMain.handle('bugReport:retry', async (_event, id) => {
    const entry = queueList(userData()).find((e) => e.id === id);
    if (!entry) return { ok: false, retryable: false, error: 'That report is no longer queued.' };
    return deliver(entry.id, entry.payload);
  });
  ipcMain.handle('bugReport:discard', (_event, id) => { queueRemove(userData(), id); return { ok: true }; });
  ipcMain.handle('bugReport:openIssue', (_event, url) => {
    const target = String(url || '');
    const issues = String(config.issuesUrl || 'https://github.com/ar3emis/cuetwin/issues').replace(/\/+$/, '');
    // Only the configured repo's issue pages, over https - never an arbitrary URL.
    if (!target.startsWith('https://') || !new RegExp(`^${issues.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(/\\d+)?$`).test(target)) return false;
    return shell.openExternal(target).then(() => true);
  });
}

module.exports = {
  redact, buildPayload, publicPreview, endpointFor, sendPayload, collectLogTail, logFiles, readTail,
  installId, systemInfo, osLabel, localIdentity, captureWindowPng, queueSave, queueList, queueRemove,
  registerBugReport, LOG_TAIL_BYTES, SCREENSHOT_MAX_BYTES, DEFAULT_BASE_URL,
};
