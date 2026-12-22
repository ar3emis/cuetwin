const test = require('node:test');
const assert = require('node:assert/strict');
const { buildSync } = require('esbuild');
const vm = require('node:vm');
const path = require('node:path');

function load() {
  const bundled = buildSync({
    entryPoints: [path.join(__dirname, '../src/ui/shortcuts.ts')],
    bundle: true,
    write: false,
    platform: 'node',
    format: 'cjs',
  });
  const mod = { exports: {} };
  vm.runInNewContext(bundled.outputFiles[0].text, {
    module: mod,
    exports: mod.exports,
    require,
  });
  return mod.exports;
}

function eventOf(key, mods = {}) {
  return {
    key,
    code: key === ' ' ? 'Space' : `Key${String(key).toUpperCase()}`,
    ctrlKey: !!mods.ctrl,
    metaKey: !!mods.meta,
    altKey: !!mods.alt,
    shiftKey: !!mods.shift,
  };
}

test('default V and Alt+V both open the voiceover recorder', () => {
  const shortcuts = load();
  shortcuts.resetAllShortcuts();
  assert.equal(shortcuts.matchShortcut(eventOf('v')), 'record-voice');
  assert.equal(shortcuts.matchShortcut(eventOf('v', { alt: true })), 'record-voice');
  assert.equal(shortcuts.matchShortcut(eventOf('v', { ctrl: true })), 'paste');
});

test('Ctrl+B splits even when a custom chord is also stored', () => {
  const shortcuts = load();
  shortcuts.resetAllShortcuts();
  assert.equal(shortcuts.matchShortcut(eventOf('b', { ctrl: true })), 'split');
  shortcuts.addShortcutBinding('split', { key: 'k', ctrl: true, shift: true });
  assert.equal(shortcuts.matchShortcut(eventOf('k', { ctrl: true, shift: true })), 'split');
  assert.equal(shortcuts.matchShortcut(eventOf('b', { ctrl: true })), 'split');
});

test('assigning a chord steals it from the previous action', () => {
  const shortcuts = load();
  shortcuts.resetAllShortcuts();
  shortcuts.setShortcutBindings('play-pause', [{ key: 'p' }]);
  assert.equal(shortcuts.matchShortcut(eventOf('p')), 'play-pause');
  shortcuts.setShortcutBindings('record-voice', [{ key: 'p' }]);
  assert.equal(shortcuts.matchShortcut(eventOf('p')), 'record-voice');
  assert.ok(!shortcuts.bindingsFor('play-pause').some((combo) => combo.key === 'p' && !combo.ctrl && !combo.alt));
});

test('formatCombo prints held modifiers plus the key', () => {
  const shortcuts = load();
  assert.equal(shortcuts.formatCombo({ key: 'v', alt: true }), 'Alt+V');
  assert.equal(shortcuts.formatCombo({ key: ' ', ctrl: true }), 'Ctrl+Space');
});

test('Shift+Delete ripple deletes while Delete and Backspace keep ordinary deletion', () => {
  const shortcuts = load();
  assert.equal(shortcuts.matchShortcut(eventOf('Delete', { shift: true })), 'ripple-delete');
  assert.equal(shortcuts.matchShortcut(eventOf('Delete')), 'delete');
  assert.equal(shortcuts.matchShortcut(eventOf('Backspace')), 'delete');
});
