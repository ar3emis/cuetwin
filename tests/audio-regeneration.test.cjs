const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const { buildSync, transformSync } = require('esbuild');

function load(file, stubs = {}, globals = {}) {
  const built = buildSync({ entryPoints: [file], bundle: true, platform: 'node', format: 'cjs', write: false,
    external: Object.keys(stubs).map(name => `*/${name}`) });
  const mod = { exports: {} };
  vm.runInNewContext(built.outputFiles[0].text, { module: mod, exports: mod.exports,
    require: spec => stubs[path.basename(spec)] || require(spec), console, ...globals });
  return mod.exports;
}
const generation = load('src/media/voiceGeneration.ts');
const clip = id => ({ id, kind: 'audio', assetId: id, src: `file:///D:/${id}.wav`,
  trackId: 'a', startFrame: 120, trimBefore: 30, durationFrames: 60, volume: 1 });
const stateOf = clips => ({ clips, assets: clips.map(c => ({ id: c.id, path: `D:/${c.id}.wav`, durationFrames: 300 })), settings: { fps: 30 },
  updateClip(id, patch) { this.clips = this.clips.map(c => c.id === id ? { ...c, ...patch } : c); },
  updateAsset(id, patch) { this.assets = this.assets.map(a => a.id === id ? { ...a, ...patch } : a); } });
function saveScript(state, id, script) {
  const current = state.clips.find(c => c.id === id);
  state.updateClip(id, { voiceGeneration: generation.buildVoiceGeneration({ script, voiceId: 'voice',
    scriptSource: 'typed', scriptWindow: generation.clipSourceWindow(current, state.assets, 30) }) });
}

function regenerateHandler(state, { text = '', boundId = null, detect } = {}) {
  const source = fs.readFileSync('src/components/VoiceCloneTab.tsx', 'utf8');
  const block = source.slice(source.indexOf('  const requestRegenerateSelected = async'), source.indexOf('  const detectOneScript'));
  const queued = [], notices = [];
  const handler = vm.runInNewContext(transformSync(`${block}\nrequestRegenerateSelected`, { loader: 'ts' }).code, {
    clips: state.clips, selectedClipIds: state.clips.map(c => c.id), selectedClip: state.clips[0],
    text, boundClipRef: { current: boundId }, useProjectStore: { getState: () => state },
    persistClipScript: (id, script) => saveScript(state, id, script),
    clipScriptNeedsDetect: generation.clipScriptNeedsDetect, scriptForClipEditor: generation.scriptForClipEditor,
    runAutoDetectScript: detect, enqueueTake: (id, script) => { queued.push({ id, script }); return true; },
    toast: message => notices.push(message),
  });
  return { handler, queued, notices };
}

test('regenerate submits the edited text while another selected take keeps its own script', async () => {
  const state = stateOf([clip('one'), clip('two')]);
  saveScript(state, 'two', 'Second clip only.');
  const { handler, queued } = regenerateHandler(state, { text: 'Corrected first line.', boundId: 'one',
    detect: () => { throw new Error('Typed scripts must not wait for detection'); } });
  await handler();
  assert.deepEqual(queued, [{ id: 'one', script: 'Corrected first line.' }, { id: 'two', script: 'Second clip only.' }]);
});

test('regenerate waits for a missing cut transcript and then enqueues that clip', async () => {
  const state = stateOf([clip('cut')]);
  let finish;
  const { handler, queued } = regenerateHandler(state, { detect: () => new Promise(resolve => {
    finish = () => { saveScript(state, 'cut', 'Words in this cut.'); resolve('ok'); };
  }) });
  const work = handler();
  assert.equal(queued.length, 0);
  finish();
  await work;
  assert.deepEqual(queued, [{ id: 'cut', script: 'Words in this cut.' }]);
});

test('failed cut detection gives a visible error instead of silent regeneration', async () => {
  const state = stateOf([clip('cut')]);
  const { handler, queued, notices } = regenerateHandler(state, { detect: async () => 'error' });
  await handler();
  assert.equal(queued.length, 0);
  assert.match(notices[0], /Could not read/);
});

test('late automatic detection preserves a script typed during transcription', async () => {
  const state = stateOf([clip('cut')]);
  const events = [];
  let finish;
  const api = load('src/media/autoDetectVoiceScript.ts', {
    projectStore: { useProjectStore: { getState: () => state } },
    voiceLibrary: { SELECTED_VOICE_KEY: 'voice' },
  }, {
    CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init.detail; } },
    localStorage: { getItem: () => 'voice' },
    window: { dispatchEvent: event => events.push(event.detail), cuetwin: {
      transcribeMedia: () => new Promise(resolve => { finish = () => resolve({ ok: true, text: 'Old detected words.' }); }),
    } },
  });
  const work = api.runAutoDetectScript('cut');
  saveScript(state, 'cut', 'My corrected words.');
  finish();
  assert.equal(await work, 'skipped');
  assert.equal(state.clips[0].voiceGeneration.script, 'My corrected words.');
  assert.equal(events.at(-1).phase, 'skipped');
});

test('replacement collision checks use the target current position, not the job old position', () => {
  const source = fs.readFileSync('electron/voiceJobs.cjs', 'utf8');
  const body = source.slice(source.indexOf('function applyTakeToTimeline('), source.indexOf('async function saveChunkWav('));
  let n = 0;
  const apply = vm.runInNewContext(`${body}\napplyTakeToTimeline`, {
    crypto: { randomUUID: () => `new-${++n}` },
    ensureAudioTrack: tracks => ({ tracks, track: tracks[0] }),
    buildVoiceGeneration: () => ({ script: 'Replacement.', scriptScope: 'clip' }),
    fileUrl: p => p, spansOverlap: (a, d, b, e) => a < b + e && b < a + d,
  });
  const data = { settings: { fps: 30 }, tracks: [{ id: 'a', kind: 'audio', name: 'A1' }, { id: 'a2', kind: 'audio', name: 'A2' }],
    assets: [], clips: [{ ...clip('target'), startFrame: 300 }, { ...clip('block'), startFrame: 300 }] };
  const placed = apply(data, { replaceClipId: 'target', startFrame: 0, trackId: 'a', fps: 30 }, 'take.wav', 2);
  assert.equal(placed.clip.startFrame, 300);
  assert.equal(placed.clip.trackId, 'a2');
  assert.equal(data.clips.find(c => c.id === 'block').startFrame, 300);
});

test('live regeneration follows a moved take and keeps streamed lines together', () => {
  const source = fs.readFileSync('src/media/voiceJobBridge.ts', 'utf8');
  const block = source.slice(source.indexOf('function applyPlacedTake('), source.indexOf('/**\n * Voice jobs currently running'));
  const state = stateOf([{ ...clip('target'), startFrame: 500, trackId: 'a2', volume: 0.6 }]);
  Object.assign(state, { selectedClipId: 'target', selectedClipIds: ['target'], activeSequenceId: 'main', sequences: [],
    commit() {}, appendClips(incoming) { this.clips.push(...incoming); return incoming; },
    setSelectedClip(id) { this.selectedClipId = id; this.selectedClipIds = [id]; } });
  const apply = vm.runInNewContext(transformSync(`${block}\napplyPlacedTake`, { loader: 'ts' }).code, {
    useProjectStore: { getState: () => state, setState: patch => Object.assign(state, typeof patch === 'function' ? patch(state) : patch) },
    openProjectPath: () => 'project.json', appliedClipIds: new Set(), committedJobs: new Set(), replacementAnchors: new Map(),
    stopVoicePreviews() {}, toast() {}, scheduleAutoDetectScript() {},
  });
  const job = { id: 'job', projectPath: 'project.json', sequenceId: 'main', replaceClipId: 'target' };
  for (const [index, startFrame] of [120, 180].entries()) {
    apply({ ...job, placed: { clip: { ...clip(`line-${index}`), startFrame },
      asset: { id: `line-${index}`, name: 'Voice line' }, durationSeconds: 2 } });
  }
  assert.deepEqual(state.clips.map(c => c.startFrame), [500, 560]);
  assert.deepEqual(state.clips.map(c => c.trackId), ['a2', 'a2']);
  assert.deepEqual(state.clips.map(c => c.volume), [0.6, 0.6]);
});
