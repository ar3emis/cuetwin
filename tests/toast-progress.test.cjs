const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { transformSync } = require('esbuild');

function load() {
  const timers = new Map(); let nextTimer = 1;
  const module = { exports: {} };
  const source = transformSync(fs.readFileSync(path.join(__dirname, '../src/ui/toast.ts'), 'utf8'), { loader: 'ts', format: 'cjs' }).code;
  vm.runInNewContext(source, { module, exports: module.exports, window: {
    setTimeout: callback => { const id = nextTimer++; timers.set(id, callback); return id; },
    clearTimeout: id => timers.delete(id),
  } });
  return { ...module.exports, timers };
}

test('progress updates preserve the notice ID and never emit an empty intermediate state', () => {
  const api = load(), changes = [];
  api.subscribeToasts(items => changes.push(items));
  const id = api.showNotice('Preparing', { key: 'project-pack', persist: true });
  for (let progress = 0; progress <= 100; progress++) {
    assert.equal(api.showNotice(`${progress}%`, { key: 'project-pack', persist: true }), id);
  }
  assert.equal(changes.length, 103);
  assert.ok(changes.slice(1).every(items => items.length === 1 && items[0].id === id));
  assert.equal(api.timers.size, 0);
});

test('updating a keyed notice replaces old actions and resets its expiry', () => {
  const api = load(), calls = [];
  const id = api.showNotice('Starting', { key: 'pack', actions: [{ id: 'cancel', label: 'Cancel', onClick: () => calls.push('old') }] });
  const oldTimer = [...api.timers.keys()][0];
  api.showNotice('Copying', { key: 'pack', persist: true, actions: [{ id: 'cancel', label: 'Cancel', onClick: () => calls.push('new') }] });
  assert.equal(api.timers.has(oldTimer), false);
  api.runToastAction(id, 'cancel');
  assert.deepEqual(calls, ['new']);
  api.showNotice('Done', { key: 'pack' });
  api.runToastAction(id, 'cancel');
  assert.deepEqual(calls, ['new']);
  assert.equal(api.timers.size, 1);
  const changes = []; api.subscribeToasts(items => changes.push(items));
  [...api.timers.values()][0]();
  assert.equal(changes.at(-1).length, 0);
});
