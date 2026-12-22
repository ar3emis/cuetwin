// Auto captions: word grouping, source->timeline mapping, SRT/VTT, store
// placement/restyle, the generate flow against a fake transcriber, and the
// overlay-run cap that keeps a captioned export's title pass bounded.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');
const { buildSync } = require('esbuild');

const root = path.resolve(__dirname, '..');
const bundle = buildSync({
  stdin: {
    contents: `export * from './src/edit/captions';
  export { generateCaptions, captionSources } from './src/media/autoCaptions';
  export { useProjectStore } from './src/store/projectStore';`,
    resolveDir: root,
  },
  bundle: true, platform: 'node', format: 'cjs', write: false, logLevel: 'silent',
  define: { 'import.meta.env': '{}' },
});
const mod = new Module(path.join(__dirname, 'auto-captions-bundle.cjs'), module);
mod.filename = path.join(__dirname, 'auto-captions-bundle.cjs');
mod.paths = Module._nodeModulePaths(root);
mod._compile(bundle.outputFiles[0].text, mod.filename);
const C = mod.exports;

const W = (start, end, text) => ({ start, end, text });

test('words group into readable cues', () => {
  const words = [
    W(0.0, 0.3, 'Hello'), W(0.3, 0.6, 'there,'), W(0.7, 1.0, "it's"), W(1.0, 1.4, 'CueTwin.'),
    // pause -> new cue
    W(2.5, 2.8, 'This'), W(2.8, 3.0, 'is'), W(3.0, 3.2, 'a'), W(3.2, 3.9, 'much'), W(3.9, 4.3, 'longer'),
    W(4.3, 4.8, 'sentence'), W(4.8, 5.1, 'that'), W(5.1, 5.5, 'should'), W(5.5, 5.9, 'wrap'), W(5.9, 6.3, 'somewhere'),
    W(6.3, 6.6, 'sensible'), W(6.6, 6.8, '!'),
  ];
  const cues = C.wordsToCues(words);
  assert.equal(cues[0].text, "Hello there, it's CueTwin.");
  assert.equal(cues[0].start, 0);
  assert.ok(cues[1].start >= 2.5);
  for (const c of cues) {
    assert.ok(c.text.length <= 42, c.text);
    assert.ok(c.end - c.start <= 4.0001, `${c.start}-${c.end}`);
  }
  for (let i = 1; i < cues.length; i++) assert.ok(cues[i].start >= cues[i - 1].end);
  assert.ok(cues.at(-1).text.endsWith('sensible!'));
  assert.equal(C.joinWords(['I', "'m", 'here', ',', 'ok']), "I'm here, ok");
  // Short blips get a minimum on-screen time but never overlap the next.
  const blip = C.wordsToCues([W(0, 0.1, 'Hi.'), W(0.7, 0.9, 'Yes')]);
  assert.ok(blip[0].end <= blip[1].start && blip[0].end >= 0.69);
});

test('source words map through trim and speed; duplicates drop', () => {
  const clip = { startFrame: 60, durationFrames: 90, trimBefore: 30, playbackRate: 2 };
  // Source window: 1 s .. 1 + 90*2/30 = 7 s ; timeline starts at 2 s.
  const mapped = C.clipWordsToTimeline([W(0.2, 0.5, 'gone'), W(1.0, 1.4, 'first'), W(5.0, 5.5, 'later'), W(7.5, 8, 'gone')], clip, 30);
  assert.deepEqual(mapped.map((w) => w.text), ['first', 'later']);
  assert.ok(Math.abs(mapped[0].start - 2) < 1e-9);
  assert.ok(Math.abs(mapped[1].start - (2 + 4 / 2)) < 1e-9);
  const merged = C.mergeTimelineWords([[W(0, 1, 'a'), W(2, 3, 'c')], [W(0.02, 1, 'a'), W(1, 2, 'b')]]);
  assert.deepEqual(merged.map((w) => w.text), ['a', 'b', 'c']);
  assert.equal(C.segmentsToWords([{ start: 0, end: 2, text: 'one two' }])[1].start, 1);
});

test('SRT and VTT output', () => {
  const cues = [{ start: 0, end: 1.5, text: 'Hello there' }, { start: 3661.25, end: 3662, text: 'A long line that definitely needs wrapping onto two lines ok' }];
  const srt = C.cuesToSrt(cues);
  assert.match(srt, /^1\n00:00:00,000 --> 00:00:01,500\nHello there\n\n2\n01:01:01,250 --> 01:01:02,000\n/);
  assert.equal(srt.split('\n').filter((l) => l && !/-->|^\d+$/.test(l)).length, 3); // wrapped to 2 lines
  const vtt = C.cuesToVtt(cues);
  assert.match(vtt, /^WEBVTT\n\n00:00:00\.000 --> 00:00:01\.500\nHello there\n/);
  const arrow = C.cuesToVtt([{ start: 0, end: 1, text: 'a --> b' }]);
  assert.equal(arrow.split('\n').filter((l) => l.includes('-->')).length, 1, 'cue text must not contain -->');
  const frames = C.cuesToFrames([{ start: 0, end: 1.01, text: 'a' }, { start: 1.0, end: 2, text: 'b' }], 30);
  assert.equal(frames[1].startFrame, frames[0].startFrame + frames[0].durationFrames);
});

test('store: captions land on their own row, restyle together, regenerate replaces, remove', () => {
  const S = C.useProjectStore;
  S.setState({
    clips: [{ id: 't1', kind: 'text', name: 'Title', text: 'Title', trackId: 'tt', startFrame: 0, durationFrames: 90, trimBefore: 0, volume: 1 }],
    tracks: [{ id: 'tt', name: 'T1', kind: 'text', locked: false, muted: false }, { id: 'v1', name: 'V1', kind: 'video', locked: false, muted: false }],
    settings: { ...S.getState().settings, fps: 30, height: 1080 },
  });
  const n = S.getState().setCaptions([{ startFrame: 0, durationFrames: 30, text: 'One' }, { startFrame: 30, durationFrames: 30, text: 'Two' }], 'caption');
  assert.equal(n, 2);
  let caps = S.getState().clips.filter((c) => c.caption);
  assert.equal(caps.length, 2);
  const row = caps[0].trackId;
  assert.notEqual(row, 'tt');
  assert.equal(S.getState().tracks.find((t) => t.id === row).name, 'Captions');
  S.getState().setCaptionStyle('caption-pop');
  caps = S.getState().clips.filter((c) => c.caption);
  assert.ok(caps.every((c) => c.textLook === 'caption-pop' && c.color === '#ffe14d'));
  S.getState().setCaptions([{ startFrame: 0, durationFrames: 30, text: 'Again' }], 'caption-clean');
  caps = S.getState().clips.filter((c) => c.caption);
  assert.equal(caps.length, 1);
  assert.equal(caps[0].trackId, row); // same row reused
  assert.equal(S.getState().clips.find((c) => c.id === 't1').text, 'Title'); // titles untouched
  S.getState().removeCaptions();
  assert.equal(S.getState().clips.filter((c) => c.caption).length, 0);
});

test('generate: transcribes each clip window with word timings and places cues', async () => {
  const S = C.useProjectStore;
  const calls = [];
  global.window = {
    cuetwin: {
      transcribeMedia: async (file, opts) => {
        calls.push({ file, opts });
        // Source-time words (the bridge shifts them back to file time).
        const s = opts.startSeconds;
        return { ok: true, text: 'x', segments: [], words: [W(s + 0.1, s + 0.4, 'Hello'), W(s + 0.4, s + 0.9, 'world.')] };
      },
    },
  };
  S.setState({
    clips: [
      { id: 'a1', kind: 'audio', name: 'VO', assetId: 'vo', trackId: 'a', startFrame: 30, durationFrames: 60, trimBefore: 15, volume: 1 },
      { id: 'm1', kind: 'audio', name: 'Music', assetId: 'mu', trackId: 'a2', startFrame: 0, durationFrames: 300, trimBefore: 0, volume: 1 },
    ],
    assets: [
      { id: 'vo', name: 'vo', kind: 'audio', path: 'C:/x/vo.wav', durationFrames: 300 },
      { id: 'mu', name: 'mu', kind: 'audio', path: 'C:/x/mu.wav', durationFrames: 300, musicGeneration: { prompt: 'x' } },
    ],
    tracks: [{ id: 'a', name: 'A1', kind: 'audio', locked: false, muted: false }, { id: 'a2', name: 'A2', kind: 'audio', locked: false, muted: false }],
    sequences: [], selectedClipIds: [], selectedClipId: null,
    settings: { ...S.getState().settings, fps: 30, height: 1080 },
  });
  const res = await C.generateCaptions('caption');
  assert.ok(res.ok, res.error);
  assert.equal(calls.length, 1, 'music is not captioned');
  assert.equal(calls[0].opts.wordTimestamps, true);
  assert.equal(calls[0].opts.startSeconds, 0.5);
  assert.equal(calls[0].opts.durationSeconds, 2);
  const caps = S.getState().clips.filter((c) => c.caption);
  assert.equal(caps.length, 1);
  assert.equal(caps[0].text, 'Hello world.');
  assert.equal(caps[0].startFrame, 33); // 1 s + 0.1 s
  delete global.window;
});

test('overlay runs are capped so a captioned export stays one bounded pass', () => {
  const { overlayRanges } = require('../electron/overlayRender.cjs');
  const clips = Array.from({ length: 300 }, (_, i) => ({ startFrame: i * 40, durationFrames: 30 }));
  const ranges = overlayRanges(clips, 300 * 40);
  assert.ok(ranges.length <= 40);
  // Every caption frame is still covered.
  for (const c of clips) assert.ok(ranges.some((r) => r.start <= c.startFrame && r.end >= c.startFrame + c.durationFrames));
});
