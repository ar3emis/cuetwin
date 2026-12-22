const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ownsDiscovery, canReplaceDiscovery, evaluateDiscovery } = require('../electron/automationDiscovery.cjs');
const { createAutomationServer } = require('../electron/automation.cjs');

const SELF = 100;
const other = { version: 1, url: 'http://127.0.0.1:5555', token: 't', session: 'theirs', pid: 200 };

test('close only removes a discovery file that still holds this session', () => {
  assert.equal(ownsDiscovery({ session: 'a' }, 'a'), true);
  assert.equal(ownsDiscovery({ session: 'b' }, 'a'), false);
  assert.equal(ownsDiscovery(null, 'a'), false);
  assert.equal(ownsDiscovery({ session: 'a' }, ''), false);
});

test('a live, reachable editor in another process keeps its discovery file', () => {
  const verdict = canReplaceDiscovery({ existing: other, selfPid: SELF, pidAlive: () => true, ownerReachable: true });
  assert.deepEqual(verdict, { replace: false, reason: 'live-owner', pid: 200 });
});

test('stale or foreign files are replaced', () => {
  const base = { selfPid: SELF, pidAlive: () => true, ownerReachable: true };
  assert.equal(canReplaceDiscovery({ ...base, existing: null }).replace, true);
  assert.equal(canReplaceDiscovery({ ...base, existing: 'junk' }).replace, true);
  assert.equal(canReplaceDiscovery({ ...base, existing: { url: 'x' } }).reason, 'no-pid');
  assert.equal(canReplaceDiscovery({ ...base, existing: { ...other, pid: SELF } }).reason, 'self');
  assert.equal(canReplaceDiscovery({ ...base, existing: other, pidAlive: () => false }).reason, 'dead-pid');
  // pid reused by an unrelated process: alive, but nothing answers at the url.
  assert.equal(canReplaceDiscovery({ ...base, existing: other, ownerReachable: false }).reason, 'unreachable');
});

test('evaluateDiscovery only probes a live pid that is not us', async () => {
  const probed = [];
  const probe = async (file) => { probed.push(file.pid); return true; };
  assert.equal((await evaluateDiscovery({ existing: other, selfPid: SELF, pidAlive: () => true, probe })).replace, false);
  assert.equal((await evaluateDiscovery({ existing: other, selfPid: SELF, pidAlive: () => false, probe })).replace, true);
  assert.equal((await evaluateDiscovery({ existing: { ...other, pid: SELF }, selfPid: SELF, pidAlive: () => true, probe })).replace, true);
  assert.equal((await evaluateDiscovery({ existing: null, selfPid: SELF, probe })).replace, true);
  assert.deepEqual(probed, [200]);
});

test('a second server leaves the running editor discovery file untouched, and its close does not delete it', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cuetwin-discovery-'));
  const file = path.join(dir, 'automation.json');
  fs.writeFileSync(file, JSON.stringify(other));
  const verdict = async ({ existing }) => evaluateDiscovery({ existing, selfPid: SELF, pidAlive: () => true, probe: async () => true });
  const second = await createAutomationServer({ userData: dir, dispatch: () => ({}), evaluate: verdict });
  assert.equal(second.skipped, true);
  assert.equal(second.ownerPid, 200);
  second.close();
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), other);

  // Once that owner is gone, a new server takes the file over and removes it on close.
  const taken = await createAutomationServer({ userData: dir, dispatch: () => ({}), evaluate: async ({ existing }) => evaluateDiscovery({ existing, selfPid: SELF, pidAlive: () => false }) });
  assert.notEqual(taken.skipped, true);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).session, taken.discovery.session);
  taken.close();
  assert.equal(fs.existsSync(file), false);
});
