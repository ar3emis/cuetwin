const { app, BrowserWindow } = require('electron');
const { buildSync } = require('esbuild');
const fs = require('fs');
const os = require('os');
const path = require('path');
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cuetwin-music-ui-'));
app.setPath('userData', profile);
const root = path.resolve(__dirname, '..');
const bundle = buildSync({ stdin: { resolveDir: root, loader: 'tsx', contents: `
import React from 'react'; import {createRoot} from 'react-dom/client';
import {SmartMusicTab} from './src/components/SmartMusicTab';
import {useProjectStore} from './src/store/projectStore';
const config = {provider:'local',elevenLabsModel:'music_v2_5',device:'cuda',musicModel:'acestep-v15-turbo',visionModel:'qwen3.5:4b'};
window.calls=[]; localStorage.setItem('cuetwin_opened_path','test.json');
useProjectStore.setState({ settings:{fps:30},activeSequenceId:'s',tracks:[{id:'v',kind:'video'}],assets:[{id:'a',path:'test.mp4'}],clips:[{id:'c',assetId:'a',trackId:'v',kind:'video',startFrame:0,durationFrames:300}] });
window.cuetwin={ musicStatus:async()=>({ok:true,config:{...config},musicReady:false,runtimeReady:true,visionReady:false,elevenLabsReady:true,models:[]}), configureMusic:async p=>{Object.assign(config,p);return {ok:true};}, onMusicProgress:()=>()=>{}, startMusicEngine:async()=>{throw Error('Cloud must not start local engine')}, analyzeMusic:async()=>{throw Error('Direction mode must not use Ollama')},generateMusic:async p=>{window.calls.push(p);return {ok:true,path:'take.wav',url:'file:///take.wav',durationFrames:300,generation:{kind:'music',plan:p.plan}}} };
createRoot(document.getElementById('root')).render(<SmartMusicTab/>);
` }, bundle: true, write: false, platform: 'browser', format: 'iife' }).outputFiles[0].text;
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 700, height: 1100, webPreferences: { offscreen: true, backgroundThrottling: false } });
  try {
    const fixture = path.join(profile, 'music.html');
    fs.writeFileSync(fixture, '<div id="root"></div>');
    await win.loadFile(fixture);
    const css = fs.readdirSync(path.join(root, 'dist', 'assets')).find(name => name.endsWith('.css'));
    await win.webContents.insertCSS(fs.readFileSync(path.join(root, 'dist', 'assets', css), 'utf8'));
    await win.webContents.executeJavaScript(bundle);
    const checks = await win.webContents.executeJavaScript(`(async()=>{
      const tick=()=>new Promise(r=>setTimeout(r,100)); await tick();
      const select=document.querySelector('[aria-label="Music provider"]');
      if(select.options.length!==2)throw Error('Both providers missing');
      select.value='elevenlabs';select.dispatchEvent(new Event('change',{bubbles:true}));await tick();
      if(document.body.textContent.includes('Locate music engine'))throw Error('Cloud shows local engine controls');
      const match=[...document.querySelectorAll('label')].find(l=>l.textContent.includes('Match music to video'));
      match.querySelector('input').click();await tick();
      [...document.querySelectorAll('button')].find(b=>b.textContent==='Generate music').click();await tick();await tick();
      if(document.querySelector('[role="alert"]'))throw Error(document.querySelector('[role="alert"]').textContent);
      if(window.calls.length!==1||window.calls[0].provider!=='elevenlabs')throw Error('Wrong generation provider');
      if(window.calls[0].plan.sampledFrames)throw Error('Direction plan falsely claims analysis');
      if(!document.querySelector('audio'))throw Error('Music preview missing');
      return 'Both providers visible; cloud composes without ACE-Step or Ollama and displays preview';
    })()`);
    console.log(checks);
    await new Promise(resolve => setTimeout(resolve, 300));
    const screenshot = await win.webContents.capturePage();
    fs.writeFileSync(path.join(root, 'scratch', 'music-providers-ui.png'), screenshot.toPNG());
    app.exit(0);
  } catch (error) { console.error(error.stack || error); app.exit(1); }
});
