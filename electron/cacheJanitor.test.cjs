const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { runClean } = require('./cacheJanitor.cjs');

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cuetwin-janitor-test-'));
  const age = (name, days, bytes = 1024) => {
    const f = path.join(dir, name);
    fs.writeFileSync(f, Buffer.alloc(bytes, 1));
    const t = new Date(Date.now() - days * 864e5);
    fs.utimesSync(f, t, t);
    return f;
  };
  const old = age('old-aaaa-p1080g8.mp4', 30);
  const fresh = age('fresh-bbbb-p1080g8.mp4', 0);
  const used = age('used-cccc-p1080g8.mp4', 30);
  const empty = age('empty.mp4', 2, 0);
  const inv = age('x.mp4.invalid-123', 1);

  const r = await runClean({ cacheDirs: [dir], prefs: { maxAgeDays: 7, budgetGB: 25 }, protect: new Set([used.toLowerCase()]) });
  assert(!fs.existsSync(old), 'stale file removed');
  assert(fs.existsSync(fresh), 'fresh file kept');
  assert(fs.existsSync(used), 'file used by an open project kept');
  assert(!fs.existsSync(empty), 'zero-byte leftover removed');
  assert(!fs.existsSync(inv), 'invalid leftover removed');
  assert.strictEqual(r.removedFiles, 3);
  fs.rmSync(dir, { recursive: true, force: true });
  console.log('cacheJanitor ok');
})().catch((e) => { console.error(e); process.exit(1); });
