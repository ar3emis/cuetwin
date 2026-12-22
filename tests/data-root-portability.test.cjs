const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

function load(env, saved) {
  const mod = { exports: {} };
  const written = [];
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../electron/dataRoot.cjs'), 'utf8'), {
    module: mod, exports: mod.exports, process: { env },
    require: id => id === 'path' ? path.win32 : id === 'os' ? { homedir: () => 'C:\\Users\\Tester' } : {
      existsSync: () => true,
      readFileSync: () => JSON.stringify(saved || {}),
      mkdirSync() {},
      writeFileSync: file => written.push(file),
    },
  });
  return { ...mod.exports, written };
}

test('first install does not select an arbitrary A drive', () => {
  const api = load({ APPDATA: 'C:\\Users\\Tester\\AppData\\Roaming' });
  assert.equal(api.getDataRoot(), 'C:\\Users\\Tester\\AppData\\Roaming\\CueTwin');
});
test('existing saved data folders and explicit overrides remain intact', () => {
  assert.equal(load({}, { root: 'A:\\CueTwin' }).getDataRoot(), 'A:\\CueTwin');
  assert.equal(load({ CUETWIN_DATA_ROOT: 'D:\\My Media' }, { root: 'A:\\CueTwin' }).getDataRoot(), 'D:\\My Media');
});
test('isolated profiles never write configuration to the real user profile', () => {
  const api = load({ APPDATA: 'C:\\RealProfile', CUETWIN_USER_DATA: 'D:\\QA\\profile' });
  assert.equal(api.ensureDataRoot(), 'D:\\QA\\profile');
  assert.deepEqual(api.written, ['D:\\QA\\profile\\data-root.json']);
});
