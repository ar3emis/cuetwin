/**
 * Relink: speeding a shot up pulls the takes after it left with picture timing.
 *
 * When that timing would overlap a take already on the same A lane, the moved
 * take spills onto a free A channel (spawn one if needed) instead of sliding
 * or flipping on the busy row. These run the real store: set a speed, then
 * look at where every take ended up.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { buildSync } = require('esbuild');

global.window = global;
global.document = { createElement: () => ({ getContext: () => null }), addEventListener() {}, removeEventListener() {}, body: {} };
global.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };

const out = buildSync({
  stdin: { contents: "export { useProjectStore } from './src/store/projectStore';", resolveDir: process.cwd() },
  bundle: true, write: false, platform: 'node', format: 'cjs',
});
const m = { exports: {} };
new Function('module', 'exports', 'require', out.outputFiles[0].text)(m, m.exports, require);
const { useProjectStore } = m.exports;

const FPS = 30;
const asset = (id, frames) => ({
  id, name: id, kind: 'video', path: `${id}.mp4`, url: `${id}.mp4`, durationFrames: frames, hasAudio: false,
});
const shot = (id, start, frames) => ({
  id, assetId: `m-${id}`, kind: 'video', trackId: 'v1', name: id,
  startFrame: start, durationFrames: frames, trimBefore: 0, volume: 1, playbackRate: 1, src: `${id}.mp4`,
});
const take = (id, start, frames) => ({
  id, assetId: `a-${id}`, kind: 'audio', trackId: 'a1', name: id,
  startFrame: start, durationFrames: frames, trimBefore: 0, volume: 1, playbackRate: 1, src: `${id}.wav`,
});

/** Three shots of 120 frames, each with its own take underneath. */
function setUp({ leadInFrames = 0, takeFrames = 50 } = {}) {
  const clips = [
    shot('S1', 0, 120), shot('S2', 120, 120), shot('S3', 240, 120),
    take('T1', 5, takeFrames),
    // The take for shot 2 starts slightly before its cut - a J-cut, or just a
    // nudge. This is the one that used to be left behind.
    take('T2', 120 - leadInFrames, takeFrames),
    take('T3', 245, takeFrames),
  ];
  useProjectStore.setState({
    clips,
    assets: [
      asset('m-S1', 600), asset('m-S2', 600), asset('m-S3', 600),
      { ...asset('a-T1', 600), kind: 'audio' },
      { ...asset('a-T2', 600), kind: 'audio' },
      { ...asset('a-T3', 600), kind: 'audio' },
    ],
    tracks: [
      { id: 'v1', name: 'V1', kind: 'video' },
      { id: 'a1', name: 'A1', kind: 'audio' },
    ],
    transitions: [], dividers: [], sequences: [], past: [], future: [],
    magnet: true, relink: true,
    settings: { ...useProjectStore.getState().settings, fps: FPS },
  });
}

const rowsOf = () => {
  const s = useProjectStore.getState();
  return {
    audioTracks: s.tracks.filter((t) => t.kind === 'audio').length,
    takes: s.clips.filter((c) => c.kind === 'audio')
      .map((c) => ({ id: c.id, track: c.trackId, start: c.startFrame }))
      .sort((a, b) => a.start - b.start),
  };
};

test('speeding a shot up pulls the later takes left, all on one row', () => {
  setUp({ leadInFrames: 3 });
  const store = useProjectStore.getState();
  // Shot 2 at 2x: 120 frames of picture becomes 60, so everything after it
  // moves 60 frames earlier.
  store.setClipsSpeed(['S2'], 2);

  const after = rowsOf();
  assert.equal(after.audioTracks, 1, `no take may be moved to a new row: ${JSON.stringify(after.takes)}`);
  assert.ok(after.takes.every((t) => t.track === 'a1'), JSON.stringify(after.takes));

  const by = Object.fromEntries(after.takes.map((t) => [t.id, t.start]));
  assert.equal(by.T1, 5, 'the take before the edit does not move');
  assert.equal(by.T2, 117, 'the take that leads into shot 2 stays with shot 2');
  assert.equal(by.T3, 245 - 60, 'the take after it follows the picture');
});

test('a take too long for the shrunken shot spills onto a free A channel', () => {
  // 100-frame takes under a shot that becomes 60 frames cannot all keep their
  // sync on one A lane. Keep Relink timing and spill the colliding take.
  setUp({ leadInFrames: 3, takeFrames: 100 });
  useProjectStore.getState().setClipsSpeed(['S2'], 2);
  const after = rowsOf();
  const by = Object.fromEntries(after.takes.map((t) => [t.id, t]));
  assert.equal(by.T2.start, 117, 'the take that leads into shot 2 keeps its place');
  assert.equal(by.T3.start, 185, 'T3 keeps Relink picture timing (245 - 60)');
  assert.equal(by.T2.track, 'a1');
  assert.notEqual(by.T3.track, by.T2.track, 'overlap spills T3 onto a free A channel');
  assert.ok(after.audioTracks >= 2, `expected a spill row: ${JSON.stringify(after.takes)}`);
});

test('takes never overlap on the same A channel after following', () => {
  setUp({ leadInFrames: 3 });
  useProjectStore.getState().setClipsSpeed(['S2'], 4);
  const clips = useProjectStore.getState().clips.filter((c) => c.kind === 'audio');
  for (const a of clips) {
    for (const b of clips) {
      if (a.id >= b.id || a.trackId !== b.trackId) continue;
      const overlap = a.startFrame < b.startFrame + b.durationFrames
        && a.startFrame + a.durationFrames > b.startFrame;
      assert.equal(overlap, false, `same-channel overlap: ${a.id}/${b.id}`);
    }
  }
  const by = Object.fromEntries(rowsOf().takes.map((t) => [t.id, t.start]));
  assert.equal(by.T3, 245 - 90, 'T3 keeps Relink timing after 4x shrink');
});

test('slowing a shot down pushes the later takes right, still on one row', () => {
  setUp();
  useProjectStore.getState().setClipsSpeed(['S2'], 0.5);
  const after = rowsOf();
  assert.equal(after.audioTracks, 1, JSON.stringify(after.takes));
  const by = Object.fromEntries(after.takes.map((t) => [t.id, t.start]));
  assert.equal(by.T1, 5, 'nothing before the edit moves');
  assert.ok(by.T3 > 245, 'the take after the edit follows the longer shot');
});

test('with relink off, nothing follows and nothing is re-rowed', () => {
  setUp({ leadInFrames: 3 });
  useProjectStore.setState({ relink: false });
  useProjectStore.getState().setClipsSpeed(['S2'], 2);
  const after = rowsOf();
  assert.equal(after.audioTracks, 1);
  assert.deepEqual(
    Object.fromEntries(after.takes.map((t) => [t.id, t.start])),
    { T1: 5, T2: 117, T3: 245 },
  );
});
