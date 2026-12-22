// Two short real CPU-only Polish requests. Owns/stops only its own server.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn, execFileSync } = require('node:child_process');
const { createBuiltinRuntime } = require('../electron/builtinRuntime.cjs');

async function main() {
  const catalog = require('../training/cuetwin-rewriter/tools.json');
  if (!catalog.scriptSystemPrompt) throw new Error('Run scripts/export-tool-catalog.cjs first.');
  const output = process.argv[2] || 'scratch/beta-ai-cpu.json';
  const started = performance.now();
  let pid;
  const engine = createBuiltinRuntime({
    app: { isPackaged: false, getPath: () => path.join(os.tmpdir(), 'cuetwin-cpu-smoke') },
    forceCpu: true,
    spawnImpl: (file, args, options) => {
      const child = spawn(file, args, options);
      pid = child.pid;
      try { os.setPriority(pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* optional */ }
      return child;
    },
  });
  const results = { cpu: os.cpus()[0]?.model, logicalCpus: os.cpus().length, systemRamGiB: os.totalmem() / 1024 ** 3, requests: [] };
  try {
    const endpoint = await engine.ensure();
    results.startupSeconds = (performance.now() - started) / 1000;
    results.backend = endpoint.backend;
    results.model = endpoint.baseModel;
    console.log(`${results.model} CPU ready in ${results.startupSeconds.toFixed(1)}s`);
    for (const phase of ['cold', 'warm']) {
      const requestStarted = performance.now();
      const response = await fetch(`${endpoint.baseUrl}/chat/completions`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${endpoint.apiKey}` },
        body: JSON.stringify({ model: endpoint.model, temperature: 0.1, max_tokens: 128,
          messages: [{ role: 'system', content: catalog.scriptSystemPrompt }, { role: 'user', content: "Current draft:\nSo here I'm gonna select the interview clip and bring the music down to 20 percent. Then I'll move the playhead to 12 seconds and preview the cut." }] }),
        signal: AbortSignal.timeout(180000),
      });
      if (!response.ok) throw new Error(`CPU inference returned HTTP ${response.status}`);
      const data = await response.json();
      const row = { phase, seconds: (performance.now() - requestStarted) / 1000, usage: data.usage, finishReason: data.choices?.[0]?.finish_reason, output: data.choices?.[0]?.message?.content };
      results.requests.push(row);
      console.log(`${phase}: ${row.seconds.toFixed(1)}s, ${row.usage?.completion_tokens} tokens; ${row.output}`);
    }
    results.coldEndToEndSeconds = results.startupSeconds + results.requests[0].seconds;
    if (process.platform === 'win32' && Number.isInteger(pid)) {
      const memory = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `Get-Process -Id ${pid} | Select-Object WorkingSet64,PeakWorkingSet64,PrivateMemorySize64 | ConvertTo-Json -Compress`], { windowsHide: true, encoding: 'utf8' });
      results.serverMemoryBytes = JSON.parse(memory);
    }
  } finally {
    engine.release();
    engine.stop();
  }
  fs.mkdirSync(path.dirname(output), { recursive: true });
  fs.writeFileSync(output, JSON.stringify(results, null, 2));
  console.log(`Saved ${output}`);
}
if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });
