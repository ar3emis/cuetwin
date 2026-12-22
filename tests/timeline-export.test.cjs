const { test } = require('node:test');
const assert = require('node:assert/strict');
const { buildSync } = require('esbuild');
const bundled = buildSync({ entryPoints: ['src/media/timelineExport.ts'], bundle: true, write: false, platform: 'node', format: 'cjs' });
const mod = { exports: {} };
new Function('module', 'exports', 'require', bundled.outputFiles[0].text)(mod, mod.exports, require);
const { timelineExportPayload } = mod.exports;
const tracks = [{ id: 'v2', kind: 'video' }, { id: 'v1', kind: 'video' }, { id: 'a1', kind: 'audio' }];
const assets = [{ id: 'video', path: 'C:/media/video.mp4', hasAudio: true }, { id: 'image', path: 'C:/media/logo.png' }, { id: 'voice', path: 'C:/media/voice.wav' }];
const clip = (id, kind, assetId, options = {}) => ({ id, name: id, kind, assetId, trackId: 'v1', startFrame: 0, trimBefore: 0, durationFrames: 30, volume: 1, ...options });

test('still shots stay in the picture run and stacked logos become ordered alpha overlays', () => {
  const output = timelineExportPayload([clip('shot', 'video', 'video'), clip('logo', 'image', 'image', { trackId: 'v2' }), clip('still', 'image', 'image', { startFrame: 30 })], assets, tracks, 30);
  assert.equal(output.clips.length, 2);
  assert.equal(output.clips[1].still, true);
  assert.equal(output.clips[1].hasAudio, false);
  assert.equal(output.imageOverlays.length, 1);
  assert.equal(output.imageOverlays[0].sourcePath, assets[1].path);
});

test('masked upper picture is composited and muted or detached sound stays silent', () => {
  const output = timelineExportPayload([clip('base', 'video', 'video', { volume: 0 }), clip('mask', 'video', 'video', { trackId: 'v2', mask: { shape: 'circle', outside: 'transparent' }, audioDetached: true }), clip('title', 'text', null)], assets, tracks, 30);
  assert.equal(output.clips[0].hasAudio, false);
  assert.equal(output.clips[1].hasAudio, false);
  assert.equal(output.clips[1].overlayPicture, true);
  assert.equal(output.overlays[0].id, 'title');
});

test('source duration accounts for playback speed and missing overlay sources fail before rendering', () => {
  const output = timelineExportPayload([clip('speed', 'video', 'video', { playbackRate: 2, trimBefore: 15 })], assets, tracks, 30);
  assert.equal(output.clips[0].startSeconds, .5);
  assert.equal(output.clips[0].durationSeconds, 2);
  assert.throws(() => timelineExportPayload([clip('shot', 'video', 'video'), clip('missing', 'image', 'missing')], assets, tracks, 30), /No source file/);
});

test('nested section clips retain their own track rows for transition compositing', () => {
  const nested = { id: 'section', clips: [clip('a', 'video', 'video', { trackId: 'child-v1' }),
    clip('b', 'video', 'video', { trackId: 'child-v2' })],
    tracks: [{ id: 'child-v2', kind: 'video' }, { id: 'child-v1', kind: 'video' }] };
  const flattened = nested.clips.map(c => ({ ...c, id: `holder:${c.id}` }));
  const output = timelineExportPayload(flattened, assets, tracks, 30, [], [nested]);
  assert.equal(output.clips.find(c => c.id === 'holder:a').trackRow, 1);
  assert.equal(output.clips.find(c => c.id === 'holder:b').trackRow, 0);
});
