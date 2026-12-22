const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');
const { buildSync } = require('esbuild');

const bundled = buildSync({
  entryPoints: [path.join(__dirname, '../src/projectTabsOrder.ts')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  write: false,
});
const compiled = new Module(path.join(__dirname, 'project-tabs-order.cjs'), module);
compiled.filename = path.join(__dirname, 'project-tabs-order.cjs');
compiled._compile(bundled.outputFiles[0].text, compiled.filename);
const { reorderProjectTabs, insertSideFromClientX } = compiled.exports;

const tabs = (ids) => ids.map((id) => ({ id }));

test('drops a tab before another', () => {
  assert.deepEqual(
    reorderProjectTabs(tabs(['a', 'b', 'c']), 'c', 'a', 'before').map((t) => t.id),
    ['c', 'a', 'b'],
  );
});

test('drops a tab after another', () => {
  assert.deepEqual(
    reorderProjectTabs(tabs(['a', 'b', 'c']), 'a', 'b', 'after').map((t) => t.id),
    ['b', 'a', 'c'],
  );
});

test('no-op when the tab is already on that side', () => {
  const start = tabs(['a', 'b', 'c']);
  assert.equal(reorderProjectTabs(start, 'a', 'b', 'before'), start);
  assert.equal(reorderProjectTabs(start, 'c', 'c', 'after'), start);
});

test('insert side follows the pointer vs the tab midpoint', () => {
  assert.equal(insertSideFromClientX(10, { left: 0, width: 100 }), 'before');
  assert.equal(insertSideFromClientX(80, { left: 0, width: 100 }), 'after');
});
