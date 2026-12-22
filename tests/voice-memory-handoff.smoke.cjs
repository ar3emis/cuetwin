// Real isolated CPU allocation + the app's owned-worker handoff. Never uses 9882.
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');

async function main() {
  const runtime = process.argv[2];
  const output = path.resolve(process.argv[3]);
  fs.mkdirSync(path.dirname(output), { recursive: true });
  const port = await new Promise(resolve => {
    const socket = net.createServer();
    socket.listen(0, '127.0.0.1', () => { const selected = socket.address().port; socket.close(() => resolve(selected)); });
  });
  const log = fs.openSync(output + '.worker.log', 'w');
  const child = spawn(path.join(runtime, 'qwenvenv', 'Scripts', 'python.exe'), [
    '-u', 'tests/voice-memory.smoke.py', '--runtime', runtime, '--output', output + '.memory.json', '--worker', '--port', String(port),
  ], { windowsHide: true, stdio: ['ignore', log, log] });
  fs.closeSync(log);
  const endpoint = `http://127.0.0.1:${port}`;
  try {
    const deadline = Date.now() + 180000;
    let ready = false;
    while (Date.now() < deadline && child.exitCode === null) {
      try { if ((await fetch(endpoint + '/health', { signal: AbortSignal.timeout(1000) })).ok) { ready = true; break; } } catch {}
      await new Promise(resolve => setTimeout(resolve, 500));
    }
    assert.ok(ready, 'Owned CPU worker did not become ready; inspect its log');
    const measured = JSON.parse(fs.readFileSync(output + '.memory.json', 'utf8'));
    const source = fs.readFileSync(path.join(__dirname, '..', 'electron', 'voiceClone.cjs'), 'utf8');
    const context = {
      require: name => name === 'os' ? { freemem: () => 2 * 1024 ** 3 } : require(name),
      qwenProc: child, starting: null, QWEN_URL: endpoint, AbortSignal, fetch, process, spawn,
      setTimeout, clearTimeout, setState: () => {},
    };
    vm.createContext(context);
    vm.runInContext(source.slice(source.indexOf('let builtinHandoff ='), source.indexOf('async function stopOwnedVoiceProcesses(')), context);
    const started = Date.now();
    const result = await context.suspendIdleForBuiltin();
    assert.equal(result.unloaded, true);
    assert.notEqual(child.exitCode, null);
    let workerAlive = true;
    try { process.kill(measured.pid, 0); } catch (error) { if (error.code === 'ESRCH') workerAlive = false; else throw error; }
    assert.equal(workerAlive, false, 'The owned Python child must exit before chat can allocate its memory');
    const report = { ok: true, actual16GBMachine: false, simulatedFreeRamGiB: 2, endpoint,
      launcherPid: child.pid, workerPid: measured.pid, workerExited: true, handoffSeconds: (Date.now()-started)/1000,
      residentBytesBeforeExit: measured.afterUnloadBytes, modelOnlyReleaseBytes: measured.releasedBytes,
      busyGenerationPreserved: measured.busyGenerationPreserved };
    fs.writeFileSync(output, JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report));
  } finally {
    if (child.exitCode === null) await new Promise(resolve => {
      const stop = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      stop.once('exit', resolve); stop.once('error', resolve);
    });
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
