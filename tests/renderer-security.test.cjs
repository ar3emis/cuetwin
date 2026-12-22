const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { canonicalDocument, externalHttpUrl, lockRendererNavigation } = require('../electron/rendererSecurity.cjs');

test('canonical renderer match permits hashes but not another file, query, or origin', () => {
  const entry = 'file:///D:/CueTwin/dist/index.html';
  assert.equal(canonicalDocument(`${entry}#audio`), entry);
  assert.notEqual(canonicalDocument('file:///D:/untrusted.html'), entry);
  assert.notEqual(canonicalDocument(`${entry}?remote=true`), entry);
  assert.notEqual(canonicalDocument('https://example.test/'), entry);
  assert.equal(canonicalDocument('not a url'), null);
});

test('external browser links accept only credential-free HTTP(S)', () => {
  assert.equal(externalHttpUrl('https://athiangames.com/cuetwin-ai'), 'https://athiangames.com/cuetwin-ai');
  assert.equal(externalHttpUrl('http://localhost:5273/help'), 'http://localhost:5273/help');
  for (const url of ['file:///C:/Windows/explorer.exe', 'javascript:alert(1)', 'data:text/html,test', 'mailto:test@example.test', 'https://name:secret@example.test/', 'bad']) {
    assert.equal(externalHttpUrl(url), null);
  }
});

test('remote navigation, redirects, webviews, and popup windows never inherit the preload', () => {
  const contents = new EventEmitter();
  contents.setWindowOpenHandler = fn => { contents.open = fn; };
  const opened = [];
  const { isTrusted } = lockRendererNavigation(contents, 'file:///D:/CueTwin/dist/index.html', url => opened.push(url));
  let prevented = 0;
  const event = { preventDefault: () => { prevented++; } };
  contents.emit('will-navigate', event, 'file:///D:/CueTwin/dist/index.html#home');
  assert.equal(prevented, 0);
  contents.emit('will-navigate', event, 'https://example.test/');
  contents.emit('will-navigate', event, 'file:///D:/evil.html');
  contents.emit('will-redirect', event, 'https://example.test/');
  contents.emit('will-attach-webview', event);
  contents.emit('will-frame-navigate', { ...event, isMainFrame: false, url: 'file:///D:/evil.html' });
  assert.equal(prevented, 5);
  assert.deepEqual(contents.open({ url: 'javascript:alert(1)' }), { action: 'deny' });
  assert.deepEqual(contents.open({ url: 'https://docs.example.test/' }), { action: 'deny' });
  assert.deepEqual(opened, ['https://example.test/', 'https://docs.example.test/']);
  assert.equal(isTrusted('file:///D:/evil.html'), false);
});
