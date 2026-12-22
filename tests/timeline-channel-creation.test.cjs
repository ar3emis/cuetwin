const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { transformSync } = require('esbuild');
const source = fs.readFileSync('src/components/Timeline.tsx', 'utf8');
const block = (from, to) => source.slice(source.indexOf(from), source.indexOf(to));
const compile = (code, context) => vm.runInNewContext(transformSync(code, { loader: 'ts' }).code, context);

function harness(kind = 'audio', options = {}) {
  const origin = { id: 'origin', name: kind === 'audio' ? 'A1' : 'V1', kind };
  const tracks = [origin]; // React keeps this stale until the next render.
  const target = { id: 'take', kind, trackId: 'origin', startFrame: 100, durationFrames: 100, trimBefore: 20 };
  const clips = [target, ...(options.clips || [])];
  const live = { tracks, clips, sequences: [], clearTimelineDragPreview() {},
    removeEmptyTrack(id) { if (!this.clips.some(c => c.trackId === id)) this.tracks = this.tracks.filter(t => t.id !== id); } };
  const clipRef = { current: null }, mediaRef = { current: null }, owned = { current: new Set() };
  let creates = 0, moves = 0;
  const frames = []; // pending animation frames; the page runs one per paint
  const context = {
    useProjectStore: { getState: () => live }, tracks, clips,
    clipDragCreatedTrackRef: clipRef, mediaDropCreatedTrackRef: mediaRef, gestureCreatedTrackIdsRef: owned,
    createStackedTrack: edgeKind => {
      const id = `created-${++creates}`;
      live.tracks = [...live.tracks, { id, kind: edgeKind }];
      return id;
    },
    scrollRef: { current: { scrollLeft: 0, dataset: {}, querySelectorAll: () => [{ dataset: { trackId: 'origin' },
      getBoundingClientRect: () => ({ top: 0, bottom: 40, height: 40 }) }] } },
    drag: { clipId: 'take', mode: 'move', armed: true, trackId: 'origin', originX: 0, originY: 20,
      originStart: 100, originDur: 100, originTrim: 20, originOut: 200, originScrollLeft: 0, ...options.drag },
    pendingDragMoveRef: { current: null }, dragMoveRafRef: { current: null },
    processDragMoveRef: { current: () => {} }, dragRowCacheRef: { current: null }, lastResizeStepRef: { current: null }, requestAnimationFrame: cb => { frames.push(cb); return frames.length; }, cancelAnimationFrame() { frames.length = 0; },
    get dragRef() { return { current: this.drag }; },
    transitionDrag: null, scrubbing: false, marquee: null, pxPerFrame: 1, CLIP_MOVE_THRESHOLD_PX: 5,
    updateEdgeScrollFromClientX() {}, setDrag() {}, commit() {}, beginClipMoveDrag() {},
    moveClip: (id, start, trackId) => { moves++; live.clips = live.clips.map(c => c.id === id ? { ...c, startFrame: start, trackId } : c); },
    clipSourceLengthFrames: () => 500, assets: [], sequences: [], magnet: false, trackMagnet: () => false,
    resizeClip() {}, updateClip() {}, setPlayhead() {}, clipPreviewFrameForTrim: () => 100,
    endGesture() {}, setMarquee() {}, setScrubbing() {}, setScrubbingFlag() {},
  };
  const helpers = compile(block('  const createGestureTrack =', '  const [drag, setDragState]')
    + '\n({createGestureTrack, releaseGestureTracks})', context);
  Object.assign(context, helpers);
  const pointerMove = compile(block('  const processPointerMove =', '  /** Hit-test the rubber band') + '\nonPointerMove', context);
  // Each pointer event gets its own paint, as it would at one event per frame.
  const move = (event) => { pointerMove(event); while (frames.length) frames.shift()(); };
  const media = compile(block('  const resolveMediaDropTrackId =', '  // Capture media-bin asset ids') + '\nresolveMediaDropTrackId', context);
  const reset = compile(block('  const resetGestureState =', "  useEffect(() => {\n    window.addEventListener('pointerup'") + '\nresetGestureState', context);
  return { live, context, move, media, reset, helpers, clipRef, mediaRef, owned, creates: () => creates, moves: () => moves };
}

test('500 pointer moves before a React render create only one audio channel', () => {
  const h = harness();
  for (let i = 0; i < 500; i++) h.move({ clientX: i, clientY: 140, buttons: 1 });
  assert.equal(h.creates(), 1);
  assert.equal(h.live.tracks.length, 2);
  assert.equal(h.live.clips[0].trackId, 'created-1');
  h.move({ clientX: 999, clientY: 140, buttons: 0 });
  assert.equal(h.moves(), 500, 'late pointer events after release do nothing');
});

test('500 media dragovers before a React render reuse their first channel', () => {
  const h = harness();
  for (let i = 0; i < 500; i++) assert.equal(h.media('audio', undefined, 140), 'created-1');
  assert.equal(h.creates(), 1);
  h.reset();
  assert.equal(h.live.tracks.length, 1, 'cancel removes the unused placeholder');
  assert.equal(h.mediaRef.current, null);
});

test('dropping 84 audio assets creates one shared channel, not 84 channels', () => {
  const h = harness();
  const assetsNow = Array.from({ length: 84 }, (_, i) => ({ id: `asset-${i}`, kind: 'audio' }));
  Object.assign(h.context, {
    assetsNow, ids: assetsNow.map(a => a.id), nextFrame: 100, placed: [], dropTrack: undefined,
    e: { clientY: 140 }, resolveMediaDropTrackId: h.media,
    addClipFromAsset: (assetId, start, trackId) => {
      const clip = { id: assetId, kind: 'audio', trackId, startFrame: 100, durationFrames: 20 };
      h.live.clips = [...h.live.clips, clip];
      return clip;
    },
  });
  compile(block('            for (const assetId of ids)', '            if (placed.length)'), h.context);
  assert.equal(h.creates(), 1);
  assert.equal(h.context.placed.length, 84);
  assert.equal(h.live.clips.filter(c => c.trackId === 'created-1').length, 84);
  h.reset();
  assert.equal(h.live.tracks.length, 2, 'successful drop keeps its occupied channel');
});

test('reset preserves an occupied drag channel', () => {
  const h = harness();
  h.move({ clientX: 0, clientY: 140, buttons: 1 });
  h.reset();
  assert.equal(h.live.tracks.length, 2);
  assert.equal(h.clipRef.current, null);
  assert.equal(h.owned.current.size, 0);
});

test('reset never deletes a pre-existing empty channel reused by the gesture', () => {
  const h = harness();
  h.live.tracks.push({ id: 'existing-empty', kind: 'audio' });
  h.context.createStackedTrack = () => 'existing-empty';
  assert.equal(h.helpers.createGestureTrack('audio'), 'existing-empty');
  h.reset();
  assert.equal(h.live.tracks.length, 2);
});

test('left expansion before React renders creates only one video spill channel', () => {
  const h = harness('video', { drag: { mode: 'resize', side: 'start', originX: 200 }, clips: [
    { id: 'prev', trackId: 'origin', startFrame: 0, durationFrames: 100 },
    { id: 'next', trackId: 'origin', startFrame: 200, durationFrames: 100 },
  ] });
  for (let i = 0; i < 500; i++) h.move({ clientX: 180, clientY: 20, buttons: 1 });
  assert.equal(h.creates(), 1);
  h.reset();
  assert.equal(h.live.tracks.length, 1);
});
