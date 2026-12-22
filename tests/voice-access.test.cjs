const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { createVoiceAccessGuard } = require('../electron/voiceAccess.cjs');
const { requireGuardedBackend, HEADER } = require('../electron/voiceAuthorization.cjs');

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cuetwin-voice-access-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let paid = false;
  const checks = [];
  const license = {
    requireInstantClone: async () => checks.push('free'),
    requireProfessionalClone: async () => { checks.push('paid'); if (!paid) throw new Error('Creator license required'); },
  };
  const profile = (id, mode, engine = 'qwen3', extra = {}) => {
    const dir = path.join(root, 'voices', id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'voice.json'), JSON.stringify({ mode, engine, ...extra }));
    return dir;
  };
  return { root, checks, profile, activate: () => { paid = true; }, guard: createVoiceAccessGuard({ license, getVoiceRoot: () => root }) };
}

test('saved instant and designed voices remain free across supported engines', async t => {
  const f = setup(t);
  for (const engine of ['qwen3', 'f5', 'chatterbox']) {
    for (const mode of ['instant', 'designed']) {
      const id = `${engine}-${mode}`;
      f.profile(id, mode, engine);
      assert.equal((await f.guard.requireVoice(id)).professional, false);
    }
  }
  assert.equal(f.checks.length, 6);
  assert.equal(f.checks.every(v => v === 'free'), true);
});

test('professional profiles and fine-tuned assets require Creator despite renderer mode', async t => {
  const f = setup(t);
  f.profile('professional', 'professional');
  f.profile('trained', 'trained', 'f5');
  f.profile('legacy', undefined, 'gptsovits');
  f.profile('recorded-training', 'instant', 'qwen3', { qwen_training: { clips: 20 } });
  const adapter = f.profile('adapter', 'instant');
  fs.writeFileSync(path.join(adapter, 'qwen3.json'), JSON.stringify({ adapter: { weights: 'trained.safetensors' } }));
  const checkpoint = f.profile('checkpoint', 'instant', 'f5');
  fs.writeFileSync(path.join(checkpoint, 'model.pt'), 'test');
  for (const voice of ['professional', 'trained', 'legacy', 'recorded-training', 'adapter', 'checkpoint']) {
    await assert.rejects(f.guard.requireRequest({ route: '/generate', method: 'POST', body: JSON.stringify({ voice, mode: 'instant', engine: 'free' }) }), /Creator/);
  }
  f.activate();
  const headers = await f.guard.requireRequest({ route: '/generate', method: 'POST', body: JSON.stringify({ voice: 'professional' }) });
  assert.equal(typeof headers[HEADER], 'string');
  assert.equal(JSON.stringify(headers).includes('Creator'), false);
});

test('empty, missing and traversing voice IDs cannot select a paid backend default', async t => {
  const f = setup(t);
  for (const voice of ['', undefined, '../professional', '..\\professional', 'C:\\voice', 'missing']) {
    await assert.rejects(f.guard.requireVoice(voice), /saved voice|missing or unreadable/);
  }
  await assert.rejects(f.guard.requireRequest({ route: '/generate', method: 'POST', body: 'not json' }), /Invalid/);
});

test('training is paid; listings, cancellation and instant saved-sample cloning stay free', async t => {
  const f = setup(t);
  await assert.rejects(f.guard.requireRequest({ route: '/train', method: 'POST', body: '{}' }), /Creator/);
  for (const [route, method] of [['/voices', 'GET'], ['/clone', 'POST'], ['/voices/old/clone-saved', 'POST'], ['/train/old/cancel', 'POST']]) {
    await f.guard.requireRequest({ route, method, body: '{}' });
  }
  f.activate();
  assert.ok((await f.guard.requireRequest({ route: '/train', method: 'POST', body: '{}' }))[HEADER]);
});

test('paid requests reject old or unreachable backend instead of bypassing authorization', async () => {
  await assert.rejects(requireGuardedBackend('http://127.0.0.1:7717', async () => new Response('{"status":"ok"}')), /updated CueTwin runtime/);
  await assert.rejects(requireGuardedBackend('http://127.0.0.1:7717', async () => { throw Error('offline'); }), /updated CueTwin runtime/);
  await requireGuardedBackend('http://127.0.0.1:7717', async () => new Response('{"cuetwin_authorization":1}'));
});
