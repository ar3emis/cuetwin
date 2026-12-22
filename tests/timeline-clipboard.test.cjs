const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');
const { buildSync } = require('esbuild');

const bundled = buildSync({
  entryPoints: [path.join(__dirname, '../src/store/projectStore.ts')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  write: false,
});
const compiled = new Module(path.join(__dirname, 'timeline-clipboard-store.cjs'), module);
compiled.filename = path.join(__dirname, 'timeline-clipboard-store.cjs');
compiled._compile(bundled.outputFiles[0].text, compiled.filename);
const { useProjectStore: store } = compiled.exports;

const clip = (id, kind, start, duration, extra = {}) => ({
  id,
  kind,
  startFrame: start,
  durationFrames: duration,
  trackId: kind === 'audio' ? 'a' : 'v',
  trimBefore: 0,
  volume: 1,
  name: id,
  ...extra,
});

function setup(clips, extra = {}) {
  store.setState({
    clips,
    tracks: [
      { id: 'v', name: 'V1', kind: 'video', locked: false, muted: false },
      { id: 'a', name: 'A1', kind: 'audio', locked: false, muted: false },
    ],
    selectedClipId: null,
    selectedClipIds: [],
    clipClipboard: [],
    transitions: [],
    relink: true,
    magnet: false,
    zoom: 1,
    playhead: 500,
    past: [],
    future: [],
    ...extra,
  });
}

test('copy video pulls linked audio; paste at playhead keeps pair and offsets', () => {
  setup([
    clip('v1', 'video', 100, 200, { linkId: 'av' }),
    clip('a1', 'audio', 100, 200, { linkId: 'av' }),
    clip('other', 'video', 400, 50),
  ], { selectedClipIds: ['v1'], selectedClipId: 'v1', playhead: 500 });

  store.getState().copySelected();
  assert.equal(store.getState().clipClipboard.length, 2);
  assert.ok(store.getState().clipClipboard.some((c) => c.kind === 'audio'));

  const beforeOther = store.getState().clips.find((c) => c.id === 'other').startFrame;
  store.getState().pasteClipboard();
  const s = store.getState();
  assert.equal(s.clips.length, 5);
  assert.equal(beforeOther, 400);
  const pasted = s.clips.filter((c) => c.id !== 'v1' && c.id !== 'a1' && c.id !== 'other');
  assert.equal(pasted.length, 2);
  const pv = pasted.find((c) => c.kind === 'video');
  const pa = pasted.find((c) => c.kind === 'audio');
  assert.equal(pv.startFrame, 500);
  assert.equal(pa.startFrame, 500);
  assert.ok(pv.linkId && pv.linkId === pa.linkId);
  assert.notEqual(pv.linkId, 'av');
  assert.deepEqual(new Set(s.selectedClipIds).size, 2);
});

test('copy audio alone does not pull linked video', () => {
  setup([
    clip('v1', 'video', 100, 200, { linkId: 'av' }),
    clip('a1', 'audio', 100, 200, { linkId: 'av' }),
  ], { selectedClipIds: ['a1'], selectedClipId: 'a1' });
  store.getState().copySelected();
  assert.equal(store.getState().clipClipboard.length, 1);
  assert.equal(store.getState().clipClipboard[0].kind, 'audio');
});

test('cut removes selection but leaves linked video when cutting audio', () => {
  setup([
    clip('v1', 'video', 100, 200, { linkId: 'av' }),
    clip('a1', 'audio', 100, 200, { linkId: 'av' }),
  ], { selectedClipIds: ['a1'], selectedClipId: 'a1' });
  store.getState().cutSelected();
  const s = store.getState();
  assert.equal(s.clipClipboard.length, 1);
  assert.ok(s.clips.some((c) => c.id === 'v1'));
  assert.ok(!s.clips.some((c) => c.id === 'a1'));
  const video = s.clips.find((c) => c.id === 'v1');
  assert.equal(video.linkId, undefined);
});

test('multi-select copy/paste preserves relative spacing and does not flip others', () => {
  setup([
    clip('1', 'video', 0, 10),
    clip('2', 'video', 10, 10),
    clip('3', 'video', 20, 10),
    clip('4', 'video', 30, 10),
  ], { selectedClipIds: ['2', '4'], selectedClipId: '4', playhead: 100, magnet: false });
  const beforeOrder = store.getState().clips.slice().sort((a,b)=>a.startFrame-b.startFrame).map(c=>c.id);
  store.getState().copySelected();
  assert.equal(store.getState().clipClipboard.length, 2);
  store.getState().pasteClipboard();
  const after = store.getState().clips;
  const originals = after.filter((c) => ['1','2','3','4'].includes(c.id));
  assert.deepEqual(
    originals.slice().sort((a,b)=>a.startFrame-b.startFrame||a.id.localeCompare(b.id)).map(c=>c.id),
    beforeOrder,
  );
  for (const id of ['1','2','3','4']) {
    assert.equal(after.find((c) => c.id === id).startFrame, {1:0,2:10,3:20,4:30}[id]);
  }
  const pasted = after.filter((c) => !['1','2','3','4'].includes(c.id)).sort((a,b)=>a.startFrame-b.startFrame);
  assert.equal(pasted.length, 2);
  assert.equal(pasted[0].startFrame, 100);
  assert.equal(pasted[1].startFrame, 120);
});

test('paste into another section keeps each channel (lanes, not track ids) and creates missing ones', () => {
  const tracks = [
    { id: 's-v3', name: 'V3', kind: 'video', locked: false, muted: false },
    { id: 's-v2', name: 'V2', kind: 'video', locked: false, muted: false },
    { id: 's-v1', name: 'V1', kind: 'video', locked: false, muted: false },
    { id: 's-a1', name: 'A1', kind: 'audio', locked: false, muted: false },
  ];
  setup([
    clip('base', 'video', 0, 100, { trackId: 's-v1' }),
    clip('over', 'video', 30, 60, { trackId: 's-v2' }),
    clip('title', 'video', 40, 30, { trackId: 's-v3' }),
    clip('vo', 'audio', 0, 150, { trackId: 's-a1' }),
  ], { tracks, selectedClipIds: ['base', 'over', 'title', 'vo'], selectedClipId: 'base', playhead: 0, magnet: true });
  store.getState().copySelected();
  // The destination section: its own track ids, only V1 and A1.
  store.setState({
    tracks: [
      { id: 'd-v1', name: 'V1', kind: 'video', locked: false, muted: false },
      { id: 'd-a1', name: 'A1', kind: 'audio', locked: false, muted: false },
    ],
    clips: [],
    playhead: 0,
  });
  store.getState().pasteClipboard();
  const s = store.getState();
  const nameOf = (c) => s.tracks.find((t) => t.id === c.trackId).name;
  const byStart = (start, dur) => s.clips.find((c) => c.startFrame === start && c.durationFrames === dur);
  assert.equal(nameOf(byStart(0, 100)), 'V1');
  assert.equal(nameOf(byStart(30, 60)), 'V2');
  assert.equal(nameOf(byStart(40, 30)), 'V3');
  assert.equal(nameOf(byStart(0, 150)), 'A1');
  for (const t of s.tracks) {
    const row = s.clips.filter((c) => c.trackId === t.id).sort((a, b) => a.startFrame - b.startFrame);
    row.forEach((c, i) => i && assert.ok(c.startFrame >= row[i - 1].startFrame + row[i - 1].durationFrames, `overlap on ${t.name}`));
  }
});

test('paste maps video to video track and audio to audio track', () => {
  setup([
    clip('v1', 'video', 0, 40),
    clip('a1', 'audio', 0, 40),
  ], { selectedClipIds: ['v1', 'a1'], selectedClipId: 'v1', playhead: 200 });
  store.getState().copySelected();
  store.getState().pasteClipboard();
  const pasted = store.getState().clips.filter((c) => c.id !== 'v1' && c.id !== 'a1');
  const pv = pasted.find((c) => c.kind === 'video');
  const pa = pasted.find((c) => c.kind === 'audio');
  assert.equal(store.getState().tracks.find((t) => t.id === pv.trackId).kind, 'video');
  assert.equal(store.getState().tracks.find((t) => t.id === pa.trackId).kind, 'audio');
});
