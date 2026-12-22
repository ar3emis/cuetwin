/**
 * The Properties tab's two new jobs, in a real renderer:
 *   - a transition picked on the timeline is edited here (type and length),
 *   - a clip can duck the other audio while it plays.
 */
const { app, BrowserWindow } = require('electron');
const { buildSync } = require('esbuild');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cuetwin-props-test-'));
app.setPath('userData', path.join(dir, 'profile'));
const root = path.resolve(__dirname, '..');

const source = `
import React from 'react';
import {createRoot} from 'react-dom/client';
import {PropertiesPanel} from './src/components/PropertiesPanel';
import {useProjectStore} from './src/store/projectStore';

const clipA = {id:'a', assetId:'m1', kind:'video', trackId:'v1', name:'Shot A', startFrame:0, durationFrames:120, trimBefore:0, volume:1, src:'a.mp4'};
const clipB = {id:'b', assetId:'m1', kind:'video', trackId:'v1', name:'Shot B', startFrame:120, durationFrames:120, trimBefore:0, volume:1, src:'b.mp4'};
const music = {id:'m', assetId:'m2', kind:'audio', trackId:'a1', name:'Bed', startFrame:0, durationFrames:240, trimBefore:0, volume:1, src:'m.wav'};
const asset = {id:'m1', name:'m1', kind:'video', path:'a.mp4', url:'a.mp4', durationFrames:600, hasAudio:true};

useProjectStore.setState({
  clips:[clipA, clipB, music],
  assets:[asset, {...asset, id:'m2', kind:'audio'}],
  tracks:[{id:'v1', name:'V1', kind:'video'},{id:'a1', name:'A1', kind:'audio'}],
  transitions:[{id:'t1', kind:'dissolve', fromClipId:'a', toClipId:'b', durationFrames:30}],
  sequences:[], selectedClipId:null, selectedClipIds:[], selectedTransitionId:null,
});

createRoot(document.getElementById('root')).render(<PropertiesPanel />);

const wait = (ms=60) => new Promise(r=>setTimeout(r, ms));
const text = () => document.body.innerText.replace(/\\s+/g,' ');
const button = (label) => [...document.querySelectorAll('button')].find(b=>b.textContent.trim()===label);
function check(ok, msg){ if(!ok) throw new Error(msg + ' :: ' + text()); }

window.testProperties = async () => {
  // --- a transition, selected the way the timeline selects one --------------
  useProjectStore.getState().setSelectedTransition('t1');
  await wait();
  check(/Dissolve transition/i.test(text()), 'the panel names the transition');
  check(/Shot A/.test(text()) && /Shot B/.test(text()), 'it says which cut this is');
  check(!!button('Fade') && !!button('Morph'), 'every type can be picked');
  check(/1\\.00 s|1 s|30/.test(text()), 'its length is shown: ' + text().slice(0, 200));

  button('Fade').click();
  await wait();
  check(useProjectStore.getState().transitions[0].kind === 'fade', 'clicking a type re-types it in place');
  check(useProjectStore.getState().transitions[0].durationFrames === 30, 'and keeps its length');

  const slider = document.querySelector('.prop-slider');
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype,'value').set;
  setter.call(slider, '20');
  slider.dispatchEvent(new Event('input', {bubbles:true}));
  await wait();
  check(useProjectStore.getState().transitions[0].durationFrames === 20, 'the duration slider re-times it: ' + useProjectStore.getState().transitions[0].durationFrames);

  button('Remove transition').click();
  await wait();
  check(useProjectStore.getState().transitions.length === 0, 'and it can be removed from here');

  // --- ducking on a clip ----------------------------------------------------
  useProjectStore.getState().setSelectedClip('m');
  await wait();
  check(/Ducking/i.test(text()), 'ducking is offered for an audio clip');
  const duckBox = [...document.querySelectorAll('input[type=checkbox]')]
    .find((el) => el.closest('label')?.textContent?.includes('Lower other audio'));
  check(!!duckBox, 'there is a switch for it');
  duckBox.click();
  await wait();
  check(useProjectStore.getState().clips.find(c=>c.id==='m').duck > 0, 'turning it on writes the clip');

  // A video clip carries sound too, so it gets the same control.
  useProjectStore.getState().setSelectedClip('a');
  await wait();
  check(/Ducking/i.test(text()), 'and for a video clip with built-in sound');
  return 'PASS: transition type/length/remove from Properties, ducking on audio and video clips.';
};
`;

fs.writeFileSync(
  path.join(dir, 'test.js'),
  buildSync({
    stdin: { contents: source, resolveDir: root, loader: 'tsx' },
    bundle: true, write: false, platform: 'browser', format: 'iife',
    define: { 'process.env.NODE_ENV': '"development"' },
  }).outputFiles[0].text,
);
fs.writeFileSync(path.join(dir, 'test.html'), '<div id="root"></div><script src="test.js"></script>');

const resultPath = path.join(root, 'scratch-props-test.result.json');
function finish(ok, detail) {
  try { fs.writeFileSync(resultPath, JSON.stringify({ ok, detail: String(detail), at: new Date().toISOString() })); }
  finally { app.exit(ok ? 0 : 1); }
}
process.on('uncaughtException', (error) => finish(false, error.stack || String(error)));
process.on('unhandledRejection', (error) => finish(false, String(error)));

app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, webPreferences: { backgroundThrottling: false } });
  try {
    await win.loadFile(path.join(dir, 'test.html'));
    finish(true, await win.webContents.executeJavaScript('window.testProperties()'));
  } catch (err) {
    finish(false, err.stack || String(err));
  }
});
setTimeout(() => finish(false, 'Properties test timed out'), 30000).unref();
