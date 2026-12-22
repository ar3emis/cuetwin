// One chord can never run two actions: assigning a chord takes it away from
// whichever action had it, including that action's built-in defaults.
const test = require('node:test');
const assert = require('node:assert/strict');
const { buildSync } = require('esbuild');
const vm = require('node:vm');
const path = require('node:path');

const code = buildSync({ entryPoints: [path.join(__dirname, '../src/ui/shortcuts.ts')], bundle: true, write: false, platform: 'node', format: 'cjs' }).outputFiles[0].text;

/** Fresh module instance over a shared fake localStorage (a "reload" keeps the storage). */
function load(storage = new Map()) {
  const localStorage = {
    getItem: (k) => (storage.has(k) ? storage.get(k) : null),
    setItem: (k, v) => storage.set(k, String(v)),
    removeItem: (k) => storage.delete(k),
  };
  const mod = { exports: {} };
  vm.runInNewContext(code, { module: mod, exports: mod.exports, require, localStorage });
  return { s: mod.exports, storage };
}
// Arrays come from another vm realm, so compare as chord strings.
const L = (s, id) => [...s.bindingsFor(id)].map(chord);
const chord = (c) => [c.ctrl ? 'C' : '', c.alt ? 'A' : '', c.shift ? 'S' : '', c.key.toLowerCase()].join('');
function owners(s) {
  const map = new Map();
  for (const a of s.SHORTCUT_ACTIONS) for (const c of s.bindingsFor(a.id)) {
    const k = chord(c);
    map.set(k, [...(map.get(k) || []), a.id]);
  }
  return map;
}
function assertNoClash(s, note = '') {
  for (const [k, ids] of owners(s)) assert.equal(ids.length, 1, `${k} bound to ${ids.join(' + ')} ${note}`);
}

test('built-in defaults never share a chord', () => {
  const { s } = load();
  assertNoClash(s);
});

test('giving split Ctrl+Z removes it from undo (a default binding) and survives a reload', () => {
  const { s, storage } = load();
  s.setShortcutBindings('split', [{ key: 'z', ctrl: true }]);
  assert.deepEqual(L(s, 'undo'), []);
  assert.equal(s.conflictFor({ key: 'z', ctrl: true }, 'split'), undefined);
  assertNoClash(s);
  const again = load(storage).s;
  assert.deepEqual(L(again, 'undo'), [], 'undo stays unbound after restart');
  assert.equal(again.bindingsFor('split').length, 1);
  assertNoClash(again, 'after reload');
});

test('taking one of several default chords keeps the rest', () => {
  const { s } = load();
  s.addShortcutBinding('zoom-to-fit', { key: 'y', ctrl: true });
  assert.deepEqual(L(s, 'redo'), ['CSz']);
  assertNoClash(s);
});

test('an explicitly cleared action stays unbound after reload', () => {
  const { s, storage } = load();
  s.setShortcutBindings('freeze', []);
  assert.deepEqual(L(load(storage).s, 'freeze'), []);
});

test('reset brings the defaults back and takes them from whoever borrowed them', () => {
  const { s } = load();
  s.setShortcutBindings('split', [{ key: 'z', ctrl: true }]);
  s.resetShortcut('undo');
  assert.deepEqual(L(s, 'undo'), ['Cz']);
  assert.deepEqual(L(s, 'split'), []);
  assertNoClash(s);
});

test('old (v1) saves: empty lists meant "defaults", shared chords go to the first action', () => {
  const storage = new Map([['cuetwin_shortcuts_v1', JSON.stringify({ version: 1, bindings: {
    freeze: [], split: [{ key: 'q' }], magnet: [{ key: 'q' }], ghost: [{ key: 'w' }] } })]]);
  const { s } = load(storage);
  assert.deepEqual(L(s, 'freeze'), ['Af']);
  assert.deepEqual(L(s, 'split'), ['q']);
  assert.deepEqual(L(s, 'magnet'), ['CSm'], 'its only chord was a duplicate, so it falls back to its defaults');
  assertNoClash(s);
});

test('random edits never leave a chord on two actions', () => {
  let seed = 7;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  const pool = [];
  const { s: probe } = load();
  for (const a of probe.SHORTCUT_ACTIONS) for (const c of a.defaults) pool.push(c);
  for (const key of ['q', 'w', 'k', 'z', 'b']) pool.push({ key }, { key, ctrl: true }, { key, alt: true, shift: true });
  let { s, storage } = load();
  for (let i = 0; i < 1500; i++) {
    const ids = s.SHORTCUT_ACTIONS.map((a) => a.id);
    const id = ids[Math.floor(rnd() * ids.length)];
    const c = pool[Math.floor(rnd() * pool.length)];
    const op = rnd();
    if (op < 0.35) s.addShortcutBinding(id, c);
    else if (op < 0.6) s.setShortcutBindings(id, [c, pool[Math.floor(rnd() * pool.length)]]);
    else if (op < 0.72) s.removeShortcutBinding(id, c);
    else if (op < 0.85) s.resetShortcut(id);
    else if (op < 0.9) s.setShortcutBindings(id, []);
    else ({ s } = load(storage));
    assertNoClash(s, `after step ${i}`);
    if (op < 0.6) assert.ok(s.bindingsFor(id).some((b) => chord(b) === chord(c)), 'the action that was just given a chord owns it');
  }
});
