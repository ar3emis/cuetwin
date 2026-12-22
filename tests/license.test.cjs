const test = require('node:test');
const assert = require('node:assert/strict');
const { createLicenseService, configured, isFreeExport, readCommerceConfig } = require('../electron/license.cjs');
const DAY = 86400000;
const config = { mode: 'commercial', storeId: 1, productId: 2, variantIds: [3, 4], offlineDays: 7 };
function fixture(overrides = {}) {
  let clock = Date.parse('2026-09-09T00:00:00Z');
  let record = null;
  let responder;
  const calls = [];
  const valid = () => ({ valid: true, activated: true, deactivated: true,
    license_key: { status: 'active', expires_at: null }, instance: { id: 'device-one' },
    meta: { store_id: 1, product_id: 2, variant_id: 3, variant_name: 'Creator monthly' } });
  responder = () => ({ status: 200, ok: true, json: async () => valid() });
  const api = createLicenseService({ config: { ...config, ...overrides },
    read: async () => record,
    write: async value => { record = value; }, now: () => clock,
    fetchImpl: async (url, options) => {
      calls.push({ action: url.split('/').pop(), body: Object.fromEntries(options.body) });
      return responder(url, options);
    },
  });
  return { api, calls, valid, record: () => record,
    advance: days => { clock += days * DAY; },
    respond: fn => { responder = fn; },
    data: fn => { responder = () => ({ ok: true, status: 200, json: async () => fn(valid()) }); },
    offline: () => { responder = () => { throw new Error('network unavailable'); }; },
  };
}
test('beta (and internal preview) is free with everything unlocked and no expiry; a missing store stays on the free tier', async () => {
  // Sameek's decision: the whole beta is free - no trial, no countdown, no store calls.
  for (const overrides of [{ mode: 'beta' }, { mode: 'preview' }]) {
    const f = fixture(overrides);
    const status = await f.api.getStatus();
    assert.equal(status.tier, 'creator');
    assert.equal(status.canExport, true);
    assert.equal(status.entitlements.maxExportShortEdge, null);
    assert.equal(status.entitlements.professionalVoiceCloning, true);
    assert.equal(status.offlineUntil, undefined, 'no expiry date');
    assert.doesNotMatch(status.message, /days? left|expires|trial ends|\d+[- ]day/i);
    await f.api.requireExport({ width: 3840, height: 2160 });
    await f.api.requireInstantClone();
    await f.api.requireProfessionalClone();
    await f.api.requireAudioExport();
    assert.equal(f.calls.length, 0);
  }
  for (const overrides of [{ productId: null }, {}]) {
    const f = fixture(overrides);
    assert.equal((await f.api.getStatus()).tier, 'free');
    await f.api.requireExport({ width: 1920, height: 1080 });
    await f.api.requireInstantClone();
    await assert.rejects(f.api.requireProfessionalClone(), /Creator/);
    await assert.rejects(f.api.requireExport({ width: 3840, height: 2160 }), /Creator/);
    assert.equal(f.calls.length, 0);
  }
  assert.equal(configured({ ...config, variantIds: [] }), false);
});

test('the shipped commerce config is beta mode with website links on cuetwin.athiangames.com', () => {
  const shipped = readCommerceConfig(require('path').join(__dirname, '..', 'electron', 'commerce.config.json'));
  assert.equal(shipped.mode, 'beta');
  for (const key of ['salesUrl', 'websiteUrl', 'privacyUrl', 'bugReportBaseUrl']) {
    assert.match(shipped[key], /^https:\/\/cuetwin\.athiangames\.com(\/|$)/, key);
  }
  assert.equal(shipped.issuesUrl, 'https://github.com/ar3emis/cuetwin/issues');
  assert.doesNotMatch(JSON.stringify(shipped), /netlify/);
});

test('missing or malformed commerce file cannot prevent free app startup', async t => {
  const fs = require('fs');
  const path = require('path');
  const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'cuetwin-commerce-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'commerce.json');
  for (const text of [undefined, '{broken', 'null', '[]', '"invalid"']) {
    if (text !== undefined) fs.writeFileSync(file, text);
    const parsed = readCommerceConfig(file);
    assert.deepEqual(parsed, {});
    const api = createLicenseService({ config: parsed, read: () => { throw Error('must not read'); } });
    assert.equal((await api.getStatus()).tier, 'free');
    await api.requireExport();
    await api.requireInstantClone();
    await assert.rejects(api.requireProfessionalClone(), /Creator/);
  }
  for (const missing of [undefined, null, []]) {
    assert.equal(configured(missing), false);
    assert.equal((await createLicenseService({ config: missing }).getStatus()).tier, 'free');
  }
});

test('free exports cover supported landscape, portrait, square and ultrawide 1080p presets', async () => {
  const f = fixture();
  for (const [width, height] of [[1920, 1080], [1080, 1920], [1080, 1080], [1080, 1350], [2560, 1080], [1280, 720]]) {
    await f.api.requireExport({ width, height });
  }
  await f.api.requireExport();
  for (const [width, height] of [[2560, 1440], [1440, 2560], [1440, 1440], [1440, 1800], [3440, 1440], [8000, 1000]]) {
    await assert.rejects(f.api.requireExport({ width, height }), /Creator/);
  }
});

test('malformed export sizes cannot bypass the main-process resolution gate', async () => {
  const f = fixture();
  for (const value of [null, NaN, Infinity, -1080, 0, '1080', 1079.5, {}, true]) {
    await assert.rejects(f.api.requireExport({ width: value, height: 1080 }), /positive whole numbers/);
    await assert.rejects(f.api.requireExport({ width: 1920, height: value }), /positive whole numbers/);
  }
  assert.equal(isFreeExport({ width: 1920, height: 1080 }), true);
});

test('unreadable license storage and failed status refresh never block free operations', async () => {
  const api = createLicenseService({ config, read: () => { throw Error('cannot decrypt'); }, write: () => {} });
  assert.equal((await api.getStatus()).tier, 'free');
  await api.requireExport({ width: 1080, height: 1920 });
  await api.requireInstantClone();
  await api.requireAudioExport();
  await assert.rejects(api.requireProfessionalClone(), /Creator/);
  await assert.rejects(api.requireExport({ width: 3840, height: 2160 }), /Creator/);
});
test('activates once, keeps raw key out of renderer status', async () => {
  const f = fixture();
  const result = await f.api.activate('secret-key-1234');
  assert.equal(result.state, 'active');
  assert.equal(result.tier, 'creator');
  assert.equal(result.entitlements.professionalVoiceCloning, true);
  assert.equal(result.entitlements.maxExportShortEdge, null);
  await f.api.requireExport({ width: 3840, height: 2160 });
  await f.api.requireProfessionalClone();
  assert.equal(JSON.stringify(result).includes('secret-key'), false);
  assert.deepEqual(f.calls.map(c => c.action), ['validate', 'activate']);
  await f.api.activate('secret-key-1234');
  assert.equal(f.calls.filter(c => c.action === 'activate').length, 1);
});
test('concurrent activations do not consume multiple device slots', async () => {
  const f = fixture();
  await Promise.all([f.api.activate('key'), f.api.activate('key')]);
  assert.equal(f.calls.filter(c => c.action === 'activate').length, 1);
});
for (const field of ['store_id', 'product_id', 'variant_id']) {
  test(`rejects foreign ${field} before activating`, async () => {
    const f = fixture(); f.data(d => ({ ...d, meta: { ...d.meta, [field]: 999 } }));
    await assert.rejects(f.api.activate('wrong-key'), /valid CueTwin/);
    assert.equal(f.calls.length, 1);
  });
}
test('accepts initially inactive keys, then requires active activation', async () => {
  const f = fixture();
  f.respond(url => { const data = f.valid();
    if (url.endsWith('/validate')) data.license_key.status = 'inactive';
    return { ok: true, status: 200, json: async () => data };
  });
  assert.equal((await f.api.activate('new-key')).state, 'active');
});
test('seven day offline grace ends paid access but keeps free features', async () => {
  const f = fixture(); await f.api.activate('key'); f.offline();
  f.advance(2); assert.equal((await f.api.getStatus()).state, 'offline');
  await f.api.requireProfessionalClone();
  f.advance(5); await assert.rejects(f.api.requireExport({ width: 3840, height: 2160 }), /Creator/);
  await assert.rejects(f.api.requireProfessionalClone(), /Creator/);
  await f.api.requireExport({ width: 1920, height: 1080 });
  await f.api.requireInstantClone();
});
test('expired cached subscription is renewed online without new activation', async () => {
  const f = fixture();
  f.data(d => ({ ...d, license_key: { ...d.license_key, expires_at: '2026-09-10T00:00:00Z' } }));
  await f.api.activate('key'); f.advance(2);
  f.data(d => d);
  assert.equal((await f.api.getStatus()).state, 'active');
  assert.equal(f.calls.filter(c => c.action === 'activate').length, 1);
});
test('expired subscription receives no offline grace', async () => {
  const f = fixture();
  f.data(d => ({ ...d, license_key: { ...d.license_key, expires_at: '2026-09-10T00:00:00Z' } }));
  await f.api.activate('key'); f.advance(2); f.offline();
  assert.equal((await f.api.getStatus()).tier, 'free');
});
test('explicit revocation cannot fall back to cached or offline access', async () => {
  const f = fixture(); await f.api.activate('key');
  f.data(d => ({ ...d, valid: false }));
  assert.equal((await f.api.getStatus(true)).tier, 'free');
  f.offline(); assert.equal((await f.api.getStatus()).tier, 'free');
  assert.equal(f.record().instanceId, 'device-one');
  f.data(d => d); assert.equal((await f.api.getStatus(true)).tier, 'creator');
});
test('rejects mismatched instance on revalidation', async () => {
  const f = fixture(); await f.api.activate('key');
  f.data(d => ({ ...d, instance: { id: 'another-device' } }));
  assert.equal((await f.api.getStatus(true)).tier, 'free');
});
test('clock rollback blocks cached paid entitlements', async () => {
  const f = fixture(); await f.api.activate('key'); f.advance(-1);
  assert.equal((await f.api.getStatus()).tier, 'free');
});
test('deactivation keeps the device record until confirmed', async () => {
  const f = fixture(); await f.api.activate('key'); f.offline();
  await assert.rejects(f.api.deactivate()); assert.ok(f.record());
  f.data(d => d); assert.equal((await f.api.deactivate()).tier, 'free');
  assert.equal(f.record(), null);
});
test('server throttling gets grace, explicit rejection does not', async () => {
  const f = fixture(); await f.api.activate('key'); f.advance(2);
  f.respond(() => ({ status: 429, ok: false }));
  assert.equal((await f.api.getStatus()).state, 'offline');
  f.respond(() => ({ status: 400, ok: false, json: async () => ({ valid: false }) }));
  assert.equal((await f.api.getStatus()).tier, 'free');
});
test('failed local save rolls back the remote device activation', async () => {
  const actions = [];
  const api = createLicenseService({ config, read: () => null, write: () => { throw Error('disk full'); },
    fetchImpl: async url => { actions.push(url.split('/').pop()); return { ok: true, status: 200, json: async () => fixture().valid() }; },
  });
  await assert.rejects(api.activate('key'), /disk full/);
  assert.deepEqual(actions, ['validate', 'activate', 'deactivate']);
});
