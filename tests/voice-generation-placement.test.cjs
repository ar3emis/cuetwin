const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const Module = require('node:module');
const path = require('node:path');
const { transformSync, buildSync } = require('esbuild');

const bundled = buildSync({ entryPoints: ['src/media/voicePlacement.ts'], bundle: true,
  platform: 'node', format: 'cjs', write: false });
const compiled = new Module(path.join(__dirname, 'voice-placement.cjs'), module);
compiled.filename = path.join(__dirname, 'voice-placement.cjs');
compiled._compile(bundled.outputFiles[0].text, compiled.filename);
const { captureVoiceDestination, setVoiceProjectTargetCapture } = compiled.exports;

const source = fs.readFileSync('src/ai/tools.ts', 'utf8');
const body = source.slice(source.indexOf('export async function synthesizeVoiceFromScript('),
  source.indexOf('async function generateVoiceTool(')).replace(/^export /, '');
const persist = source.slice(source.indexOf('async function persistGeneratedWav('), source.indexOf('function voiceProgressLine('));
const app = fs.readFileSync('src/App.tsx', 'utf8');
const registerStart = app.indexOf('  useEffect(() => setVoiceProjectTargetCapture(');
const register = app.slice(registerStart, app.indexOf('  }), []);', registerStart) + '  }), []);'.length);
const selectTab = app.slice(app.indexOf('  const onSelectProjectTab ='), app.indexOf('  const onReorderProjectTabs ='));
const assistant = fs.readFileSync('src/components/AIAssistant.tsx', 'utf8');
const approve = assistant.slice(assistant.indexOf('  const approveScriptDraft ='), assistant.indexOf('  const cancelScriptDraft ='));

function setup({ playhead = 300, stream = false, fpsAfterWarmup = 30, onPhase = () => {},
  finalVerification = false, rejectFinal = false, takeSeconds = 2 } = {}) {
  let finishWarmup;
  const audio = { id: 'audio', name: 'A1', kind: 'audio', locked: false, muted: false };
  const sequence = id => ({ id, name: id, role: 'timeline', clips: [], tracks: [audio], transitions: [] });
  const state = {
    playhead, settings: { fps: 30 }, clips: [], assets: [],
    tracks: [audio], selectedClipIds: [], selectedClipId: null,
    activeSequenceId: 'section-a', sequences: [sequence('section-a'), sequence('section-b')],
    magnet: false, relink: false,
    commit() {},
  };
  const store = { getState: () => state,
    setState: patch => Object.assign(state, typeof patch === 'function' ? patch(state) : patch) };
  const clone = value => JSON.parse(JSON.stringify(value));
  const projects = { current: [
    { id: 'a', path: 'D:/Project A/project.cuetwin.json', snapshot: clone(state) },
    { id: 'b', path: 'D:/Project B/project.cuetwin.json', snapshot: { ...clone(state), settings: { fps: 60 } } },
  ] };
  const active = { current: 'a' };
  const saves = [], recordings = [], manifests = [];
  // Run the App's real tab adapter so parked snapshots and background saves are covered.
  vm.runInNewContext(transformSync(register, { loader: 'tsx' }).code, {
    useEffect: fn => fn(), setVoiceProjectTargetCapture, projectTabsRef: projects,
    activeTabIdRef: active, useProjectStore: store,
    commitProjectTabs: next => { projects.current = next; },
    saveSnapshotTo: async (path, snapshot) => { saves.push({ path, snapshot }); return { ok: true }; },
    toast: message => { throw new Error(message); },
  });
  const harness = {
    state, recordings, manifests, saves,
    project: id => id === active.current ? state : projects.current.find(tab => tab.id === id).snapshot,
    switchProject(id) {
      projects.current.find(tab => tab.id === active.current).snapshot = clone(state);
      Object.assign(state, clone(projects.current.find(tab => tab.id === id).snapshot));
      active.current = id;
    },
    switchSequence(id) {
      state.sequences = state.sequences.map(seq => seq.id === state.activeSequenceId
        ? { ...seq, clips: state.clips, tracks: state.tracks } : seq);
      const next = state.sequences.find(seq => seq.id === id);
      Object.assign(state, { activeSequenceId: id, clips: next.clips, tracks: next.tracks });
    },
    async beginTabRead(id) {
      let finishRead, didStart, didHydrate;
      const started = new Promise(resolve => { didStart = resolve; });
      const hydrated = new Promise(resolve => { didHydrate = resolve; });
      const open = vm.runInNewContext(transformSync(`${selectTab}\nonSelectProjectTab`, { loader: 'tsx' }).code, {
        activeTabIdRef: active, projectTabsRef: projects,
        flushAutosave: async () => {}, claimFromAutomation: async () => false,
        settleWithin: work => work,
        releaseSectionEditor: async () => {},
        loadTabSnapshot: clone, readProjectFromDisk: async () => null,
        snapshotClipCount: snapshot => snapshot.clips.length, isProjectSnapshot: () => true,
        commitProjectTabs: next => { projects.current = next; },
        captureProjectTab: () => { projects.current.find(tab => tab.id === active.current).snapshot = clone(state); },
        activateProjectTab: id => { active.current = id; },
        hydrateOpenProject: snapshot => { Object.assign(state, clone(snapshot)); didHydrate(); },
        markProjectClean() {}, reattachInflightPlaceholders() {}, reconcileRecordingsFromDisk() {},
        window: { cuetwin: { openRecentProject: () => new Promise(resolve => {
          const stale = clone(projects.current.find(tab => tab.id === id).snapshot);
          finishRead = () => resolve({ ok: true, project: stale });
          didStart();
        }) } },
      });
      open(id);
      await started;
      return async () => { finishRead(); await hydrated; };
    },
  };
  let nextId = 0;
  const run = vm.runInNewContext(transformSync(`${persist}\n${body}\nsynthesizeVoiceFromScript`, { loader: 'ts' }).code, {
    useProjectStore: store, captureVoiceDestination,
    localStorage: { getItem: () => 'sameek' },
    SELECTED_VOICE_KEY: 'voice',
    waitForVoiceReady: () => new Promise(resolve => {
      finishWarmup = () => {
        state.playhead = 1200;
        state.settings.fps = fpsAfterWarmup;
        onPhase('warmup', harness);
        resolve({ ok: true, voiceId: 'sameek', library: {
          voices: [{ id: 'sameek', name: 'Sameek', engine: 'qwen3', ready: true }],
        } });
      };
    }),
    qualityTable: () => ({ accurate: { candidates: 1, chunkRetries: 3 } }),
    VOICE_DEFAULTS: { pauseMs: 300 }, uuid: () => `id-${++nextId}`,
    chunkScriptsForTake: () => stream ? ['First line.', 'Second line.'] : ['Only line.'],
    startGeneration: async () => {
      state.playhead = 1800;
      onPhase('start', harness);
      return { job: 'job', chunks: stream ? 2 : 1,
        ...(finalVerification !== null ? { require_final_verification: finalVerification } : {}) };
    },
    waitForJob: async (_id, update) => {
      if (stream) {
        state.playhead = 2400;
        await update({ chunks_done: 1, chunks_total: 2, gaps_ms: [200] });
        state.playhead = 3600;
        onPhase('between-chunks', harness);
        await update({ chunks_done: 2, chunks_total: 2, gaps_ms: [200] });
        if (rejectFinal) throw new Error('Speech needs review: final words missing.');
        return { chunks_done: 2, chunks_total: 2, gaps_ms: [200], file: 'joined.wav' };
      }
      state.playhead = 3600;
      return { chunks_done: 0, chunks_total: 1, file: 'joined.wav' };
    },
    shouldStreamVoiceChunks: () => stream,
    fetchChunkAsBase64: async () => 'chunk-audio', fetchAudioAsBase64: async () => 'final-audio',
    wavSecondsFromBase64: () => takeSeconds,
    buildVoiceGeneration: meta => meta,
    saveVoiceScriptManifest: async (asset, clip) => {
      manifests.push({ asset: clone(asset), clip: clip && clone(clip) });
      onPhase('manifest', harness);
    },
    nextVoiceChunkStartFrame: (end, pause, fps, gap) => end + Math.round((gap ?? pause) * fps / 1000),
    placedVoiceResult: ok => ({ ok }), voiceProgressLine() {},
    wait: async () => {}, Error, DOMException, window: { cuetwin: {
      finishVoiceGeneration: async () => {},
      saveRecording: async payload => {
        recordings.push(payload);
        state.playhead += 30;
        onPhase('download', harness);
        return { ok: true, path: `${payload.projectPath}/voiceover/take-${recordings.length}.wav`,
          url: `file:///take-${recordings.length}.wav`, name: 'take', durationSeconds: 2 };
      },
    } },
  });
  return { ...harness, run: args => run({ text: 'Only line.', ...args }, () => {}),
    finishWarmup: () => finishWarmup() };
}

test('new speech keeps the request playhead through warmup, generation and download', async () => {
  const t = setup();
  const work = t.run();
  t.finishWarmup();
  assert.equal((await work).ok, true);
  assert.equal(t.state.clips[0].startFrame, 300);
  assert.ok(t.state.playhead > 300, 'The user moved the playhead while waiting');
});

test('speech started at zero stays at zero after the playhead moves', async () => {
  const t = setup({ playhead: 0 });
  const work = t.run();
  t.finishWarmup();
  assert.equal((await work).ok, true);
  assert.equal(t.state.clips[0].startFrame, 0);
});

test('streamed lines remain consecutive at the original request position', async () => {
  const t = setup({ stream: true });
  const work = t.run();
  t.finishWarmup();
  assert.equal((await work).ok, true);
  assert.deepEqual(t.state.clips.map(clip => clip.startFrame), [300, 366]);
});

for (const finalVerification of [true, null]) {
  test(`checked speech uses the final processed WAV when verification capability is ${finalVerification}`, async () => {
    const t = setup({ stream: true, finalVerification, onPhase: (phase, h) => {
      if (phase === 'between-chunks') {
        assert.equal(h.state.clips.length, 0, 'Unverified chunks must not reach the timeline');
        assert.equal(h.recordings.length, 0, 'Do not save provisional chunks as delivered takes');
      }
    } });
    const work = t.run();
    t.finishWarmup();
    assert.equal((await work).ok, true);
    assert.equal(t.recordings.length, 1);
    assert.equal(t.recordings[0].dataBase64, 'final-audio');
    assert.equal(t.state.clips[0].voiceGeneration.script, 'First line. Second line.');
    assert.equal(t.manifests[0].clip.voiceGeneration.script, 'First line. Second line.');
  });
}

test('a failed final speech check preserves the original narration', async () => {
  const t = setup({ stream: true, finalVerification: true, rejectFinal: true });
  const original = { id: 'original', kind: 'audio', trackId: 'audio', startFrame: 300, durationFrames: 180 };
  t.state.clips.push(original);
  const work = t.run({ replaceClipIds: ['original'] });
  t.finishWarmup();
  const result = await work;
  assert.equal(result.ok, false);
  assert.match(result.error, /final words missing/);
  assert.deepEqual(t.state.clips, [original]);
  assert.equal(t.recordings.length, 0);
});

test('generated speech includes its last fractional frame of source audio', async () => {
  const t = setup({ takeSeconds: 2.01 });
  const work = t.run();
  t.finishWarmup();
  assert.equal((await work).ok, true);
  assert.equal(t.state.clips[0].durationFrames, 61);
  assert.ok(t.state.clips[0].durationFrames / 30 >= 2.01);
});

test('an explicit speech position still overrides the request playhead', async () => {
  const t = setup();
  const work = t.run({ start_seconds: 25 });
  t.finishWarmup();
  assert.equal((await work).ok, true);
  assert.equal(t.state.clips[0].startFrame, 750);
});

test('a frame-rate change during warmup preserves the requested time in seconds', async () => {
  const t = setup({ fpsAfterWarmup: 60 });
  const work = t.run();
  t.finishWarmup();
  assert.equal((await work).ok, true);
  assert.equal(t.state.clips[0].startFrame / 60, 10);
});

for (const phase of ['warmup', 'start', 'download', 'manifest', 'between-chunks']) {
  test(`streaming stays in the approved section after a switch during ${phase}`, async () => {
    const t = setup({ stream: true, onPhase: (current, h) => {
      if (current === phase) h.switchSequence('section-b');
    } });
    const work = t.run();
    t.finishWarmup();
    assert.equal((await work).ok, true);
    assert.equal(t.state.activeSequenceId, 'section-b');
    assert.equal(t.state.clips.length, 0);
    assert.deepEqual(t.state.sequences.find(seq => seq.id === 'section-a').clips.map(clip => clip.startFrame), [300, 366]);
  });

  test(`streaming stays in the approved project after a switch during ${phase}`, async () => {
    const t = setup({ stream: true, onPhase: (current, h) => {
      if (current === phase && h.state.settings.fps !== 60) h.switchProject('b');
    } });
    const work = t.run();
    t.finishWarmup();
    assert.equal((await work).ok, true);
    assert.equal(t.state.settings.fps, 60, 'Other project uses a different rate');
    assert.equal(t.state.clips.length, 0);
    assert.equal(t.state.assets.length, 0);
    assert.deepEqual(t.project('a').clips.map(clip => clip.startFrame), [300, 366]);
    assert.ok(t.recordings.every(item => item.projectPath === 'D:/Project A/project.cuetwin.json'));
    assert.ok(t.saves.length && t.saves.every(item => item.path === 'D:/Project A/project.cuetwin.json'));
    assert.deepEqual(t.project('a').clips.map(clip => clip.voiceGeneration.script), ['First line.', 'Second line.']);
    assert.deepEqual(t.manifests.map(item => item.clip.voiceGeneration.script), ['First line.', 'Second line.']);
  });
}

test('returning to the original project between chunks preserves both takes and unrelated edits', async () => {
  const t = setup({ stream: true, onPhase: (phase, h) => {
    if (phase === 'warmup') h.switchProject('b');
    if (phase === 'between-chunks') {
      h.switchProject('a');
      h.state.clips = [...h.state.clips, { id: 'user-edit', kind: 'audio', trackId: 'audio', startFrame: 1000, durationFrames: 20 }];
      h.state.selectedClipId = 'user-edit';
      h.state.selectedClipIds = ['user-edit'];
    }
  } });
  const work = t.run();
  t.finishWarmup();
  assert.equal((await work).ok, true);
  assert.equal(t.state.clips.length, 3);
  assert.equal(t.state.selectedClipId, 'user-edit');
  assert.deepEqual(t.state.clips.filter(clip => clip.id !== 'user-edit').map(clip => clip.startFrame), [300, 366]);
});

test('library-only speech stays in its original project without adding timeline clips', async () => {
  const t = setup({ onPhase: (phase, h) => { if (phase === 'warmup') h.switchProject('b'); } });
  const work = t.run({ add_to_timeline: false });
  t.finishWarmup();
  assert.equal((await work).ok, true);
  assert.equal(t.project('a').assets.length, 1);
  assert.equal(t.project('a').clips.length, 0);
  assert.equal(t.project('b').assets.length, 0);
});

test('occupied or locked audio lanes spill tracks without changing the approved time', async () => {
  const t = setup();
  t.state.tracks[0].locked = true;
  t.state.clips.push({ id: 'existing', kind: 'audio', trackId: 'audio', startFrame: 300, durationFrames: 90 });
  const work = t.run();
  t.finishWarmup();
  assert.equal((await work).ok, true);
  const added = t.state.clips.find(clip => clip.id !== 'existing');
  assert.equal(added.startFrame, 300);
  assert.notEqual(added.trackId, 'audio');
});

test('generation never redirects into the active section if the original section was deleted', async () => {
  const t = setup({ onPhase: (phase, h) => {
    if (phase === 'warmup') {
      h.switchSequence('section-b');
      h.state.sequences = h.state.sequences.filter(seq => seq.id !== 'section-a');
    }
  } });
  const work = t.run();
  t.finishWarmup();
  const result = await work;
  assert.equal(result.ok, false);
  assert.match(result.error, /original speech timeline or section was removed/);
  assert.equal(t.state.clips.length, 0);
});

test('Approve uses the approval playhead even when the draft carries an older timestamp', async () => {
  const t = setup();
  const message = { id: 'draft', kind: 'script_draft', meta: {
    status: 'pending', script: 'Only line.', startSeconds: 99,
  } };
  const handler = vm.runInNewContext(transformSync(`${approve}\napproveScriptDraft`, { loader: 'tsx' }).code, {
    canUseMessageProject: () => true,
    useChatStore: { getState: () => ({ aiMessages: [message] }) },
    recordApprovedRewrite() {},
    speakScript: (text, opts) => t.run({ text, start_seconds: opts.startSeconds }),
  });
  const work = handler(message);
  t.finishWarmup();
  await work;
  assert.equal(t.state.clips[0].startFrame, 300);
});

test('chunks arriving while the original project tab loads survive its stale disk read', async () => {
  const t = setup({ stream: true });
  const work = t.run();
  t.switchProject('b');
  const finishRead = await t.beginTabRead('a');
  t.finishWarmup();
  assert.equal((await work).ok, true);
  await finishRead();
  assert.deepEqual(t.state.clips.map(clip => clip.startFrame), [300, 366]);
  assert.equal(t.project('b').clips.length, 0);
  assert.equal(t.project('b').assets.length, 0);
});

test('speech added to a parked section extends its holder on Main', async () => {
  const t = setup({ stream: true, onPhase: (phase, h) => {
    if (phase === 'warmup') h.switchSequence('section-b');
  } });
  t.state.sequences[1].clips = [{ id: 'holder', kind: 'compound', sequenceId: 'section-a',
    startFrame: 0, durationFrames: 30, trimBefore: 0, trackId: 'video' }];
  const work = t.run();
  t.finishWarmup();
  assert.equal((await work).ok, true);
  assert.equal(t.state.clips[0].id, 'holder');
  assert.equal(t.state.clips[0].durationFrames, 426);
});
