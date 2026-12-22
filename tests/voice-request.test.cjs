const test = require('node:test');
const assert = require('node:assert/strict');
const { voiceRequest } = require('../electron/voiceRequest.cjs');

test('cold generation starts the saved voice once and preserves its parameters', async () => {
  const calls = [];
  const runtime = { BACKEND_URL: 'http://127.0.0.1:7717', ensureBackend: async () => calls.push('backend'),
    ensureRunning: async voice => { calls.push(voice); return { ok: true }; } };
  const body = JSON.stringify({ voice: 'sameek', temperature: .42, speed: 1, seed: 923169 });
  const result = await voiceRequest({ route: '/generate', method: 'POST', body }, runtime, async (url, init) => {
    calls.push(url); assert.equal(init.body, body); return new Response('{"job":"take-1"}');
  });
  assert.equal(result.ok, true);
  assert.deepEqual(calls, ['backend', 'sameek', 'http://127.0.0.1:7717/generate']);
});

test('lost POST response never creates a second take', async () => {
  let requests = 0;
  const runtime = { BACKEND_URL: 'http://127.0.0.1:7717', ensureBackend: async () => {}, ensureRunning: async () => ({ ok: true }) };
  const result = await voiceRequest({ route: '/generate', method: 'POST', body: '{}' }, runtime, async () => {
    requests++; throw new TypeError('fetch failed');
  });
  assert.equal(requests, 1); assert.equal(result.ok, false); assert.match(result.error, /No duplicate request/);
});

test('speech releases idle chat memory after authorization and before loading the engine', async () => {
  const calls = [];
  const runtime = { BACKEND_URL: 'http://127.0.0.1:7717', ensureBackend: async () => calls.push('backend'), ensureRunning: async () => { calls.push('voice'); return { ok: true }; } };
  const result = await voiceRequest({ route: '/generate', method: 'POST', body: '{}' }, runtime,
    async () => { calls.push('request'); return new Response('{}'); },
    async () => { calls.push('authorize'); return {}; }, async () => calls.push('release'));
  assert.equal(result.ok, true);
  assert.deepEqual(calls, ['authorize', 'release', 'backend', 'voice', 'request']);
  const blocked = await voiceRequest({ route: '/generate', method: 'POST', body: '{}' }, runtime,
    async () => { throw Error('must not send'); }, undefined,
    async () => { throw Error('CueTwin AI is still answering another request'); });
  assert.equal(blocked.ok, false);
  assert.match(blocked.error, /still answering/);
  assert.equal(calls.length, 5, 'busy chat refusal must precede backend startup');
});

test('listing voices does not cold-start the clone engine', async () => {
  const calls = [];
  const runtime = {
    BACKEND_URL: 'http://127.0.0.1:7717',
    ensureBackend: async () => { calls.push('backend'); },
    ensureRunning: async () => { calls.push('running'); return { ok: true }; },
  };
  const result = await voiceRequest({ route: '/voices', method: 'GET' }, runtime, async (url) => {
    calls.push(url);
    return new Response(JSON.stringify({ voices: [], default: '' }));
  });
  assert.equal(result.ok, true);
  assert.deepEqual(calls, ['http://127.0.0.1:7717/voices']);
});

test('audio download survives binary transport and backend HTTP errors remain visible', async () => {
  const runtime = { BACKEND_URL: 'http://127.0.0.1:7717', ensureBackend: async () => {} };
  const bytes = Buffer.from([0, 255, 42, 128]);
  const audio = await voiceRequest({ route: '/audio/take.wav' }, runtime, async () => new Response(bytes));
  assert.deepEqual(Buffer.from(audio.bodyBase64, 'base64'), bytes);
  const error = await voiceRequest({ route: '/job/missing' }, runtime, async () => new Response('{"detail":"Take not found"}', { status: 404 }));
  assert.equal(error.status, 404);
  assert.match(Buffer.from(error.bodyBase64, 'base64').toString(), /Take not found/);
});

test('paid request refusal happens before engine startup or HTTP and preserves the reason', async () => {
  const calls = [];
  const runtime = { ensureBackend: async () => calls.push('backend') };
  const result = await voiceRequest({ route: '/train', method: 'POST', body: '{}' }, runtime,
    async () => { calls.push('network'); }, async () => { throw new Error('Creator license required'); });
  assert.equal(result.ok, false);
  assert.equal(result.error, 'Creator license required');
  assert.deepEqual(calls, []);
});

test('expanded studio routes keep instant cloning and cancellation usable', async () => {
  const calls = [];
  const runtime = { BACKEND_URL: 'http://127.0.0.1:7717', ensureBackend: async () => {} };
  for (const [route, method] of [['/clone', 'POST'], ['/design', 'POST'], ['/train/a/cancel', 'POST'], ['/voices/a/clone-saved', 'POST'], ['/voices/a', 'DELETE']]) {
    const result = await voiceRequest({ route, method, body: '{}' }, runtime, async (url, init) => {
      calls.push({ url, method: init.method }); return new Response('{}');
    }, async () => ({}));
    assert.equal(result.ok, true);
  }
  assert.equal(calls.length, 5);
});

test('method confusion and encoded traversal never reach the voice service', async () => {
  for (const [route, method] of [['/train', 'GET'], ['/voices', 'constructor'], ['/voices/../train', 'POST'], ['/voices/%2e%2e/clone-saved', 'POST'], ['/generate/', 'POST']]) {
    const result = await voiceRequest({ route, method }, {}, async () => { throw Error('must not call'); });
    assert.equal(result.ok, false);
    assert.match(result.error, /Invalid local voice request/);
  }
});

test('paid generation uses a freshly authorized capability and verifies service support', async () => {
  const calls = [];
  let authorizations = 0;
  const runtime = { BACKEND_URL: 'http://127.0.0.1:7717', ensureBackend: async () => {}, ensureRunning: async () => ({ ok: true }) };
  const result = await voiceRequest({ route: '/generate', method: 'POST', body: '{"voice":"pro"}' }, runtime, async (url, init) => {
    calls.push(url);
    if (url.endsWith('/health')) return new Response('{"cuetwin_authorization":1}');
    assert.equal(init.headers['X-CueTwin-Voice-Authorization'], 'signed-2');
    return new Response('{"job":"1"}');
  }, async () => ({ 'X-CueTwin-Voice-Authorization': `signed-${++authorizations}` }));
  assert.equal(result.ok, true);
  assert.equal(authorizations, 2);
  assert.deepEqual(calls, ['http://127.0.0.1:7717/health', 'http://127.0.0.1:7717/generate']);
});

test('old backend never receives a professional training POST', async () => {
  const calls = [];
  const runtime = { BACKEND_URL: 'http://127.0.0.1:7717', ensureBackend: async () => {} };
  const result = await voiceRequest({ route: '/train', method: 'POST', body: '{}' }, runtime, async url => {
    calls.push(url);
    return new Response('{"status":"ok"}');
  }, async () => ({ 'X-CueTwin-Voice-Authorization': 'authorized' }));
  assert.equal(result.ok, false);
  assert.match(result.error, /updated CueTwin runtime/);
  assert.deepEqual(calls, ['http://127.0.0.1:7717/health']);
});
