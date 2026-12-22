// Measures decoded video, not just the timer or HTMLVideoElement.currentTime.
// electron tests/preview-scrub.electron.cjs --project fixture.json [--baseline]
const { app, BrowserWindow } = require('electron');
const { build } = require('esbuild');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const assert = require('node:assert/strict');
const root = path.resolve(__dirname, '..');
const args = process.argv.slice(2);
const project = args.indexOf('--project');
assert.ok(project >= 0, 'Provide a project containing video');
const fixture = JSON.parse(fs.readFileSync(args[project + 1], 'utf8'));
const clip = fixture.clips.find(c => c.kind === 'video' && c.src);
assert.ok(clip, 'Fixture needs a video source');
const baseline = args.includes('--baseline');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cuetwin-preview-scrub-'));
app.setPath('userData', path.join(dir, 'profile'));
const resultPath = path.join(root, 'scratch', 'preview-scrub', baseline ? 'baseline.json' : 'result.json');
let measuredResult;
const source = `
import React from 'react';
import {createRoot} from 'react-dom/client';
import App from './src/App';
import {useProjectStore} from './src/store/projectStore';
import './src/styles/app.css';
const fixture = ${JSON.stringify({ settings: fixture.settings, assets: fixture.assets, tracks: fixture.tracks })};
const clip = {...${JSON.stringify(clip)}, startFrame: 0, volume: 0};
const s = useProjectStore.getState();
const prepare = () => useProjectStore.setState({clips: [clip], assets: fixture.assets, tracks: fixture.tracks,
  settings: {...s.settings, ...fixture.settings}, transitions: [], sequences: [],
  playhead: 0, selectedAssetId: null, selectedClipId: null, selectedClipIds: []});
createRoot(document.getElementById('root')).render(<App />);
const wait = ms => new Promise(r => setTimeout(r, ms));
const paint = () => new Promise(r => requestAnimationFrame(r));
const fps = fixture.settings.fps;
const mediaTime = frame => (clip.trimBefore + frame * (clip.playbackRate || 1)) / fps;
const percentile = (list, p) => [...list].sort((a,b) => a-b)[Math.min(list.length-1, Math.floor(list.length*p))];
window.run = async () => {
  await wait(1200);
  prepare();
  let video;
  for (let i=0;i<100;i++) {
    video = document.querySelector('video[data-timeline-clip]');
    if (video?.dataset.frameAccepted === 'true') break;
    await wait(50);
  }
  if (!video || video.dataset.frameAccepted !== 'true') throw Error('Video did not decode: ' + video?.error?.message);
  const events = [];
  let requestAt = 0;
  let target = 0;
  video.addEventListener('seeking', () => events.push({type: 'seek', ms: performance.now()-requestAt, target, time: video.currentTime}));
  let callback;
  const decoded = (now, meta) => {
    events.push({type: 'decoded', ms: performance.now()-requestAt, target, time: meta.mediaTime});
    callback = video.requestVideoFrameCallback(decoded);
  };
  callback = video.requestVideoFrameCallback(decoded);
  s.setScrubbing(true);
  await paint();
  const jumps = [];
  for (let i=0;i<12;i++) {
    target = 120 + ((i * 137) % 1300);
    requestAt = performance.now();
    s.setPlayhead(target);
    const expected = mediaTime(target);
    let landed = false;
    for (let n=0;n<120;n++) {
      await paint();
      if (Math.abs(Number(video.dataset.decodedTime) - expected) < .08) {landed = true; break;}
    }
    jumps.push({ms: performance.now()-requestAt, landed, target, decoded: video.dataset.decodedTime});
  }
  const burstStart = performance.now();
  const samples = [];
  const advances = new Set();
  for (let i=0;i<120;i++) {
    target = 200 + i * 8;
    requestAt = performance.now();
    s.setPlayhead(target);
    await paint();
    const time = Number(video.dataset.decodedTime);
    advances.add(time);
    samples.push({target, time, expected: mediaTime(target), ms: performance.now()-burstStart});
  }
  s.setScrubbing(false);
  await wait(500);
  const landed = Number(video.dataset.decodedTime);
  video.cancelVideoFrameCallback(callback);
  s.setScrubbing(true);
  s.setPlayhead(0);
  await wait(100);
  const trimTimes = new Set();
  const trimNodes = new Set();
  let loads = 0;
  const onLoad = e => { if(e.target instanceof HTMLVideoElement) loads++; };
  document.addEventListener('loadstart', onLoad, true);
  for (let i=1;i<=45;i++) {
    s.updateClip(clip.id, {trimBefore: clip.trimBefore + 240 + i * 8});
    await paint();
    const node = document.querySelector('video[data-timeline-clip]');
    trimNodes.add(node);
    if (node?.dataset.decodedTime) trimTimes.add(node.dataset.decodedTime);
  }
  s.setScrubbing(false);
  await wait(300);
  document.removeEventListener('loadstart', onLoad, true);
  const trim = {loads, nodes: trimNodes.size, decodedFrames: trimTimes.size,
    landed: Number(document.querySelector('video[data-timeline-clip]')?.dataset.decodedTime),
    expected: (clip.trimBefore + 600) / fps};
  const frameLag = samples.slice(10).map(v => Math.abs(v.expected-v.time) * fps / 8);
  return {source: clip.src, jumps, seekMedianMs: percentile(jumps.map(v=>v.ms), .5),
    seekP95Ms: percentile(jumps.map(v=>v.ms), .95), decodedFrames: advances.size,
    lagInPaints: {median: percentile(frameLag,.5), p95: percentile(frameLag,.95)},
    landed, expected: mediaTime(target), trim, events, samples,
    playerError: window.__cuetwinPlayerError || null};
};
`;
function finish(ok, detail) {
  fs.mkdirSync(path.dirname(resultPath), {recursive: true});
  fs.writeFileSync(resultPath, JSON.stringify({ok, detail}, null, 2));
  console.log(JSON.stringify({ok, detail: typeof detail === 'object' ? {...detail, events: undefined, samples: undefined} : detail}));
  app.exit(ok ? 0 : 1);
}
setTimeout(() => finish(false, 'Preview test timed out'), 60000).unref();
app.whenReady().then(async () => {
  await build({stdin: {contents: source, resolveDir: root, loader: 'tsx'},
    bundle: true, outdir: dir, entryNames: 'test', platform: 'browser', format: 'iife',
    define: {'process.env.NODE_ENV': '"production"'}});
  fs.writeFileSync(path.join(dir, 'test.html'), '<link rel="stylesheet" href="test.css"><div id="root"></div><script src="test.js"></script>');
  const win = new BrowserWindow({show: false, width: 1280, height: 900,
    webPreferences: {offscreen: true, backgroundThrottling: false, autoplayPolicy: 'no-user-gesture-required'}});
  await win.loadFile(path.join(dir, 'test.html'));
  const result = await win.webContents.executeJavaScript('window.run()', true);
  measuredResult = result;
  fs.mkdirSync(path.dirname(resultPath), {recursive: true});
  fs.writeFileSync(resultPath, JSON.stringify({ok: false, detail: result}, null, 2));
  if (!baseline) {
    assert.equal(result.playerError, null);
    assert.ok(result.jumps.every(v=>v.landed), 'Every seek must decode the requested picture');
    assert.ok(result.decodedFrames >= 60, 'Picture must update throughout a continuous drag');
    assert.ok(result.lagInPaints.p95 <= 4, 'Decoded picture must stay within four paints of the timer');
    assert.ok(Math.abs(result.landed-result.expected) < .08, 'Release must decode the requested frame');
    assert.equal(result.trim.loads, 0, 'Trimming must keep the decoder loaded');
    assert.equal(result.trim.nodes, 1, 'Trimming must retain the same video element');
    assert.ok(result.trim.decodedFrames >= 20, 'Trim preview must update during the drag');
    assert.ok(Math.abs(result.trim.landed-result.trim.expected) < .08, 'Trim release must decode the requested frame');
  }
  finish(true, result);
}).catch(e => finish(false, {error: e.stack || String(e), result: measuredResult}));
