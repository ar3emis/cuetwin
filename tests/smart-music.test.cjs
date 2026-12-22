const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const Module = require('module');
const { buildSync } = require('esbuild');
const { createSmartMusic, sampleTimeline, normalizePlan, musicChunks, readTaskResult, localUrl } = require('../electron/smartMusic.cjs');
const clip = (id, startFrame, durationFrames, extra = {}) => ({ id, kind: 'video', name: id, trackId: 'v', path: 'video.mp4', startFrame, durationFrames, trimBefore: 0, volume: 1, ...extra });
const timeline = { fps: 30, startFrame: 60, endFrame: 1260, clips: [clip('shot', 0, 1260, { trimBefore: 150, playbackRate: 4 })] };
const raw = { prompt: 'warm synth score', bpm: 92, keyScale: 'C Major', cues: [{ startSeconds: 2, prompt: 'subtle opening', mood: 'calm', energy: .3 }, { startSeconds: 22, prompt: 'bright reveal', mood: 'hopeful', energy: .7 }] };

test('discovers an installed runtime when the saved path is empty or stale', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cuetwin-music-discovery-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const runtime = path.join(dir, 'engine');
  const python = path.join(runtime, '.venv', process.platform === 'win32' ? 'Scripts' : 'bin', process.platform === 'win32' ? 'python.exe' : 'python');
  fs.mkdirSync(path.dirname(python), { recursive: true }); fs.writeFileSync(python, '');
  fs.mkdirSync(path.join(runtime, 'acestep')); fs.writeFileSync(path.join(runtime, 'acestep', 'api_server.py'), '');
  fs.writeFileSync(path.join(dir, 'smart-music.json'), JSON.stringify({ runtimePath: path.join(dir, 'old-install') }));
  const service = createSmartMusic({ userData: dir, media: {}, runtimePaths: [runtime], fetchImpl: async () => { throw Error('offline'); } });
  const status = await service.status();
  assert.equal(status.runtimeReady, true);
  assert.equal(status.config.runtimePath, runtime);
  assert.match(status.musicError, /will start/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'smart-music.json'))).runtimePath, runtime);
  assert.throws(() => service.saveConfig({ provider: 'unknown' }), /supported music provider/);
});

test('samples source trims, speed and freeze using timeline FPS', () => {
  const samples = sampleTimeline(timeline, 2);
  for (const s of samples) assert.equal(s.sourceSeconds, (150 + s.timelineSeconds * 30 * 4) / 30);
  const frozen = sampleTimeline({ ...timeline, clips: [clip('freeze', 0, 1260, { trimBefore: 210, freeze: true, playbackRate: 3 })] }, 2);
  assert.ok(frozen.every(s => s.sourceSeconds === 7));
  assert.throws(() => sampleTimeline({ ...timeline, endFrame: 60 }), /valid timeline range/);
});
test('short shots are sampled and the last rendered layer wins', () => {
  const samples = sampleTimeline({ ...timeline, clips: [...timeline.clips, clip('inset', 70, 4)] }, 2);
  assert.ok(samples.some(s => s.name === 'inset'));
});
test('plans cover every frame and split long cues into bounded generation jobs', () => {
  const plan = normalizePlan(raw, timeline);
  assert.deepEqual(plan.cues.map(c => [c.startFrame, c.endFrame]), [[60, 660], [660, 1260]]);
  assert.equal(normalizePlan({ ...raw, keyScale: 'D Minor (with modal interchange)' }, timeline).keyScale, 'D Minor');
  const long = normalizePlan({ ...raw, cues: [raw.cues[0]] }, { ...timeline, endFrame: 30060 });
  assert.equal(long.cues[0].startFrame, 60); assert.equal(long.cues.at(-1).endFrame, 30060);
  long.cues.forEach((c, i) => { assert.ok(c.endFrame - c.startFrame <= 3600); if (i) assert.equal(c.startFrame, long.cues[i - 1].endFrame); });
  const tiny = normalizePlan({ ...raw, cues: [...raw.cues, { ...raw.cues[0], startSeconds: 41.9 }] }, timeline);
  assert.ok(tiny.cues.every(c => c.endFrame - c.startFrame >= 300));
});
test('ACE-Step async API accepts numeric success, decodes JSON results and surfaces failures', () => {
  assert.equal(readTaskResult({ status: 0 }), null);
  assert.equal(readTaskResult({ status: 1, result: JSON.stringify([{ status: 1, file: '/v1/audio?path=music.wav' }]) }).file, '/v1/audio?path=music.wav');
  assert.throws(() => readTaskResult({ status: 2, result: 'GPU out of memory' }), /GPU out of memory/);
  assert.throws(() => localUrl('https://cloud.example.com'), /localhost/);
});

test('long scores group scene changes without moving the reviewed cue plan or exceeding model duration', () => {
  const input = { ...timeline, endFrame: 7860 };
  const plan = normalizePlan({ ...raw, cues: [2, 22, 82, 122].map((startSeconds, i) => ({ ...raw.cues[0], startSeconds, prompt: `theme section ${i + 1}` })) }, input);
  const before = JSON.stringify(plan);
  const chunks = musicChunks(plan);
  assert.deepEqual(chunks.map(c => [c.startFrame, c.endFrame]), [[60, 3660], [3660, 5760], [5760, 7860]]);
  assert.match(chunks[0].prompt, /0\.0s: theme section 1.*20\.0s: theme section 2.*80\.0s: theme section 3/);
  assert.equal(chunks[1].prompt.startsWith('0.0s:'), true);
  assert.equal(JSON.stringify(plan), before);
});

test('music readiness accepts ACE-Step OpenAI model IDs and legacy catalogs', async () => {
  for (const catalog of [
    { object: 'list', data: [{ id: 'acestep-v15-turbo', object: 'model' }] },
    { object: 'list', data: [{ id: 'acestep/acestep-v15-turbo', name: 'ACE-Step acestep-v15-turbo' }] },
    { code: 200, data: { models: [{ name: 'acestep-v15-turbo' }] } },
  ]) {
    const service = createSmartMusic({ userData: path.join(os.tmpdir(), 'cuetwin-catalog-check'), media: {}, fetchImpl: async url => new Response(JSON.stringify(url.includes('/v1/models') ? catalog : { capabilities: ['vision'] }), { headers: { 'content-type': 'application/json' } }) });
    const status = await service.status();
    assert.equal(status.musicReady, true);
    assert.equal(status.visionReady, true);
    assert.equal(status.models[0].name, 'acestep-v15-turbo');
  }
});

const bundle = buildSync({ stdin: { contents: 'export {useProjectStore} from "./src/store/projectStore"; export {musicTimeline,insertSmartMusic} from "./src/media/smartMusic";', resolveDir: path.resolve(__dirname, '..'), loader: 'ts' }, bundle: true, platform: 'node', format: 'cjs', write: false });
const compiled = new Module(path.join(__dirname, 'smart-music-store.cjs'), module);
compiled.filename = path.join(__dirname, 'smart-music-store.cjs');
compiled._compile(bundle.outputFiles[0].text, compiled.filename);
const { useProjectStore: store, musicTimeline, insertSmartMusic } = compiled.exports;
test('nested sequences respect hidden and muted tracks and active live contents', () => {
  const tracks = [{ id: 'v', kind: 'video', name: 'V1', hidden: false }, { id: 'voice', kind: 'audio', name: 'Narration', muted: true }];
  store.setState({ settings: { fps: 30 }, activeSequenceId: 'root', clips: [{ ...clip('holder', 90, 300), kind: 'compound', sequenceId: 'child', trimBefore: 60, playbackRate: 2 }], tracks, assets: [{ id: 'media', path: 'nested.mp4' }], sequences: [{ id: 'root', tracks, clips: [clip('stale', 0, 999)] }, { id: 'child', tracks, clips: [clip('inside', 0, 900, { assetId: 'media', trimBefore: 120, playbackRate: 2 }), { ...clip('speech', 0, 900), trackId: 'voice', kind: 'audio' }] }] });
  const input = musicTimeline(3, 13);
  assert.equal(input.clips.find(c => c.kind === 'video').trimBefore, 240);
  assert.equal(input.clips.find(c => c.kind === 'video').playbackRate, 4);
  assert.equal(input.clips.find(c => c.kind === 'audio').volume, 0);
  store.setState({ tracks: [{ ...tracks[0], hidden: true }, tracks[1]] });
  assert.equal(musicTimeline(3, 13).clips.length, 0);
});
test('adding music is one undo step, preserves picture timing and rejects a different project', () => {
  global.localStorage = { getItem: () => 'project.json' };
  store.setState({ settings: { fps: 30 }, activeSequenceId: 'root', clips: [clip('picture', 100, 500)], tracks: [{ id: 'v', kind: 'video', name: 'V1' }], assets: [], past: [], future: [], transitions: [] });
  const before = JSON.stringify(store.getState().clips);
  const result = { path: 'generated.wav', url: 'file:///generated.wav', durationFrames: 1200, generation: { kind: 'music', plan: normalizePlan(raw, timeline) } };
  assert.throws(() => insertSmartMusic(result, 'another.json', 'root'), /Return to the timeline/);
  insertSmartMusic(result, 'project.json', 'root');
  assert.equal(store.getState().clips.at(-1).startFrame, 60);
  assert.equal(store.getState().past.length, 1);
  assert.equal(JSON.stringify(store.getState().clips.slice(0, 1)), before);
  store.getState().undo();
  assert.equal(JSON.stringify(store.getState().clips), before);
  delete global.localStorage;
});

test('short scores preserve scene development in one performance with exact duration, fades and narration ducking', async t => {
  const media = require('../electron/media.cjs'), bin = await media.ffmpegPath();
  assert.ok(bin, 'FFmpeg must be available for audio integration validation');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cuetwin-bgm-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const source = path.join(dir, 'fixture.wav');
  assert.equal(spawnSync(bin, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=45:sample_rate=48000', '-ac', '2', source]).status, 0);
  const submissions = [];
  const fakeFetch = async (url, options) => {
    const endpoint = new URL(url).pathname;
    if (endpoint === '/release_task') { submissions.push(JSON.parse(options.body)); return Response.json({ data: { task_id: `t${submissions.length}` }, code: 200 }); }
    if (endpoint === '/query_result') return Response.json({ data: [{ task_id: `t${submissions.length}`, status: 1, result: JSON.stringify([{ status: 1, file: '/v1/audio?path=fixture.wav', dit_model: 'test' }]) }], code: 200 });
    if (endpoint === '/v1/audio') return new Response(fs.readFileSync(source));
    throw new Error(`Unexpected request ${endpoint}`);
  };
  const service = createSmartMusic({ userData: dir, media, fetchImpl: fakeFetch, defaults: { musicModel: 'acestep-v15-xl-sft' } });
  const input = { ...timeline, clips: [...timeline.clips, clip('narration', 240, 120, { kind: 'audio', isNarration: true })] };
  const result = await service.generate({ jobId: 'integration', timeline: input, plan: normalizePlan(raw, input), projectPath: path.join(dir, 'test.json'), duckNarration: true });
  const probe = await media.probe(result.path);
  assert.equal(probe.sampleRate, 48000); assert.ok(Math.abs(probe.durationSeconds - 40) < .001);
  assert.equal(submissions.length, 1); assert.equal(submissions[0].lyrics, '[Instrumental]'); assert.equal(submissions[0].batch_size, 1);
  assert.equal(submissions[0].audio_duration, 40);
  assert.match(submissions[0].prompt, /0\.0s: subtle opening.*20\.0s: bright reveal/);
  assert.equal(submissions[0].model, 'acestep-v15-xl-sft');
  assert.equal(submissions[0].shift, 1, 'SFT must override the REST API turbo shift default');
  assert.equal(submissions[0].dcw_enabled, false, 'Turbo correction must stay off for SFT');
  const decoded = spawnSync(bin, ['-v', 'error', '-i', result.path, '-f', 'f32le', '-ac', '1', 'pipe:1'], { maxBuffer: 20 * 1024 * 1024 });
  assert.equal(decoded.status, 0);
  const rms = (a, b) => { let sum = 0, n = 0; for (let i = a * 48000; i < b * 48000; i++) { const v = decoded.stdout.readFloatLE(i * 4); sum += v * v; n++; } return Math.sqrt(sum / n); };
  assert.ok(rms(7, 9) < rms(3, 5) * .4, 'Narration must duck the music');
  assert.ok(rms(0, .1) < rms(3, 5) * .2, 'Opening must fade in');

  const cloudCalls = [];
  const cloud = createSmartMusic({ userData: dir, media,
    fetchImpl: async () => { throw Error('Cloud generation must not contact ACE-Step or Ollama'); },
    elevenLabs: { connection: () => ({ connected: true }), generateMusic: async request => {
      cloudCalls.push(request); fs.copyFileSync(source, request.outputPath);
      return { songId: 'song-1', requestId: 'request-1' };
    } },
  });
  const cloudResult = await cloud.generate({ jobId: 'cloud', timeline: input, plan: normalizePlan(raw, input), provider: 'elevenlabs', projectPath: path.join(dir, 'test.json'), duckNarration: true });
  assert.equal(cloudCalls.length, 1); assert.equal(cloudCalls[0].durationMs, 40000);
  assert.equal(cloudCalls[0].modelId, 'music_v2_5');
  assert.ok(cloudCalls[0].signal instanceof AbortSignal);
  assert.equal(cloudResult.generation.engine, 'ElevenLabs Music');
  assert.equal(cloudResult.generation.cues[0].songId, 'song-1');
  assert.ok(Math.abs((await media.probe(cloudResult.path)).durationSeconds - 40) < .001);
  const disconnected = createSmartMusic({ userData: dir, media, elevenLabs: { connection: () => ({ connected: false }) } });
  await assert.rejects(disconnected.generate({ jobId: 'no-key', provider: 'elevenlabs' }), /Connect ElevenLabs/);
});
