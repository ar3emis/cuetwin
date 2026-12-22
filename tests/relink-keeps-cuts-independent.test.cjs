// Relinking several cuts to one re-rendered file must not weld them into a link
// group. Before this, every clip relinked to the same asset took that asset's
// link key: with Linked selection on, selecting or dragging one cut moved all
// of them, and replace_picture_range refused the whole block ("Range must
// contain exactly the named complete unlinked video clips").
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
const { useProjectStore: store, idsInLinkedGroup, planPictureEdit } = loadSrc(
  `export { useProjectStore, idsInLinkedGroup } from './src/store/projectStore';
   export { planPictureEdit } from './src/ai/pictureEdit';`, 'relink-keeps-cuts-independent-lib.cjs');

const video = (id, frames = 6000) => ({ id, name: `${id}.mp4`, kind: 'video', path: `C:/media/${id}.mp4`, url: `file:///C:/media/${id}.mp4`, durationFrames: frames, hasAudio: false, probed: true });
const audio = (id, frames = 6000) => ({ id, name: `${id}.wav`, kind: 'audio', path: `C:/media/${id}.wav`, url: `file:///C:/media/${id}.wav`, durationFrames: frames, hasAudio: true, probed: true });
const cut = (id, assetId, startFrame, extra = {}) => ({ id, name: id, kind: 'video', assetId, trackId: 'v1', startFrame, durationFrames: 100, trimBefore: startFrame, volume: 0, ...extra });

function reset(clips, assets) {
  store.setState({
    settings: { ...store.getState().settings, fps: 60 }, assets, clips, transitions: [], dividers: [], past: [], future: [], playhead: 0, relink: true,
    tracks: [{ id: 'v1', name: 'V1', kind: 'video', locked: false, muted: false }, { id: 'a1', name: 'A1', kind: 'audio', locked: false, muted: false }],
  });
}

test('three cuts relinked to one new take stay three separate clips', () => {
  reset([cut('c1', 'old', 0), cut('c2', 'old', 100), cut('c3', 'old', 200)], [video('old'), video('retake')]);
  for (const id of ['c1', 'c2', 'c3']) assert.ok(store.getState().relinkClip(id, 'retake'));
  const clips = store.getState().clips;
  assert.deepEqual(clips.map((c) => c.assetId), ['retake', 'retake', 'retake']);
  for (const c of clips) {
    assert.deepEqual([...idsInLinkedGroup(c, clips, true)], [c.id], `${c.id} must not drag the other cuts with it`);
  }
  const shared = clips.filter((c) => c.linkId).map((c) => c.linkId);
  assert.equal(new Set(shared).size, shared.length, 'no two cuts share a link id');
});

test('a relinked picture still pairs with the soundtrack of the same file', () => {
  reset([cut('pic', 'old', 0), { id: 'snd', name: 'snd', kind: 'audio', assetId: 'retake', trackId: 'a1', startFrame: 0, durationFrames: 100, trimBefore: 0, volume: 1, linkId: 'link-retake' }],
    [video('old'), video('retake'), audio('retakeAudio')]);
  store.getState().relinkClip('pic', 'retake');
  const clips = store.getState().clips;
  const pic = clips.find((c) => c.id === 'pic');
  assert.equal(pic.linkId, 'link-retake', 'the key is free among pictures, so the pair forms');
  assert.deepEqual([...idsInLinkedGroup(pic, clips, true)].sort(), ['pic', 'snd']);
});

test('relinking an audio clip never joins the other takes of that file', () => {
  const line = (id, startFrame) => ({ id, name: id, kind: 'audio', assetId: 'old', trackId: 'a1', startFrame, durationFrames: 100, trimBefore: 0, volume: 1 });
  reset([line('l1', 0), line('l2', 200)], [audio('old'), audio('levelled')]);
  store.getState().relinkClip('l1', 'levelled');
  store.getState().relinkClip('l2', 'levelled');
  const clips = store.getState().clips;
  for (const c of clips) assert.deepEqual([...idsInLinkedGroup(c, clips, true)], [c.id]);
});

test('replace_picture_range accepts a block whose clips are only linked to each other', () => {
  const linked = { linkId: 'link-retake' };
  reset([cut('c1', 'retake', 0, linked), cut('c2', 'retake', 100, linked), cut('c3', 'retake', 200, linked), cut('after', 'old', 300)], [video('old'), video('retake'), video('fresh')]);
  const args = { track_id: 'v1', start_frame: 0, end_frame: 300, clip_ids: ['c1', 'c2', 'c3'], ripple: true, dry_run: true,
    shots: [{ name: 'new', asset_id: 'fresh', source_in_seconds: 0, source_out_seconds: 2, duration_frames: 120 }] };
  const plan = planPictureEdit(store.getState(), args);
  assert.equal(plan.delta, -180);
  assert.deepEqual(plan.removedIds.sort(), ['c1', 'c2', 'c3']);
});

test('replace_picture_range still refuses a clip whose linked partner would be left behind', () => {
  reset([cut('c1', 'retake', 0, { linkId: 'link-retake' }), cut('c2', 'retake', 100, { linkId: 'link-retake' }),
    { id: 'snd', name: 'snd', kind: 'audio', assetId: 'retake', trackId: 'a1', startFrame: 0, durationFrames: 100, trimBefore: 0, volume: 1, linkId: 'link-retake' }],
    [video('retake'), video('fresh')]);
  const args = { track_id: 'v1', start_frame: 0, end_frame: 200, clip_ids: ['c1', 'c2'], ripple: true, dry_run: true,
    shots: [{ name: 'new', asset_id: 'fresh', source_in_seconds: 0, source_out_seconds: 2, duration_frames: 120 }] };
  assert.throws(() => planPictureEdit(store.getState(), args), /unlinked video clips/);
});
