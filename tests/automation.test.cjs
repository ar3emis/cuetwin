const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createAutomationServer } = require('../electron/automation.cjs');
test('authenticated local jobs: replay, conflicts, cancellation, malformed input, discovery cleanup', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cuetwin-api-'));
  let finish, calls = 0, cancelled;
  const api = await createAutomationServer({ userData: dir, dispatch: (method, body, progress) => {
    if (method === 'state') return { context: { revision: 3 } };
    calls++; progress('Working'); return new Promise(resolve => { finish = resolve; });
  }, cancel: id => { cancelled = id; } });
  const { url, token, session } = api.discovery;
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const post = body => fetch(url + '/v1/call', { method: 'POST', headers, body: JSON.stringify(body) });
  try {
    assert.equal((await fetch(url + '/v1/state')).status, 401);
    assert.equal((await fetch(url + '/v1/state', { headers: { ...headers, Origin: 'https://evil.example' } })).status, 403);
    const wrongHost = await new Promise(resolve => {
      require('node:http').get(url + '/v1/state', { headers: { ...headers, Host: 'evil.example' } }, res => { res.resume(); resolve(res.statusCode); });
    });
    assert.equal(wrongHost, 403);
    assert.equal((await (await fetch(url + '/v1/state', { headers })).json()).context.revision, 3);
    assert.equal((await post({})).status, 400);
    const body = { name: 'undo', arguments: {}, session, requestId: 'test-job-0001' };
    assert.equal((await post({ ...body, session: 'old' })).status, 409);
    assert.equal((await post(body)).status, 202);
    assert.equal((await post(body)).status, 200);
    assert.equal(calls, 1);
    assert.equal((await post({ ...body, name: 'redo' })).status, 409);
    assert.equal((await post({ ...body, requestId: 'test-job-0002' })).status, 409);
    assert.equal((await fetch(url + '/v1/jobs/test-job-0001', { method: 'DELETE', headers })).status, 200);
    assert.equal(cancelled, 'test-job-0001');
    finish({ ok: true }); await new Promise(resolve => setImmediate(resolve));
    assert.equal((await (await fetch(url + '/v1/jobs/test-job-0001', { headers })).json()).status, 'completed');
    assert.equal((await post(body)).status, 200); assert.equal(calls, 1);
    assert.equal((await fetch(url + '/v1/jobs/missing', { headers })).status, 404);
  } finally { api.close(); }
  assert.equal(fs.existsSync(path.join(dir, 'automation.json')), false);
});
