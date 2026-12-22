const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { createHash } = require('node:crypto');
const { pathToFileURL, fileURLToPath } = require('node:url');
const { exportProjectPack, importProjectPack, verifyProjectPack } = require('../electron/projectPack.cjs');

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cuetwin-pack-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const projectDir = path.join(root, 'source', 'Demo');
  const projectPath = path.join(projectDir, 'Demo.cuetwin.json');
  const write = async (file, data) => { await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, data); return file; };
  const video = await write(path.join(projectDir, 'media', 'Day 1', 'scene #1.mp4'), Buffer.alloc(2 * 1024 * 1024 + 13, 42));
  const audio = await write(path.join(projectDir, 'voiceover', 'Narration', 'take.wav'), 'exact audio');
  const image = await write(path.join(projectDir, 'media', 'Images', '图像.png'), 'exact image');
  const external = await write(path.join(root, 'source', 'External', 'Day 2', 'scene #1.mp4'), 'external video');
  const proxy = await write(path.join(root, 'source', 'cache', 'preview.mp4'), 'preview');
  const zero = await write(path.join(projectDir, 'media', 'zero.wav'), '');
  const script = 'Exact narration. Keep C:\\Users\\Example\\file.wav in this spoken text.';
  const generation = { script, scriptScope: 'clip', scriptSource: 'generated', voiceId: 'test-voice' };
  await write(`${audio}.script.json`, JSON.stringify({ version: 1, audioPath: audio, clipId: 'voice-clip', ...generation }));
  await write(`${video}.cursor.json`, JSON.stringify({ samples: [{ x: 0.2, y: 0.4, t: 1 }] }));
  const assets = [
    { id: 'video', kind: 'video', path: video, url: pathToFileURL(proxy).href, folderId: 'nested' },
    { id: 'audio', kind: 'audio', path: audio, url: pathToFileURL(audio).href, voiceGeneration: generation },
    { id: 'image', kind: 'image', path: image, url: pathToFileURL(image).href, thumbnailUrl: 'data:image/png;base64,aGVsbG8=' },
    { id: 'external', kind: 'video', path: external, url: pathToFileURL(external).href },
    { id: 'unused', kind: 'audio', path: zero, url: pathToFileURL(zero).href },
  ];
  const clips = [{ id: 'voice-clip', assetId: 'audio', src: pathToFileURL(audio).href, startFrame: 53, durationFrames: 150, voiceGeneration: generation }];
  const project = { version: 1, name: 'Demo', settings: { fps: 30 }, assets, clips, tracks: [{ id: 'audio-track', kind: 'audio' }],
    mediaFolders: [{ id: 'root', name: 'Footage' }, { id: 'nested', parentId: 'root', name: 'Day 1' }],
    sequences: [{ id: 'main', clips }, { id: 'other', clips: [{ assetId: 'video', src: pathToFileURL(proxy).href, startFrame: 0 }] }],
    aiMessages: [{ content: `Do not rewrite ${audio}`, path: '/not-a-media-reference' }] };
  await write(projectPath, JSON.stringify(project));
  return { root, projectDir, projectPath, project, video, audio, image, external, proxy, zero, script,
    outputPath: path.join(root, 'Demo.CuePack'), destination: path.join(root, 'destination'), write };
}

async function pack(f, extra = {}) { return exportProjectPack({ ...f, ...extra }); }
async function unpack(f, extra = {}) { return importProjectPack({ inputPath: f.outputPath, destination: f.destination, ...extra }); }

test('round trip restores all media, proxies, unused assets, sequences, folders and exact scripts after the source is gone', async t => {
  const f = await fixture(t);
  const original = structuredClone(f.project);
  const progress = [];
  const packed = await pack(f, { onProgress: p => progress.push(p) });
  assert.equal(packed.fileCount, 8);
  assert.deepEqual(f.project, original);
  await fs.rename(path.join(f.root, 'source'), path.join(f.root, 'offline-source'));
  const result = await unpack(f, { onProgress: p => progress.push(p) });
  assert.equal(result.fileCount, 8);
  assert.deepEqual(result.project.mediaFolders, original.mediaFolders);
  assert.deepEqual(result.project.aiMessages, original.aiMessages);
  const [video, audio, image, external, unused] = result.project.assets;
  assert.equal(video.path, path.join(result.dir, 'media', 'Day 1', 'scene #1.mp4'));
  assert.equal(audio.path, path.join(result.dir, 'voiceover', 'Narration', 'take.wav'));
  assert.match(external.path, /_external/);
  assert.equal(await fs.readFile(external.path, 'utf8'), 'external video');
  assert.equal(await fs.readFile(image.path, 'utf8'), 'exact image');
  assert.equal(await fs.readFile(audio.path, 'utf8'), 'exact audio');
  assert.equal((await fs.stat(unused.path)).size, 0);
  assert.ok((await fs.readFile(video.path)).equals(Buffer.alloc(2 * 1024 * 1024 + 13, 42)));
  assert.equal(await fs.readFile(fileURLToPath(video.url), 'utf8'), 'preview');
  assert.equal(result.project.sequences[1].clips[0].src, video.url);
  const sidecar = JSON.parse(await fs.readFile(`${audio.path}.script.json`, 'utf8'));
  assert.equal(sidecar.audioPath, audio.path);
  assert.equal(sidecar.script, f.script);
  assert.equal(result.project.clips[0].voiceGeneration.script, f.script);
  assert.equal(result.project.clips[0].startFrame, 53);
  assert.equal(result.project.clips[0].src, audio.url);
  assert.equal(image.thumbnailUrl, original.assets[2].thumbnailUrl);
  assert.deepEqual(JSON.parse(await fs.readFile(`${video.path}.cursor.json`, 'utf8')), { samples: [{ x: 0.2, y: 0.4, t: 1 }] });
  assert.equal(progress.at(-1).progress, 100);
  assert.deepEqual(JSON.parse(await fs.readFile(result.path, 'utf8')), result.project);
});

test('relative paths and missing preview caches use bundled originals', async t => {
  const f = await fixture(t);
  f.project.assets[0].path = 'media/Day 1/scene #1.mp4';
  f.project.assets[0].thumbnailUrl = pathToFileURL(path.join(f.root, 'missing.jpg')).href;
  await fs.unlink(f.proxy);
  await pack(f);
  const result = await unpack(f);
  const video = result.project.assets[0];
  assert.equal(fileURLToPath(video.url), video.path);
  assert.equal(fileURLToPath(result.project.sequences[1].clips[0].src), video.path);
  assert.equal(video.thumbnailUrl, undefined);
});

test('missing required media refuses export and leaves an existing bundle intact', async t => {
  const f = await fixture(t);
  await fs.writeFile(f.outputPath, 'previous bundle');
  await fs.unlink(f.image);
  await assert.rejects(pack(f), /Missing media/);
  assert.equal(await fs.readFile(f.outputPath, 'utf8'), 'previous bundle');
  assert.equal((await fs.readdir(f.root)).some(name => name.endsWith('.partial')), false);
});

test('missing unused bin media is reported together without altering the project', async t => {
  const f = await fixture(t);
  await fs.unlink(f.image);
  await fs.unlink(f.zero);
  const original = structuredClone(f.project);
  await assert.rejects(pack(f), error => {
    assert.match(error.message, /Missing media: 2 file\(s\)/);
    assert.ok(error.message.includes(f.image));
    assert.ok(error.message.includes(f.zero));
    return true;
  });
  assert.deepEqual(f.project, original);
});

test('insufficient export and import space fails before writing media', async t => {
  const f = await fixture(t);
  await pack(f);
  const original = await fs.readFile(f.outputPath);
  t.mock.method(fs, 'statfs', async () => ({ bavail: 1n, bsize: 1n }));
  await assert.rejects(pack(f), /Not enough free space.*Choose another drive/);
  assert.deepEqual(await fs.readFile(f.outputPath), original);
  assert.equal((await fs.readdir(f.root)).some(name => name.endsWith('.partial')), false);
  await assert.rejects(unpack(f), /Not enough free space/);
  assert.deepEqual(await fs.readdir(f.destination), []);
});

test('verification reads every checksum without extracting and rejects damaged media', async t => {
  const f = await fixture(t);
  await pack(f);
  const progress = [];
  assert.equal((await verifyProjectPack({ inputPath: f.outputPath, onProgress: p => progress.push(p) })).fileCount, 8);
  assert.equal(progress.at(-1).progress, 100);
  assert.equal(await fs.stat(f.destination).then(() => true, () => false), false);
  const bytes = await fs.readFile(f.outputPath);
  bytes[8 + 4 + bytes.readUInt32BE(8) + 32] ^= 255;
  await fs.writeFile(f.outputPath, bytes);
  await assert.rejects(verifyProjectPack({ inputPath: f.outputPath }), /media is damaged/);
});

test('inflight recordings and remote media cannot produce an incomplete bundle', async t => {
  const f = await fixture(t);
  f.project.assets[0].recordingStatus = 'saving';
  await assert.rejects(pack(f), /Finish recording/);
  delete f.project.assets[0].recordingStatus;
  f.project.assets[0].path = 'https://example.com/video.mp4';
  await assert.rejects(pack(f), /saved locally/);
});

test('repeat imports create separate projects and preserve existing files', async t => {
  const f = await fixture(t);
  await pack(f);
  const first = await unpack(f), second = await unpack(f);
  assert.notEqual(first.path, second.path);
  assert.equal(second.project.name, 'Demo 2');
  assert.equal(JSON.parse(await fs.readFile(first.path, 'utf8')).name, 'Demo');
  assert.equal(second.project.assets[0].path.startsWith(second.dir + path.sep), true);
});

test('cancelled export removes only its partial file', async t => {
  const f = await fixture(t), controller = new AbortController();
  await fs.writeFile(f.outputPath, 'previous bundle');
  await assert.rejects(pack(f, { signal: controller.signal, onProgress: p => { if (p.phase === 'exporting') controller.abort(); } }), /cancelled/);
  assert.equal(await fs.readFile(f.outputPath, 'utf8'), 'previous bundle');
  assert.equal((await fs.readdir(f.root)).some(name => name.endsWith('.partial')), false);
});

test('cancelled import leaves no extracted project or staging folder', async t => {
  const f = await fixture(t), controller = new AbortController();
  await pack(f);
  await assert.rejects(unpack(f, { signal: controller.signal, onProgress: p => { if (p.phase === 'importing') controller.abort(); } }), /cancelled/);
  assert.deepEqual(await fs.readdir(f.destination), []);
});

test('source changes during export are rejected', async t => {
  const f = await fixture(t);
  let changed = false;
  await assert.rejects(pack(f, { onProgress: p => {
    if (p.phase === 'exporting' && !changed) { changed = true; require('node:fs').appendFileSync(f.video, 'new data'); }
  } }), /Media changed/);
  assert.equal((await fs.readdir(f.root)).some(name => name.endsWith('.partial') || name.endsWith('.CuePack')), false);
});

test('damaged payload and truncated packs are rejected without publishing a project', async t => {
  const f = await fixture(t);
  await pack(f);
  const bytes = await fs.readFile(f.outputPath);
  bytes[8 + 4 + bytes.readUInt32BE(8) + 32] ^= 255;
  await fs.writeFile(f.outputPath, bytes);
  await assert.rejects(unpack(f), /media is damaged/);
  assert.deepEqual(await fs.readdir(f.destination), []);
  await fs.writeFile(f.outputPath, bytes.subarray(0, -1));
  await assert.rejects(unpack(f), /truncated/);
});

async function craftedPack(f, mutate) {
  const bytes = await fs.readFile(f.outputPath);
  const length = bytes.readUInt32BE(8);
  const manifest = JSON.parse(bytes.subarray(12, 12 + length));
  mutate(manifest);
  const json = Buffer.from(JSON.stringify(manifest));
  const nextLength = Buffer.alloc(4); nextLength.writeUInt32BE(json.length);
  await fs.writeFile(f.outputPath, Buffer.concat([bytes.subarray(0, 8), nextLength, json,
    createHash('sha256').update(json).digest(), bytes.subarray(12 + length + 32)]));
}

test('unsafe paths, case collisions, file/folder conflicts and prototype references are rejected', async t => {
  const f = await fixture(t);
  for (const badPath of ['../escape.mp4', '/absolute.mp4', 'C:/escape.mp4', 'media\\escape.mp4', 'media/NUL.mp4', 'media/file:stream', 'media/trailing.']) {
    await pack(f);
    await craftedPack(f, manifest => { manifest.files[0].path = badPath; });
    await assert.rejects(unpack(f), /Unsafe|Invalid/);
  }
  await pack(f);
  await craftedPack(f, manifest => { manifest.files[1].path = manifest.files[0].path.toUpperCase(); });
  await assert.rejects(unpack(f), /duplicate/);
  await pack(f);
  await craftedPack(f, manifest => { manifest.files[1].path = `${manifest.files[0].path}/child`; });
  await assert.rejects(unpack(f), /conflict/);
  await pack(f);
  await craftedPack(f, manifest => { manifest.references[0].pointer = ['assets', '__proto__', 'path']; });
  await assert.rejects(unpack(f), /Invalid CuePack media reference/);
  assert.equal(await fs.stat(f.destination).then(() => true, () => false), false);
});

test('metadata corruption and unsupported versions fail before extraction', async t => {
  const f = await fixture(t);
  await pack(f);
  const bytes = await fs.readFile(f.outputPath); bytes[20] ^= 1;
  await fs.writeFile(f.outputPath, bytes);
  await assert.rejects(unpack(f), /metadata is damaged/);
  await pack(f);
  await craftedPack(f, manifest => { manifest.version = 99; });
  await assert.rejects(unpack(f), /Unsupported CuePack version/);
});

test('unsaved projects with absolute assets can be exported', async t => {
  const f = await fixture(t);
  await pack(f, { projectPath: '' });
  const result = await unpack(f);
  assert.equal(await fs.readFile(result.project.assets[2].path, 'utf8'), 'exact image');
});
