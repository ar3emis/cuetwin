// Real process lifecycle check; never stops another application's engine.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createBuiltinRuntime } = require('../electron/builtinRuntime.cjs');

async function main() {
  const children = [];
  const runtime = createBuiltinRuntime({
    app: { isPackaged: false, getPath: () => path.join(os.tmpdir(), 'cuetwin-cpu-smoke') }, forceCpu: true,
    spawnImpl: (...args) => {
      const child = spawn(...args); children.push(child);
      try { os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch {}
      return child;
    },
  });
  const evidence = { cpu: os.cpus()[0]?.model, systemRamGiB: os.totalmem() / 1024 ** 3 };
  try {
    let begin = performance.now();
    const first = await runtime.ensure();
    evidence.firstStartupSeconds = (performance.now() - begin) / 1000;
    console.log(`Owned PID ${children[0].pid} ready in ${evidence.firstStartupSeconds.toFixed(1)}s.`);
    assert.equal((await runtime.suspendIdle()).busy, true);
    assert.equal(children[0].exitCode, null);
    runtime.release();
    begin = performance.now();
    assert.equal((await runtime.suspendIdle()).unloaded, true);
    evidence.unloadSeconds = (performance.now() - begin) / 1000;
    evidence.oldPid = children[0].pid;
    evidence.oldExitCode = children[0].exitCode;
    evidence.oldSignal = children[0].signalCode;
    assert.ok(children[0].exitCode !== null || children[0].signalCode !== null);
    console.log(`Owned PID ${evidence.oldPid} exited; reloading for one short request.`);
    begin = performance.now();
    const second = await runtime.ensure();
    evidence.secondStartupSeconds = (performance.now() - begin) / 1000;
    evidence.newPid = children[1].pid;
    evidence.endpointChanged = first.baseUrl !== second.baseUrl;
    assert.notEqual(evidence.oldPid, evidence.newPid);
    begin = performance.now();
    const response = await fetch(`${second.baseUrl}/chat/completions`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${second.apiKey}` },
      body: JSON.stringify({ model: second.model, max_tokens: 64, temperature: 0.1,
        messages: [{ role: 'system', content: 'Answer video editing questions in one concise sentence.' }, { role: 'user', content: 'What is a jump cut?' }] }),
      signal: AbortSignal.timeout(180000),
    });
    assert.equal(response.ok, true);
    const result = await response.json();
    evidence.inferenceSeconds = (performance.now() - begin) / 1000;
    evidence.output = result.choices?.[0]?.message?.content;
    evidence.usage = result.usage;
    assert.ok(evidence.output);
    console.log(evidence.output);
  } finally { runtime.release(); await runtime.suspendIdle(); runtime.stop(); }
  const output = process.argv[2] || 'training/cuetwin-rewriter/eval/beta-cpu-handoff-20260922.json';
  fs.mkdirSync(path.dirname(output), { recursive: true });
  fs.writeFileSync(output, JSON.stringify(evidence, null, 2));
  console.log(`Verified ownership, exit, restart and inference; saved ${output}`);
}
main().catch(error => { console.error(error); process.exitCode = 1; });
