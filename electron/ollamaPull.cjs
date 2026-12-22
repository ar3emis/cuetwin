/**
 * Download an Ollama model with readable progress.
 *
 * Prefer the HTTP API so we get JSON status instead of a TTY progress bar.
 * Fall back to `ollama pull` when the daemon is not reachable yet - the CLI
 * often starts it. Both paths strip ANSI / block-drawing junk before it reaches
 * the UI.
 */
const http = require('http');

const ANSI_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[()]./g;
const CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;
const BAR_RE = /[\u2580-\u259F\u2500-\u257F\u2800-\u28FF]+/g;
const ORPHAN_CSI_RE = /\[(?:\?[0-9;]*|[0-9;]*)[A-Za-z]/g;

function stripAnsi(text) {
  return String(text || '')
    .replace(ANSI_RE, '')
    .replace(CONTROL_RE, '')
    .replace(BAR_RE, ' ')
    .replace(ORPHAN_CSI_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function formatBytes(n) {
  const value = Number(n);
  if (!Number.isFinite(value) || value < 0) return '';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let v = value;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  const digits = v >= 10 || i === 0 ? 0 : 1;
  return `${v.toFixed(digits)} ${units[i]}`;
}

/** `17 MB/6.6 GB` as `ollama pull` prints it - the unit letter is optional for plain bytes. */
const CLI_SIZE_RE = /([\d.]+)\s*([KMGT]?B)\s*\/\s*([\d.]+)\s*([KMGT]?B)/i;

function formatCliProgress(raw) {
  const clean = stripAnsi(raw);
  if (!clean) return '';
  const sizes = clean.match(CLI_SIZE_RE);
  const pctMatch = clean.match(/(\d+)\s*%/);
  if (sizes && pctMatch) {
    return `Downloading ${sizes[1]} ${sizes[2].toUpperCase()} / ${sizes[3]} ${sizes[4].toUpperCase()} (${pctMatch[1]}%)`;
  }
  if (sizes) {
    return `Downloading ${sizes[1]} ${sizes[2].toUpperCase()} / ${sizes[3]} ${sizes[4].toUpperCase()}`;
  }
  if (/pulling manifest/i.test(clean)) return 'Fetching model info…';
  if (/verif/i.test(clean)) return 'Verifying download…';
  if (/writing manifest/i.test(clean)) return 'Saving model…';
  if (/removing any unused/i.test(clean)) return 'Cleaning up…';
  if (/^success$/i.test(clean)) return 'Install complete';
  if (pctMatch && /pulling/i.test(clean)) return `Downloading… ${pctMatch[1]}%`;
  if (/^pulling\b/i.test(clean)) return 'Downloading…';
  if (clean.length > 72) return clean.slice(0, 72).trim();
  return clean;
}

function progressFromCliChunk(chunk) {
  const text = String(chunk || '');
  const parts = text.split(/\r|\n/).map((s) => stripAnsi(s)).filter(Boolean);
  const last = parts.pop() || '';
  return formatCliProgress(last);
}

function formatHttpEvent(msg) {
  if (!msg || typeof msg !== 'object') return { message: '', pct: null };
  if (msg.error) return { message: String(msg.error), pct: null, error: true };
  const status = String(msg.status || '');
  const total = Number(msg.total) || 0;
  const completed = Number(msg.completed) || 0;
  if (total > 0) {
    const pct = Math.min(100, Math.floor((completed / total) * 100));
    return {
      message: `Downloading ${formatBytes(completed)} / ${formatBytes(total)} (${pct}%)`,
      pct,
    };
  }
  if (/manifest/i.test(status)) return { message: 'Fetching model info…', pct: null };
  if (/verif/i.test(status)) return { message: 'Verifying download…', pct: null };
  if (/writing manifest/i.test(status)) return { message: 'Saving model…', pct: null };
  if (/removing/i.test(status)) return { message: 'Cleaning up…', pct: null };
  if (/success/i.test(status)) return { message: 'Install complete', pct: 100 };
  if (/^pulling\b/i.test(status)) return { message: 'Downloading…', pct: null };
  if (status) return { message: stripAnsi(status), pct: null };
  return { message: '', pct: null };
}

function pullViaHttp(name, onProgress) {
  return new Promise((resolve) => {
    const body = JSON.stringify({ model: name, name, stream: true });
    const req = http.request(
      {
        host: '127.0.0.1',
        port: 11434,
        path: '/api/pull',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
        },
      },
      (res) => {
        let buf = '';
        let lastMessage = '';
        let finished = false;
        const done = (result) => {
          if (finished) return;
          finished = true;
          resolve(result);
        };
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          buf += chunk;
          const lines = buf.split('\n');
          buf = lines.pop() || '';
          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed) continue;
            let msg;
            try {
              msg = JSON.parse(trimmed);
            } catch {
              const fallback = formatCliProgress(trimmed);
              if (fallback) {
                lastMessage = fallback;
                onProgress?.(fallback);
              }
              continue;
            }
            const formatted = formatHttpEvent(msg);
            if (formatted.error) {
              done({ ok: false, error: formatted.message || 'Ollama pull failed.' });
              try {
                req.destroy();
              } catch {
                /* ignore */
              }
              return;
            }
            if (formatted.message) {
              lastMessage = formatted.message;
              onProgress?.(formatted.message);
            }
          }
        });
        res.on('end', () => {
          if (res.statusCode && res.statusCode >= 400) {
            done({
              ok: false,
              error: lastMessage || `Ollama pull failed (HTTP ${res.statusCode}).`,
            });
            return;
          }
          done({ ok: true, model: name });
        });
      },
    );
    req.on('error', (err) => {
      const code = err && err.code;
      const unreachable =
        code === 'ECONNREFUSED' ||
        code === 'ECONNRESET' ||
        code === 'ETIMEDOUT' ||
        code === 'ENOTFOUND' ||
        code === 'EHOSTUNREACH';
      resolve({
        ok: false,
        unreachable,
        error: unreachable
          ? 'Ollama is not running.'
          : (err && err.message) || 'Ollama pull failed.',
      });
    });
    req.setTimeout(60 * 60 * 1000);
    req.write(body);
    req.end();
  });
}

module.exports = {
  CLI_SIZE_RE,
  stripAnsi,
  formatBytes,
  formatCliProgress,
  formatHttpEvent,
  progressFromCliChunk,
  pullViaHttp,
};
