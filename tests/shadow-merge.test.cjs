// Headless editing of a timeline of the OPEN project that the user is not
// viewing: a hidden editor works on a copy and hands the timeline back to the
// editor window, which merges it (src/ai/shadowHost.ts). These tests drive the
// editor window's side against the real store.
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');
const { buildSync } = require('esbuild');

function loadSrc(contents, name) {
  const out = buildSync({ stdin: { contents, resolveDir: path.join(__dirname, '..') }, bundle: true, platform: 'node', format: 'cjs', write: false });
  const mod = new Module(path.join(__dirname, name), module);
  mod.filename = path.join(__dirname, name);
  mod._compile(out.outputFiles[0].text, mod.filename);
  return mod.exports;
}
const lib = loadSrc(`export { useProjectStore, parkedSequenceHistory, resetSequenceHistoryForTests } from './src/store/projectStore';
  export { createSectionHost } from './src/ai/shadowHost';
  export { applySectionContent, sequenceContentKey, assetPatch } from './src/ai/shadowMerge';`, 'shadow-merge-lib.cjs');
const { useProjectStore: store, parkedSequenceHistory, resetSequenceHistoryForTests, createSectionHost, applySectionContent, sequenceContentKey, assetPatch } = lib;

const PROJECT = 'G:/Video Files/CueTwin/Hyper3D/Hyper3D.cuetwin.json';
const TRACKS = [
  { id: 'v1', name: 'V1', kind: 'video', locked: false, muted: false },
  { id: 'a1', name: 'A1', kind: 'audio', locked: false, muted: false },
  { id: 'a2', name: 'A2', kind: 'audio', locked: false, muted: false },
];
const clip = (id, trackId, startFrame, durationFrames, extra = {}) => ({ id, name: id, kind: trackId.startsWith('a') ? 'audio' : 'video', trackId, startFrame, durationFrames, trimBefore: 0, volume: 1, ...extra });
const holder = (id, sequenceId, startFrame, durationFrames) => clip(id, 'v1', startFrame, durationFrames, { kind: 'compound', sequenceId });
const asset = (id, extra = {}) => ({ id, name: `${id}.mp4`, kind: 'video', path: `C:/media/${id}.mp4`, url: `file:///C:/media/${id}.mp4`, durationFrames: 300, thumbColor: '#123456', probed: true, ...extra });
const starts = clips => Object.fromEntries(clips.map(c => [c.id, [c.startFrame, c.durationFrames]]));

/** Main is open: [a0][section S][b][section X] on V1, narration under b, a music bed under everything. */
function openProject({ active = 'main' } = {}) {
  resetSequenceHistoryForTests();
  const mainClips = [
    clip('a0', 'v1', 0, 100),
    holder('hS', 'S', 100, 100),
    clip('b', 'v1', 200, 60),
    holder('hX', 'X', 260, 60),
    clip('n', 'a1', 200, 100),
    clip('m', 'a2', 0, 400),
  ];
  const sClips = [clip('s1', 'v1', 0, 100)];
  const xClips = [clip('x1', 'v1', 0, 60)];
  const live = active === 'main' ? mainClips : active === 'X' ? xClips : sClips;
  store.setState({
    settings: { ...store.getState().settings, fps: 30 },
    assets: [asset('src1', { thumbnailUrl: 'data:image/png;base64,AAAA' }), asset('src2')],
    mediaFolders: [],
    tracks: TRACKS, clips: live, transitions: [], dividers: [],
    sequences: [
      { id: 'main', name: 'Main', role: 'timeline', tracks: TRACKS, clips: active === 'main' ? [] : mainClips, transitions: [], dividers: [] },
      { id: 'S', name: 'Hyper3D WorldGen', role: 'section', parentSequenceId: 'main', tracks: TRACKS, clips: active === 'S' ? [] : sClips, transitions: [], dividers: [], view: { playhead: 42, zoom: 1 } },
      { id: 'X', name: 'Outro', role: 'section', parentSequenceId: 'main', tracks: TRACKS, clips: active === 'X' ? [] : xClips, transitions: [], dividers: [] },
    ],
    activeSequenceId: active,
    past: [], future: [], lastHistoryLabel: null,
    selectedClipId: null, selectedClipIds: [],
    playhead: 137, zoom: 2.5, isPlaying: false,
    // Off so the only thing that moves clips is the merge under test.
    magnet: false, relink: true,
    clipMovePreview: null, scrubbing: false,
  });
}

function makeHost(overrides = {}) {
  const log = { saves: 0, notices: [], released: [], added: [] };
  const host = createSectionHost({
    path: () => PROJECT,
    save: async () => { log.saves++; return { ok: true }; },
    notify: message => log.notices.push(message),
    release: async projectPath => { log.released.push(projectPath); },
    onAssetsAdded: assets => log.added.push(...assets.map(a => a.id)),
    settle: async () => {},
    ...overrides,
  }, store);
  return { host, log };
}

/** What the hidden editor would send back: the section with a second clip, 150 frames longer. */
const longerS = () => ({ tracks: TRACKS, clips: [clip('s1', 'v1', 0, 100), clip('s2', 'v1', 100, 150, { assetId: 'take1' })], transitions: [], dividers: [] });

test('merging an edited section leaves the timeline the user is viewing, and their undo steps, alone', async () => {
  openProject();
  // The user has an undo step and a redo step on Main, and a selection.
  store.getState().commit('Rename b');
  store.getState().updateClip('b', { name: 'b renamed' });
  store.getState().commit('Rename a0');
  store.getState().updateClip('a0', { name: 'a0 renamed' });
  store.getState().undo();
  store.setState({ selectedClipId: 'b', selectedClipIds: ['b'], playhead: 137 });
  const before = store.getState();
  assert.deepEqual([before.past.map(e => e.label), before.future.map(e => e.label)], [['Rename b'], ['Rename a0']]);

  const { host, log } = makeHost();
  const synced = host.methods.shadowSync({ projectPath: PROJECT, sequenceId: 'S', have: null });
  assert.equal(synced.ok, true);
  assert.equal(synced.mode, 'hard');
  // The hidden editor gets the whole project, minus what only a UI needs.
  assert.equal(synced.snapshot.activeSequenceId, 'main');
  assert.equal(synced.snapshot.sequences.find(s => s.id === 'main').clips.length, 6, 'the open timeline is parked into the copy');
  assert.equal(synced.snapshot.assets.find(a => a.id === 'src1').thumbnailUrl, undefined);
  assert.equal(store.getState().assets.find(a => a.id === 'src1').thumbnailUrl, 'data:image/png;base64,AAAA');
  assert.equal(host.methods.shadowBegin({ projectPath: PROJECT, sequenceId: 'S', id: 'job-1', name: 'generate_voice' }).ok, true);
  assert.deepEqual(host.held(), { sequenceId: 'S', busy: true });

  const merged = await host.methods.shadowMerge({
    projectPath: PROJECT, sequenceId: 'S', baseKey: synced.baseKey, label: 'External AI: generate voice',
    content: longerS(), assets: [asset('take1', { kind: 'audio' })], assetPatches: { src2: { durationFrames: 450 } },
  });
  host.methods.shadowEnd({ id: 'job-1' });
  assert.equal(merged.ok, true);
  assert.equal(merged.saved, true);
  assert.equal(log.saves, 1, 'saved through the editor window');
  assert.deepEqual(log.added, ['take1']);

  const s = store.getState();
  // What the user is looking at.
  assert.equal(s.activeSequenceId, 'main');
  assert.equal(s.playhead, 137);
  assert.equal(s.zoom, 2.5);
  assert.equal(s.selectedClipId, 'b');
  assert.deepEqual(s.selectedClipIds, ['b']);
  assert.equal(s.isPlaying, false);
  assert.deepEqual([s.past.map(e => e.label), s.future.map(e => e.label)], [['Rename b'], ['Rename a0']], 'no step added, redo kept');
  // The section and its media arrived.
  assert.deepEqual(s.sequences.find(q => q.id === 'S').clips.map(c => c.id), ['s1', 's2']);
  assert.deepEqual(s.sequences.find(q => q.id === 'S').view, { playhead: 42, zoom: 1 }, 'where the user left the section is kept');
  assert.deepEqual(s.assets.map(a => a.id), ['src1', 'src2', 'take1']);
  assert.equal(s.assets.find(a => a.id === 'src2').durationFrames, 450);
  assert.equal(s.assets.find(a => a.id === 'src1').thumbnailUrl, 'data:image/png;base64,AAAA');
  // Its holder on Main grew and everything after it moved along; the music
  // bed that spans the join stays where it is.
  assert.deepEqual(starts(s.clips), { a0: [0, 100], hS: [100, 250], b: [350, 60], hX: [410, 60], n: [350, 100], m: [0, 400] });
  assert.equal(s.clips.find(c => c.id === 'b').name, 'b renamed', 'the user\'s own edit is still there');

  // The step is on the section's own undo stack, and only concerns the section.
  const hist = parkedSequenceHistory('S');
  assert.deepEqual(hist.past.map(e => e.label), ['External AI: generate voice']);
  assert.deepEqual(hist.past[0].clips.map(c => c.id), ['s1']);
  assert.equal(hist.past[0].sequences, undefined);
  // A second read of the same state is "nothing new".
  assert.equal(host.methods.shadowSync({ projectPath: PROJECT, sequenceId: 'S', have: merged.baseKey }).fresh, true);

  // The user's own undo and redo on Main still do what they did, and neither
  // rolls the section back or drops the take it brought.
  store.getState().undo();
  let u = store.getState();
  assert.equal(u.clips.find(c => c.id === 'b').name, 'b');
  assert.deepEqual(u.sequences.find(q => q.id === 'S').clips.map(c => c.id), ['s1', 's2']);
  assert.deepEqual(starts(u.clips), { a0: [0, 100], hS: [100, 250], b: [350, 60], hX: [410, 60], n: [350, 100], m: [0, 400] });
  assert.ok(u.assets.some(a => a.id === 'take1'));
  store.getState().redo();
  store.getState().redo();
  u = store.getState();
  assert.equal(u.clips.find(c => c.id === 'a0').name, 'a0 renamed');
  assert.deepEqual(u.sequences.find(q => q.id === 'S').clips.map(c => c.id), ['s1', 's2']);
  assert.equal(u.clips.find(c => c.id === 'hS').durationFrames, 250);
  assert.ok(u.assets.some(a => a.id === 'take1'));
  host.dispose();
});

test('the section\'s own undo takes the automation step back without touching later work elsewhere', async () => {
  openProject();
  const { host } = makeHost();
  const synced = host.methods.shadowSync({ projectPath: PROJECT, sequenceId: 'S', have: null });
  await host.methods.shadowMerge({ projectPath: PROJECT, sequenceId: 'S', baseKey: synced.baseKey, label: 'External AI: add clip', content: longerS(), assets: [asset('take1', { kind: 'audio' })] });
  // Afterwards the user keeps working on Main...
  store.getState().commit('Rename b');
  store.getState().updateClip('b', { name: 'kept' });
  // ...then opens the section and undoes what automation did there.
  host.open('S');
  assert.equal(store.getState().activeSequenceId, 'S');
  assert.equal(store.getState().undoLabel(), 'External AI: add clip');
  store.getState().undo();
  assert.deepEqual(store.getState().clips.map(c => c.id), ['s1']);
  store.getState().switchSequence('main');
  const s = store.getState();
  assert.equal(s.clips.find(c => c.id === 'b').name, 'kept', 'Main keeps what the user did after the merge');
  assert.equal(s.clips.find(c => c.id === 'hS').durationFrames, 100, 'the holder follows the section back');
  host.dispose();
});

test('a merge is refused when the editor\'s copy of the section is no longer what the hidden editor started from', async () => {
  openProject();
  const { host, log } = makeHost();
  const synced = host.methods.shadowSync({ projectPath: PROJECT, sequenceId: 'S', have: null });
  // The user changed the section meanwhile (an undo, a re-time, a delete from the bin...).
  const userClips = [clip('s1', 'v1', 0, 80), clip('mine', 'v1', 80, 20)];
  store.setState({ sequences: store.getState().sequences.map(q => (q.id === 'S' ? { ...q, clips: userClips } : q)) });
  const refused = await host.methods.shadowMerge({ projectPath: PROJECT, sequenceId: 'S', baseKey: synced.baseKey, label: 'x', content: longerS(), assets: [asset('take1', { kind: 'audio' })] });
  assert.equal(refused.ok, false);
  assert.equal(refused.conflict, true);
  assert.match(refused.error, /Read state/);
  const s = store.getState();
  assert.equal(s.sequences.find(q => q.id === 'S').clips, userClips, 'the user\'s version is untouched');
  assert.equal(s.clips.find(c => c.id === 'hS').durationFrames, 100);
  assert.ok(s.assets.some(a => a.id === 'take1'), 'media the command made is kept in the library');
  assert.deepEqual(log.added, ['take1']);
  assert.equal(log.saves, 0);
  assert.equal(parkedSequenceHistory('S').past.length, 0);
  // The hidden editor then asks again and is given the user's version.
  const again = host.methods.shadowSync({ projectPath: PROJECT, sequenceId: 'S', have: synced.baseKey });
  assert.equal(again.mode, 'hard');
  assert.deepEqual(again.snapshot.sequences.find(q => q.id === 'S').clips.map(c => c.id), ['s1', 'mine']);

  // The same numbers at another frame rate are another edit.
  assert.notEqual(sequenceContentKey(longerS(), 30), sequenceContentKey(longerS(), 60));
  // Deleted section, or another project in the editor: nothing is applied.
  store.setState({ sequences: store.getState().sequences.filter(q => q.id !== 'S') });
  const deleted = await host.methods.shadowMerge({ projectPath: PROJECT, sequenceId: 'S', baseKey: again.baseKey, label: 'x', content: longerS() });
  assert.equal(deleted.gone, true);
  const { host: elsewhere } = makeHost({ path: () => 'C:/other/Other.cuetwin.json' });
  assert.equal((await elsewhere.methods.shadowMerge({ projectPath: PROJECT, sequenceId: 'X', baseKey: 'k', label: 'x', content: longerS() })).gone, true);
  assert.equal(elsewhere.methods.shadowSync({ projectPath: PROJECT, sequenceId: 'X', have: null }).gone, true);
  host.dispose(); elsewhere.dispose();
});

test('a user who opens the section while a command is running on it loses nothing', async () => {
  openProject();
  let finishRelease;
  const { host, log } = makeHost({ release: projectPath => { log.released.push(projectPath); return new Promise(resolve => { finishRelease = resolve; }); } });
  const synced = host.methods.shadowSync({ projectPath: PROJECT, sequenceId: 'S', have: null });
  host.methods.shadowBegin({ projectPath: PROJECT, sequenceId: 'S', id: 'job-1', name: 'generate_voice' });

  // The click on the section's tab: it does not open yet, and the hidden
  // editor is asked to finish and hand the section back.
  host.open('S');
  host.open('S');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(store.getState().activeSequenceId, 'main');
  assert.deepEqual(log.released, [PROJECT]);
  assert.equal(log.notices.length, 1);
  assert.match(log.notices[0], /Hyper3D WorldGen/);
  // No new command is let onto the section while it is being handed back.
  assert.equal(host.methods.shadowBegin({ projectPath: PROJECT, sequenceId: 'S', id: 'job-2', name: 'delete_clips' }).gone, true);
  // The user keeps working on Main meanwhile.
  store.getState().updateClip('a0', { name: 'while waiting' });

  // The running command finishes: its merge lands, main closes the hidden editor.
  const merged = await host.methods.shadowMerge({ projectPath: PROJECT, sequenceId: 'S', baseKey: synced.baseKey, label: 'External AI: generate voice', content: longerS(), assets: [asset('take1', { kind: 'audio' })] });
  assert.equal(merged.ok, true);
  host.methods.shadowEnd({ id: 'job-1' });
  finishRelease();
  await new Promise(resolve => setImmediate(resolve));

  const s = store.getState();
  assert.equal(s.activeSequenceId, 'S', 'the section opens once the step is in');
  assert.deepEqual(s.clips.map(c => c.id), ['s1', 's2'], 'with everything the command did');
  assert.equal(s.undoLabel(), 'External AI: generate voice');
  assert.equal(host.held(), null);
  assert.equal(s.sequences.find(q => q.id === 'main').clips.find(c => c.id === 'a0').name, 'while waiting', 'and what the user did meanwhile');
  host.dispose();
});

test('an idle section opens at once; one that became visible another way merges only if the user has not touched it', async () => {
  openProject();
  const { host, log } = makeHost();
  let synced = host.methods.shadowSync({ projectPath: PROJECT, sequenceId: 'S', have: null });
  host.open('S');
  assert.equal(store.getState().activeSequenceId, 'S');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(log.released, [PROJECT], 'the idle hidden editor is closed');
  assert.equal(host.held(), null);
  // Once it is the visible timeline it is no longer lent out.
  assert.equal(host.methods.shadowSync({ projectPath: PROJECT, sequenceId: 'S', have: synced.baseKey }).visible, true);

  // The section becomes visible without a click on it (the user deletes the
  // section they were in and lands here) while a command is still running.
  openProject();
  const second = makeHost();
  synced = second.host.methods.shadowSync({ projectPath: PROJECT, sequenceId: 'S', have: null });
  second.host.methods.shadowBegin({ projectPath: PROJECT, sequenceId: 'S', id: 'job-1', name: 'add_text_clip' });
  store.getState().switchSequence('S');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(second.log.released, [PROJECT]);
  store.setState({ selectedClipId: 's1', selectedClipIds: ['s1'] });
  const live = await second.host.methods.shadowMerge({ projectPath: PROJECT, sequenceId: 'S', baseKey: synced.baseKey, label: 'External AI: add text clip', content: { tracks: TRACKS, clips: [clip('s2', 'v1', 0, 250)], transitions: [], dividers: [] } });
  assert.equal(live.ok, true);
  let s = store.getState();
  assert.deepEqual(s.clips.map(c => c.id), ['s2'], 'untouched by the user: the result is shown');
  assert.equal(s.undoLabel(), 'External AI: add text clip', 'as an ordinary undo step on the timeline they are on');
  assert.equal(s.selectedClipId, null, 'a removed clip cannot stay selected');
  assert.equal(s.sequences.find(q => q.id === 'main').clips.find(c => c.id === 'hS').durationFrames, 250);
  second.host.dispose();

  // Same, but the user edited the section before the command finished.
  openProject();
  const third = makeHost();
  synced = third.host.methods.shadowSync({ projectPath: PROJECT, sequenceId: 'S', have: null });
  third.host.methods.shadowBegin({ projectPath: PROJECT, sequenceId: 'S', id: 'job-1', name: 'add_text_clip' });
  store.getState().switchSequence('S');
  store.getState().updateClip('s1', { durationFrames: 70 });
  const refused = await third.host.methods.shadowMerge({ projectPath: PROJECT, sequenceId: 'S', baseKey: synced.baseKey, label: 'x', content: longerS() });
  assert.equal(refused.conflict, true);
  s = store.getState();
  assert.deepEqual(starts(s.clips), { s1: [0, 70] }, 'the user\'s edit wins');
  third.host.dispose();
  host.dispose();
});

test('holders are resized on parked parents and through nested sections; a shorter section never pulls clips under one that spans the join', async () => {
  // The user is viewing Outro; Main is parked.
  openProject({ active: 'X' });
  const { host } = makeHost();
  const synced = host.methods.shadowSync({ projectPath: PROJECT, sequenceId: 'S', have: null });
  const merged = await host.methods.shadowMerge({ projectPath: PROJECT, sequenceId: 'S', baseKey: synced.baseKey, label: 'x', content: longerS() });
  assert.equal(merged.ok, true);
  let s = store.getState();
  assert.equal(s.activeSequenceId, 'X');
  assert.deepEqual(s.clips.map(c => c.id), ['x1'], 'the visible timeline is not involved');
  assert.deepEqual(starts(s.sequences.find(q => q.id === 'main').clips), { a0: [0, 100], hS: [100, 250], b: [350, 60], hX: [410, 60], n: [350, 100], m: [0, 400] });
  host.dispose();

  // Nested: inner sits in outer, outer sits on root. Lengthening inner
  // lengthens outer's holder on root as well.
  const view = {
    activeSequenceId: 'root', tracks: TRACKS, transitions: [], dividers: [],
    clips: [holder('hOuter', 'outer', 0, 100), clip('after', 'v1', 100, 50)],
    sequences: [
      { id: 'root', name: 'Main', tracks: TRACKS, clips: [], transitions: [], dividers: [] },
      { id: 'outer', name: 'Outer', tracks: TRACKS, clips: [holder('hInner', 'inner', 0, 60), clip('tail', 'v1', 60, 40)], transitions: [], dividers: [] },
      { id: 'inner', name: 'Inner', tracks: TRACKS, clips: [clip('i1', 'v1', 0, 60)], transitions: [], dividers: [] },
    ],
  };
  const grown = applySectionContent(view, 'inner', { tracks: TRACKS, clips: [clip('i1', 'v1', 0, 90)], transitions: [], dividers: [] });
  assert.deepEqual(starts(grown.sequences.find(q => q.id === 'outer').clips), { hInner: [0, 90], tail: [90, 40] });
  assert.deepEqual(starts(grown.clips), { hOuter: [0, 130], after: [130, 50] });
  assert.equal(view.clips[0].durationFrames, 100, 'inputs are not mutated');

  // Shrinking: the bed spans the old end of the holder, so the later clips
  // stay put rather than slide under it; without it they close up.
  const spanning = { ...view, clips: [holder('hOuter', 'outer', 0, 100), clip('after', 'v1', 100, 50), clip('bed', 'a1', 50, 200), clip('late', 'a1', 250, 10)] };
  const shorter = { tracks: TRACKS, clips: [clip('i1', 'v1', 0, 20)], transitions: [], dividers: [] };
  assert.deepEqual(starts(applySectionContent(spanning, 'inner', shorter).clips), { hOuter: [0, 60], after: [100, 50], bed: [50, 200], late: [250, 10] });
  assert.deepEqual(starts(applySectionContent(view, 'inner', shorter).clips), { hOuter: [0, 60], after: [60, 50] });
});

test('the hidden editor is told when its copy went stale, and how much of it', () => {
  openProject();
  const { host } = makeHost();
  const first = host.methods.shadowSync({ projectPath: PROJECT, sequenceId: 'S', have: null });
  assert.equal(host.methods.shadowSync({ projectPath: PROJECT, sequenceId: 'S', have: first.baseKey }).fresh, true);
  // Editing the visible timeline is none of the hidden editor's business.
  store.getState().updateClip('b', { name: 'b2' });
  store.setState({ playhead: 10, selectedClipId: 'b' });
  assert.equal(host.methods.shadowSync({ projectPath: PROJECT, sequenceId: 'S', have: first.baseKey }).fresh, true);
  // New media in the library is: it gets the project again, but keeps its own section.
  store.setState({ assets: [...store.getState().assets, asset('imported')] });
  const soft = host.methods.shadowSync({ projectPath: PROJECT, sequenceId: 'S', have: first.baseKey });
  assert.equal(soft.mode, 'soft');
  assert.ok(soft.snapshot.assets.some(a => a.id === 'imported'));
  assert.equal(host.methods.shadowSync({ projectPath: PROJECT, sequenceId: 'S', have: first.baseKey }).fresh, true);
  // After an undo of its own it asks for the rest of the project again.
  assert.equal(host.methods.shadowSync({ projectPath: PROJECT, sequenceId: 'S', have: first.baseKey, stale: true }).mode, 'soft');
  // A timeline that does not exist, or the one on screen, is not lent out.
  assert.equal(host.methods.shadowSync({ projectPath: PROJECT, sequenceId: 'nope', have: null }).missing, true);
  assert.equal(host.methods.shadowSync({ projectPath: PROJECT, sequenceId: 'main', have: null }).visible, true);
  // Only fields the hidden editor changed travel back for an existing asset.
  assert.deepEqual(assetPatch(asset('x'), asset('x', { durationFrames: 90, probed: true })), { durationFrames: 90 });
  assert.equal(assetPatch(asset('x'), asset('x')), null);
  host.dispose();
});

test('create_section and rename_sequence for the open project change it without moving the user', async () => {
  openProject();
  store.setState({ selectedClipId: 'b', selectedClipIds: ['b'] });
  const { host, log } = makeHost();
  const made = await host.methods.shadowCreateSection({ projectPath: PROJECT, name: 'Reception' });
  assert.equal(made.ok, true);
  assert.equal(made.name, 'Reception');
  let s = store.getState();
  assert.equal(s.activeSequenceId, 'main');
  assert.equal(s.playhead, 137);
  assert.deepEqual(s.selectedClipIds, ['b']);
  assert.ok(s.sequences.some(q => q.id === made.id && q.role === 'section' && q.parentSequenceId === 'main'));
  const added = s.clips.find(c => c.kind === 'compound' && c.sequenceId === made.id);
  assert.equal(added.startFrame, 400, 'its holder goes at the end of Main, not at the playhead');
  assert.equal(s.undoLabel(), 'Create section');
  assert.equal(log.saves, 1);
  // The new section can be lent out straight away.
  assert.equal(host.methods.shadowSync({ projectPath: PROJECT, sequenceId: made.id, have: null }).ok, true);

  assert.equal(host.methods.shadowRenameSequence({ projectPath: PROJECT, id: made.id, name: ' Lobby ' }).name, 'Lobby');
  s = store.getState();
  assert.equal(s.sequences.find(q => q.id === made.id).name, 'Lobby');
  assert.equal(s.clips.find(c => c.sequenceId === made.id).name, 'Lobby');
  assert.equal(host.methods.shadowRenameSequence({ projectPath: PROJECT, id: 'nope', name: 'x' }).ok, false);
  assert.equal(host.methods.shadowRenameSequence({ projectPath: PROJECT, id: made.id, name: '  ' }).ok, false);
  host.dispose();
});

test('a preview proxy finishing in the editor is not mistaken for the user editing the section', async () => {
  openProject();
  const original = 'file:///C:/media/src1.mp4';
  const proxy = 'file:///C:/proxies/src1-720p.mp4';
  // The section and Main both use src1.
  store.setState({
    clips: store.getState().clips.map(c => (c.id === 'a0' ? { ...c, assetId: 'src1', src: original } : c)),
    sequences: store.getState().sequences.map(q => (q.id === 'S' ? { ...q, clips: [clip('s1', 'v1', 0, 100, { assetId: 'src1', src: original })] } : q)),
  });
  const { host } = makeHost();
  const synced = host.methods.shadowSync({ projectPath: PROJECT, sequenceId: 'S', have: null });
  // The editor finishes a proxy: the store re-points every clip of that asset, in every timeline.
  store.getState().updateAsset('src1', { url: proxy });
  assert.equal(store.getState().sequences.find(q => q.id === 'S').clips[0].src, proxy);
  // The hidden editor keeps its own section and undo steps (soft), it is not reset (hard).
  const again = host.methods.shadowSync({ projectPath: PROJECT, sequenceId: 'S', have: synced.baseKey });
  assert.equal(again.mode, 'soft');
  assert.equal(again.baseKey, synced.baseKey);
  // Its command still merges - and although its clips carry the old address,
  // the section ends up on the proxy the editor made, new clips included.
  const content = { tracks: TRACKS, clips: [clip('s1', 'v1', 0, 100, { assetId: 'src1', src: original }), clip('s2', 'v1', 100, 50, { assetId: 'src1', src: original })], transitions: [], dividers: [] };
  const merged = await host.methods.shadowMerge({ projectPath: PROJECT, sequenceId: 'S', baseKey: synced.baseKey, label: 'External AI: add media', content });
  assert.equal(merged.ok, true);
  assert.deepEqual(store.getState().sequences.find(q => q.id === 'S').clips.map(c => c.src), [proxy, proxy]);
  assert.equal(host.methods.shadowSync({ projectPath: PROJECT, sequenceId: 'S', have: merged.baseKey }).fresh, true);

  // Where the hidden editor re-pointed an asset itself, every timeline follows.
  const relevelled = 'file:///C:/media/src1-levelled.wav';
  const repointed = await host.methods.shadowMerge({ projectPath: PROJECT, sequenceId: 'S', baseKey: merged.baseKey, label: 'x', content, assetPatches: { src1: { url: relevelled } } });
  assert.equal(repointed.ok, true);
  const s = store.getState();
  assert.equal(s.assets.find(a => a.id === 'src1').url, relevelled);
  assert.equal(s.clips.find(c => c.id === 'a0').src, relevelled, 'on the timeline the user is viewing');
  assert.deepEqual(s.sequences.find(q => q.id === 'S').clips.map(c => c.src), [relevelled, relevelled]);
  host.dispose();
});

test('a command that only added media leaves the section and its undo and redo alone', async () => {
  openProject();
  // The user has an undo and a redo step parked on the section.
  store.getState().switchSequence('S');
  store.getState().commit('Trim s1');
  store.getState().updateClip('s1', { durationFrames: 90 });
  store.getState().commit('Trim s1 again');
  store.getState().updateClip('s1', { durationFrames: 80 });
  store.getState().undo();
  store.getState().switchSequence('main');
  const before = parkedSequenceHistory('S');
  assert.deepEqual([before.past.length, before.future.length], [1, 1]);

  const { host, log } = makeHost();
  const synced = host.methods.shadowSync({ projectPath: PROJECT, sequenceId: 'S', have: null });
  const sClips = store.getState().sequences.find(q => q.id === 'S').clips;
  // import_media: the timeline comes back exactly as it was sent.
  const merged = await host.methods.shadowMerge({
    projectPath: PROJECT, sequenceId: 'S', baseKey: synced.baseKey, label: 'External AI: import media',
    content: { tracks: TRACKS, clips: JSON.parse(JSON.stringify(sClips)), transitions: [], dividers: [] },
    assets: [asset('imported')],
  });
  assert.equal(merged.ok, true);
  assert.equal(merged.baseKey, synced.baseKey);
  assert.deepEqual(log.added, ['imported']);
  const s = store.getState();
  assert.ok(s.assets.some(a => a.id === 'imported'));
  assert.equal(s.sequences.find(q => q.id === 'S').clips, sClips, 'the section is not replaced');
  const after = parkedSequenceHistory('S');
  assert.deepEqual([after.past.length, after.future.length], [1, 1], 'no empty undo step, redo kept');
  // The user's undo on the section does not take the imported media away.
  store.getState().switchSequence('S');
  store.getState().undo();
  assert.ok(store.getState().assets.some(a => a.id === 'imported'));
  host.dispose();
});

test('a new section goes under the timeline the client works in, a waiting tab switch says why, and holders are checked when a command ends', async () => {
  openProject();
  // A second top-level timeline with its own section; the user is on Main.
  store.setState({ sequences: [...store.getState().sequences,
    { id: 'tutorial', name: 'Tutorial', role: 'timeline', tracks: TRACKS, clips: [clip('t0', 'v1', 0, 50), holder('hT', 'T1', 50, 30)], transitions: [], dividers: [] },
    { id: 'T1', name: 'Tutorial part 1', role: 'section', parentSequenceId: 'tutorial', tracks: TRACKS, clips: [clip('p1', 'v1', 0, 30)], transitions: [], dividers: [] },
  ] });
  const { host, log } = makeHost();
  const mainClips = store.getState().clips;
  const made = await host.methods.shadowCreateSection({ projectPath: PROJECT, name: 'Part 2', anchorSequenceId: 'T1' });
  let s = store.getState();
  assert.equal(s.sequences.find(q => q.id === made.id).parentSequenceId, 'tutorial');
  assert.deepEqual(starts(s.sequences.find(q => q.id === 'tutorial').clips.filter(c => c.sequenceId === made.id)), { [s.sequences.find(q => q.id === 'tutorial').clips.find(c => c.sequenceId === made.id).id]: [80, 150] });
  assert.equal(s.clips, mainClips, 'the timeline the user is viewing gets no holder for it');
  assert.equal(s.activeSequenceId, 'main');

  // Leaving the project while a command is changing a section: the wait is explained.
  const synced = host.methods.shadowSync({ projectPath: PROJECT, sequenceId: 'S', have: null });
  await host.release();
  assert.equal(log.notices.length, 0, 'nothing running: nothing to say');
  host.methods.shadowSync({ projectPath: PROJECT, sequenceId: 'S', have: synced.baseKey });
  host.methods.shadowBegin({ projectPath: PROJECT, sequenceId: 'S', id: 'job-1', name: 'generate_voice' });
  await host.release();
  assert.equal(log.notices.length, 1);
  assert.match(log.notices[0], /Finishing an external AI edit in \*\*Hyper3D WorldGen\*\*/);

  // A take the editor itself put into the section during a command (cloud
  // voice) lengthens it without a merge; its holder is brought in step when
  // the command ends.
  host.methods.shadowSync({ projectPath: PROJECT, sequenceId: 'S', have: null });
  host.methods.shadowBegin({ projectPath: PROJECT, sequenceId: 'S', id: 'job-2', name: 'generate_voice' });
  store.setState({ sequences: store.getState().sequences.map(q => (q.id === 'S' ? { ...q, clips: [...q.clips, clip('take', 'a1', 100, 150)] } : q)) });
  assert.equal(store.getState().clips.find(c => c.id === 'hS').durationFrames, 100);
  host.methods.shadowEnd({ id: 'job-2' });
  s = store.getState();
  assert.equal(s.clips.find(c => c.id === 'hS').durationFrames, 250);
  assert.equal(s.clips.find(c => c.id === 'b').startFrame, 350);
  // With nothing out of step it changes nothing at all.
  const settled = store.getState();
  host.methods.shadowEnd({});
  assert.equal(store.getState(), settled);
  host.dispose();
});
