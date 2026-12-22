/**
 * Project files must never be replaced by an empty timeline.
 * Run: node --test tests/project-write-guard.test.cjs
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  clipCount,
  sequenceCount,
  refuseDestructiveProjectWrite,
  writeGuardedFile,
  writeGuardedFileAsync,
  flushGuardedWrites,
} = require('../electron/projectWriteGuard.cjs');

function tmpFile(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cuetwin-guard-'));
  return path.join(dir, name);
}

function project({ clips = 0, sequences = 1, extra = 0 } = {}) {
  const seqs = [];
  for (let i = 0; i < sequences; i++) {
    const n = i === 0 ? clips : Math.max(1, Math.floor(clips / 3));
    seqs.push({
      id: `seq-${i}`,
      name: `Section ${i}`,
      clips: Array.from({ length: n }, (_, k) => ({ id: `c-${i}-${k}` })),
    });
  }
  const padding = extra > 0 ? { chatter: 'x'.repeat(extra) } : {};
  return {
    version: 1,
    settings: { fps: 30 },
    tracks: [{ id: 'v1' }],
    clips: Array.from({ length: clips }, (_, i) => ({ id: `top-${i}` })),
    sequences: seqs,
    ...padding,
  };
}

test('clipCount uses the richer of top-level and nested sequence clips', () => {
  assert.equal(clipCount({ clips: [1, 2], sequences: [{ clips: [1, 2, 3, 4] }] }), 4);
  assert.equal(sequenceCount({ sequences: [{}, {}] }), 2);
});

test('refuses replacing a real timeline with an empty project', () => {
  const file = tmpFile('Aura3D.doppelcut.json');
  fs.writeFileSync(file, JSON.stringify(project({ clips: 237, sequences: 4, extra: 200000 })));
  const empty = Buffer.from(JSON.stringify(project({ clips: 0, sequences: 1 })));
  const refused = refuseDestructiveProjectWrite(file, empty);
  assert.ok(refused);
  assert.match(refused.error, /Refused to overwrite/);
  assert.ok(clipCount(JSON.parse(fs.readFileSync(file, 'utf8'))) >= 237);
});

test('writeGuardedFile leaves the original bytes in place on a wipe', () => {
  const file = tmpFile('Aura3D.doppelcut.json');
  const full = JSON.stringify(project({ clips: 90, sequences: 3, extra: 80000 }));
  fs.writeFileSync(file, full);
  const result = writeGuardedFile(file, Buffer.from(JSON.stringify(project({ clips: 0, sequences: 1 }))));
  assert.equal(result.ok, false);
  assert.equal(fs.readFileSync(file, 'utf8'), full);
});

test('allows a normal save that keeps the timeline', () => {
  const file = tmpFile('Aura3D.doppelcut.json');
  fs.writeFileSync(file, JSON.stringify(project({ clips: 20, sequences: 2 })));
  const next = project({ clips: 21, sequences: 2 });
  const result = writeGuardedFile(file, Buffer.from(JSON.stringify(next)));
  assert.equal(result.ok, true);
  assert.equal(clipCount(JSON.parse(fs.readFileSync(file, 'utf8'))), clipCount(next));
});

test('allows writing a brand-new project file', () => {
  const file = tmpFile('New.doppelcut.json');
  const result = writeGuardedFile(file, Buffer.from(JSON.stringify(project({ clips: 0, sequences: 1 }))));
  assert.equal(result.ok, true);
  assert.equal(fs.existsSync(file), true);
});

test('async saves retain the destructive-write guard and its recovery copy', async () => {
  const file = tmpFile('Protected.cuetwin.json');
  const full = JSON.stringify(project({ clips: 90, sequences: 3 }));
  fs.writeFileSync(file, full);
  const result = await writeGuardedFileAsync(file, Buffer.from(JSON.stringify(project({ clips: 0 }))));
  assert.equal(result.ok, false);
  assert.equal(fs.readFileSync(file, 'utf8'), full);
  assert.ok(fs.readdirSync(path.dirname(file)).some(name => name.includes('.bak-refused-')));
});

test('concurrent async saves finish in arrival order and leave no temporary file', async () => {
  const file = tmpFile('Ordered.cuetwin.json');
  const saves = [20, 21, 22].map(clips => writeGuardedFileAsync(file, Buffer.from(JSON.stringify(project({ clips, sequences: 2 })))));
  await flushGuardedWrites();
  assert.ok((await Promise.all(saves)).every(result => result.ok));
  assert.equal(clipCount(JSON.parse(fs.readFileSync(file, 'utf8'))), clipCount(project({ clips: 22, sequences: 2 })));
  assert.equal(fs.existsSync(`${file}.cuetwin-tmp`), false);
});

test('async save repairs a Windows read-only project without spawning attrib', async () => {
  const file = tmpFile('ReadOnly.cuetwin.json');
  fs.writeFileSync(file, JSON.stringify(project({ clips: 20, sequences: 2 })));
  fs.chmodSync(file, 0o444);
  try {
    const result = await writeGuardedFileAsync(file, Buffer.from(JSON.stringify(project({ clips: 21, sequences: 2 }))));
    assert.equal(result.ok, true);
    assert.equal(clipCount(JSON.parse(fs.readFileSync(file, 'utf8'))), clipCount(project({ clips: 21, sequences: 2 })));
  } finally { fs.chmodSync(file, 0o666); }
});

test('legacy background saves also clear the read-only flag without attrib', () => {
  const file = tmpFile('BackgroundReadOnly.cuetwin.json');
  fs.writeFileSync(file, JSON.stringify(project({ clips: 20, sequences: 2 })));
  fs.chmodSync(file, 0o444);
  try {
    assert.equal(writeGuardedFile(file, Buffer.from(JSON.stringify(project({ clips: 21, sequences: 2 })))).ok, true);
    assert.equal(clipCount(JSON.parse(fs.readFileSync(file, 'utf8'))), clipCount(project({ clips: 21, sequences: 2 })));
  } finally { fs.chmodSync(file, 0o666); }
});
