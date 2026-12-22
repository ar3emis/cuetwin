const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const queuePath = path.join(process.env.APPDATA, 'CueTwin', 'export-jobs.json');
const jobId = process.argv[2];
if (!/^export-[a-z0-9-]+$/i.test(jobId || '')) throw new Error('Pass an export job ID.');
const port = 63924;
function handle(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (req.method !== 'GET') { res.writeHead(405); res.end(); return; }
  if (req.url === '/') { res.setHeader('Content-Type', 'text/html; charset=utf-8'); res.end(fs.readFileSync(path.join(__dirname, 'export-progress.html'))); return; }
  if (req.url !== '/status') { res.writeHead(404); res.end(); return; }
  res.setHeader('Content-Type', 'application/json');
  try {
    const queue = JSON.parse(fs.readFileSync(queuePath, 'utf8'));
    const job = queue.jobs.find(j => j.id === jobId);
    if (!job) throw new Error('Export job unavailable.');
    res.end(JSON.stringify({ fileName: job.fileName, status: job.status,
      progress: job.progress, message: job.message, error: job.error,
      startedAt: job.startedAt, finishedAt: job.finishedAt, checkedAt: Date.now() }));
  } catch (error) { res.writeHead(503); res.end(JSON.stringify({ error: error.message })); }
}
const hosts = ['127.0.0.1'];
try { hosts.push(execFileSync('tailscale', ['ip', '-4'], { encoding: 'utf8', windowsHide: true }).trim()); } catch {}
for (const host of new Set(hosts.filter(Boolean))) {
  const server = http.createServer(handle);
  server.on('error', error => console.error(host, error.message));
  server.listen(port, host, () => console.log(`Live export: http://${host}:${port}/`));
}
