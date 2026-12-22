// Isolated editor test. Never opens or writes the user's project/profile.
// electron tests/ui-performance.electron.cjs [--baseline] [--project state.json]
const { app, BrowserWindow } = require('electron');
const { build } = require('esbuild');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const assert = require('node:assert/strict');
const root = path.resolve(__dirname, '..');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cuetwin-ui-perf-'));
const args = process.argv.slice(2);
const baseline = args.includes('--baseline');
const projectIndex = args.indexOf('--project');
const fixture = projectIndex < 0 ? null : JSON.parse(fs.readFileSync(args[projectIndex + 1], 'utf8'));
app.setPath('userData', path.join(dir, 'profile'));
app.commandLine.appendSwitch('force-device-scale-factor', '1');
const resultPath = path.join(root, 'scratch', 'ui-performance', baseline ? 'baseline.json' : 'result.json');
let measuredResult;
const source = `
import React from 'react';
import {createRoot} from 'react-dom/client';
import {Timeline} from './src/components/Timeline';
import {PreviewPanel} from './src/components/PreviewPanel';
import {useProjectStore} from './src/store/projectStore';
import {isSeekGateOpen} from './src/media/playbackHold';
import './src/styles/app.css';
const fixture = ${JSON.stringify(fixture)};
window.renderCounts = {timeline: 0, composition: 0, cache: 0};
const defaults = useProjectStore.getState();
const clips = fixture?.clips || Array.from({length: 300}, (_, i) => ({
  id: 'clip-' + i, name: 'Title ' + i, kind: 'text', trackId: defaults.tracks[0].id,
  startFrame: i * 60, durationFrames: 60, trimBefore: 0, text: 'Frame ' + i,
}));
useProjectStore.setState({
  clips, tracks: fixture?.tracks || defaults.tracks,
  assets: fixture?.assets || [], transitions: fixture?.transitions || [],
  sequences: [], activeSequenceId: defaults.activeSequenceId,
  settings: {...defaults.settings, ...fixture?.settings}, playhead: 0, zoom: .25,
  selectedClipId: null, selectedClipIds: [], selectedAssetId: null,
});
createRoot(document.getElementById('root')).render(<>
  <div style={{width: 960, height: 460}}><PreviewPanel /></div>
  <div style={{width: 1200, height: 350}}><Timeline /></div>
</>);
const wait = ms => new Promise(r => setTimeout(r, ms));
const painted = () => new Promise(r => requestAnimationFrame(() => setTimeout(r, 0)));
window.runPerformance = async () => {
  await wait(1500);
  const s = useProjectStore.getState();
  s.setScrubbing(true);
  await painted();
  const startCounts = {...window.renderCounts};
  const gaps = [];
  let last = performance.now();
  for (let i = 1; i <= 80; i++) {
    s.setPlayhead(i);
    await painted();
    const now = performance.now(); gaps.push(now - last); last = now;
  }
  const renders = Object.fromEntries(Object.keys(startCounts).map(k => [k, window.renderCounts[k] - startCounts[k]]));
  s.setScrubbing(false);
  await wait(100);
  const video = () => document.querySelector('video[data-timeline-clip="' + clips[0].id + '"]');
  const samples = [];
  s.setScrubbing(true);
  let moves = 0;
  const burst = setInterval(() => {
    s.setPlayhead(81 + (++moves % 200));
  }, 4);
  for (let i = 0; i < 12; i++) {
    await wait(50);
    samples.push({frame: useProjectStore.getState().playhead,
      decoded: video()?.dataset.decodedTime, time: video()?.currentTime});
  }
  clearInterval(burst);
  s.setPlayhead(160);
  s.setScrubbing(false);
  await wait(400);
  const landed = video()?.currentTime;
  const expected = (clips[0].trimBefore + 160 * (clips[0].playbackRate || 1)) / s.settings.fps;
  const beforePlay = useProjectStore.getState().playhead;
  const transport = document.querySelector('.transport .primary');
  const start = performance.now(); transport.click();
  await painted();
  const buttonMs = performance.now() - start;
  const playbackSamples = [];
  for (let i = 0; i < 7; i++) {
    await wait(100);
    const state = useProjectStore.getState();
    playbackSamples.push({playhead: state.playhead, playing: state.isPlaying,
      scrubbing: state.scrubbing, gate: isSeekGateOpen(),
      decoded: video()?.dataset.decodedTime, time: video()?.currentTime,
      paused: video()?.paused});
  }
  const afterPlay = useProjectStore.getState().playhead;
  s.setScrubbing(true);
  s.setPlayhead(250);
  await painted();
  s.setScrubbing(false);
  const resumeFrames = [];
  for (let i = 0; i < 8; i++) { await wait(50); resumeFrames.push(useProjectStore.getState().playhead); }
  transport.click();
  await wait(200);
  const pauseFrame = useProjectStore.getState().playhead;
  await wait(250);
  const finalFrame = useProjectStore.getState().playhead;
  const endFrame = Math.max(...clips.map(c => c.startFrame + c.durationFrames)) - 1;
  s.setPlayhead(endFrame);
  await wait(100);
  transport.click();
  await wait(300);
  const restartFrame = useProjectStore.getState().playhead;
  transport.click();
  const beforeEdit = {...window.renderCounts};
  s.updateClip(clips[0].id, {name: 'Updated clip'});
  await painted();
  const editRenders = Object.fromEntries(Object.keys(beforeEdit).map(k => [k, window.renderCounts[k] - beforeEdit[k]]));
  return {renders, gaps: {median: gaps.sort((a,b)=>a-b)[40], max: Math.max(...gaps)},
    scrub: {moves, decodedFrames: new Set(samples.map(s=>s.decoded).filter(Boolean)).size, landed, expected},
    transport: {buttonMs, beforePlay, afterPlay, pauseFrame, finalFrame, resumeFrames, restartFrame, endFrame, playbackSamples}, editRenders,
    instrumented: startCounts.timeline > 0 && startCounts.composition > 0 && startCounts.cache > 0,
    playerError: window.__cuetwinPlayerError || null};
};
`;
function finish(ok, detail) {
  fs.mkdirSync(path.dirname(resultPath), { recursive: true });
  fs.writeFileSync(resultPath, JSON.stringify({ ok, detail }, null, 2));
  console.log(JSON.stringify({ ok, detail }));
  app.exit(ok ? 0 : 1);
}
setTimeout(() => finish(false, 'UI performance test timed out'), 45000).unref();
app.whenReady().then(async () => {
  await build({
    stdin: { contents: source, resolveDir: root, loader: 'tsx' },
    bundle: true, outdir: dir, entryNames: 'test', platform: 'browser', format: 'iife',
    define: { 'process.env.NODE_ENV': '"development"' },
    plugins: [{ name: 'render-counts', setup(builder) {
      builder.onLoad({filter: /(?:Timeline|PreviewPanel|Composition)\.tsx$/}, ({path: file}) => {
        let contents = fs.readFileSync(file, 'utf8');
        contents = contents.replace(/(export const Timeline:[^]*?=> \{)/,
          '$1 window.renderCounts.timeline++;');
        contents = contents.replace(/(canvasWidth,\s*}\) => \{)/,
          '$1 window.renderCounts.composition++;');
        contents = contents.replace('const [gpuEnabled, setGpuEnabled]',
          'window.renderCounts.cache++; const [gpuEnabled, setGpuEnabled]');
        return {contents, loader: 'tsx'};
      });
    }}],
  });
  fs.writeFileSync(path.join(dir, 'test.html'), '<link rel="stylesheet" href="test.css"><div id="root"></div><script src="test.js"></script>');
  const win = new BrowserWindow({show: false, width: 1280, height: 900,
    webPreferences: {backgroundThrottling: false, offscreen: true, autoplayPolicy: 'no-user-gesture-required'}});
  await win.loadFile(path.join(dir, 'test.html'));
  const result = await win.webContents.executeJavaScript('window.runPerformance()', true);
  measuredResult = result;
  if (!baseline) {
    assert.ok(result.instrumented, 'Render counters must be active');
    assert.ok(result.renders.timeline <= 2, 'Timer ticks must not redraw timeline clips');
    assert.ok(result.renders.composition <= 2, 'Timer ticks must not rebuild the composition');
    assert.ok(result.renders.cache <= 2, 'Timer ticks must not rescan preview cache');
    assert.ok(result.transport.afterPlay > result.transport.beforePlay, 'Play must advance');
    assert.equal(result.transport.finalFrame, result.transport.pauseFrame, 'Pause must hold');
    assert.ok(result.transport.restartFrame < result.transport.endFrame, 'Play from the end must restart the section');
    assert.ok(result.transport.resumeFrames.every(f => f >= 250), 'Scrub during playback must not snap back');
    assert.ok(result.transport.resumeFrames.at(-1) > 250, 'Scrub during playback must resume');
    assert.ok(result.editRenders.timeline > 0 && result.editRenders.composition > 0, 'Clip edits must still update timeline and composition');
    assert.equal(result.playerError, null);
    if (fixture?.clips[0]?.kind === 'video') {
      assert.ok(result.scrub.decodedFrames >= 3, 'Video must keep decoding during rapid scrubbing');
      assert.ok(Math.abs(result.scrub.landed - result.scrub.expected) < .12, 'Scrub release must land on requested frame');
    }
  }
  finish(true, result);
}).catch(error => finish(false, {error: error.stack || String(error), result: measuredResult}));
