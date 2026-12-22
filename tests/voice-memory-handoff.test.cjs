const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const source = fs.readFileSync(require.resolve('../electron/voiceClone.cjs'), 'utf8');
const handoff = source.slice(source.indexOf('let builtinHandoff ='), source.indexOf('async function stopOwnedVoiceProcesses('));

function create({ owned = true, freeGiB = 2, starting = false, status = 200, fetcher, reserved = true } = {}) {
  const requests = [], kills = [];
  const child = new EventEmitter();
  Object.assign(child, { pid: 54321, exitCode: null });
  const context = {
    require: name => { assert.equal(name, 'os'); return { freemem: () => freeGiB * 1024 ** 3 }; },
    qwenProc: owned ? child : null, process: { platform: 'win32' }, setTimeout, clearTimeout,
    spawn: (command, args, options) => {
      kills.push({ command, args, options });
      const killer = new EventEmitter();
      setImmediate(() => { child.exitCode = 0; child.emit('exit', 0); killer.emit('exit', 0); });
      return killer;
    },
    starting, QWEN_URL: 'http://127.0.0.1:9882', AbortSignal, setState: () => {},
    fetch: async (...args) => { requests.push(args); return fetcher ? fetcher(...args) : { status, ok: status === 200, json: async () => ({ handoff: reserved }) }; },
  };
  vm.createContext(context);
  vm.runInContext(handoff, context);
  return { suspend: () => context.suspendIdleForBuiltin(), requests, kills };
}

test('low RAM releases the owned idle voice model before loading chat', async () => {
  const runtime = create();
  assert.equal((await runtime.suspend()).unloaded, true);
  assert.equal(runtime.requests[0][0], 'http://127.0.0.1:9882/unload?handoff=true');
  assert.equal(runtime.requests[0][1].method, 'POST');
  assert.equal(runtime.kills[0].command, 'taskkill');
  assert.equal(runtime.kills[0].args.join(' '), '/PID 54321 /T /F');
});

test('adopted workers and sufficient memory never receive unload requests', async () => {
  for (const options of [{ owned: false }, { freeGiB: 12 }]) {
    const runtime = create(options);
    assert.equal((await runtime.suspend()).unloaded, false);
    assert.equal(runtime.requests.length, 0);
    assert.equal(runtime.kills.length, 0);
  }
});

test('active startup or generation prevents chat from competing for its memory', async () => {
  const starting = create({ starting: true });
  assert.equal((await starting.suspend()).busy, true);
  assert.equal(starting.requests.length, 0);
  const generating = create({ status: 409 });
  assert.equal((await generating.suspend()).busy, true);
  assert.equal(generating.kills.length, 0);
});

test('concurrent chat turns share one unload and failures are not reported as success', async () => {
  let finish;
  const runtime = create({ fetcher: () => new Promise(resolve => { finish = resolve; }) });
  const first = runtime.suspend(), second = runtime.suspend();
  assert.equal(runtime.requests.length, 1);
  finish({ status: 200, ok: true, json: async () => ({ handoff: true }) });
  assert.equal((await first).unloaded, true);
  assert.equal((await second).unloaded, true);
  await assert.rejects(create({ status: 500 }).suspend(), /Could not pause/);
  const oldWorker = create({ reserved: false });
  await assert.rejects(oldWorker.suspend(), /Update the voice runtime/);
  assert.equal(oldWorker.kills.length, 0, 'An older worker cannot reserve generation, so must survive');
});
