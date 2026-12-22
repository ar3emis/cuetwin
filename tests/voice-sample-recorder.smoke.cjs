// Run: .\node_modules\electron\dist\electron.exe tests/voice-sample-recorder.smoke.cjs
// Real Chromium capture + disk IPC, isolated profile, simulated input and voice backend.
const { app, BrowserWindow, ipcMain } = require('electron');
process.on('uncaughtException', error => { console.error(error); app.exit(1); });
const { buildSync } = require('esbuild');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { pathToFileURL } = require('node:url');
const assert = require('node:assert/strict');
const root = path.resolve(__dirname, '..');
fs.mkdirSync(path.join(root, 'scratch'), { recursive: true });
const output = fs.mkdtempSync(path.join(root, 'scratch', 'mic-clone-test-'));
app.setPath('userData', path.join(output, 'profile'));
app.disableHardwareAcceleration();
app.commandLine.appendSwitch('use-fake-device-for-media-stream');
app.commandLine.appendSwitch('use-fake-ui-for-media-stream');
const main = fs.readFileSync(path.join(root, 'electron/main.cjs'), 'utf8');
const handler = main.match(/ipcMain\.handle\('media:saveRecording',[\s\S]*?\n\}\);/)[0];
vm.runInNewContext(handler, {
  ipcMain, fs, path, app, Buffer, Date, pathToFileURL,
  media: require('../electron/media.cjs'),
  projects: { uniqueFile: require('../electron/projects.cjs').uniqueFile, ensureFolder() { throw new Error('Clone samples must not touch the active project'); } },
});
const renderer = buildSync({
  stdin: { resolveDir: root, loader: 'tsx', contents: `
    import React from 'react';
    import { createRoot } from 'react-dom/client';
    import { VoiceDesignStudio } from './src/components/VoiceDesignStudio';
    import { useProjectStore } from './src/store/projectStore';
    const { ipcRenderer } = window.require('electron');
    window.saved = []; window.requests = []; window.failSave = false;
    window.cuetwin = {
      ensureVoiceEngine: async () => ({ok:true}), releaseVoiceModels: async () => ({}),
      licenseStatus: async () => ({entitlements:{professionalVoiceCloning:true}}),
      saveRecording: async payload => {
        if(window.failSave) { window.failSave = false; return {ok:false,error:'Simulated disk failure'}; }
        const result = await ipcRenderer.invoke('media:saveRecording', payload);
        if(result.ok) window.saved.push(result); return result;
      },
      openMedia: async () => [{name:'Existing reference',path:'C:/test/reference.wav'}],
    };
    window.fetch = async (url, options) => {
      if(options?.method === 'POST') window.requests.push({url,body:JSON.parse(options.body)});
      const data = url.endsWith('/voices') ? {voices:[],default:''} : url.endsWith('/clone') || url.endsWith('/train') ? {id:'test-voice',name:'Test voice'} : {status:'ready'};
      return new Response(JSON.stringify(data),{status:200});
    };
    window.confirm = () => true;
    window.store = useProjectStore;
    window.reactRoot = createRoot(document.getElementById('root'));
    window.reactRoot.render(<VoiceDesignStudio onBack={() => {}} />);
  ` }, bundle: true, write: false, platform: 'browser', format: 'iife',
});
fs.writeFileSync(path.join(output, 'renderer.js'), renderer.outputFiles[0].text);
fs.writeFileSync(path.join(output, 'index.html'), '<html><head><meta charset="UTF-8"></head><body><div id="root"></div><script src="renderer.js"></script></body></html>');
const deadline = setTimeout(() => { console.error('Microphone test timed out'); app.exit(1); }, 90000);
app.whenReady().then(async () => {
  console.log('Microphone fixture ready');
  const win = new BrowserWindow({ width: 1380, height: 1000, show: false, webPreferences: { nodeIntegration: true, contextIsolation: false, backgroundThrottling: false } });
  try {
    await win.loadFile(path.join(output, 'index.html'));
    console.log('Microphone fixture loaded');
    await win.webContents.insertCSS(fs.readFileSync(path.join(root, 'src/styles/app.css'), 'utf8'));
    const report = await win.webContents.executeJavaScript(`(async () => {
      const delay = ms => new Promise(r => setTimeout(r, ms));
      const check = (value, message) => { if(!value) throw new Error(message); };
      const button = text => [...document.querySelectorAll('button')].find(b => b.textContent.trim() === text);
      const click = async text => { const b=button(text); check(b && !b.disabled,'Missing/disabled: '+text); b.click(); await delay(70); };
      const until = async test => { for(let i=0;i<120;i++){if(test())return; await delay(50);} throw new Error('Condition timed out'); };
      const name = text => { const el=document.querySelector('.studio-form-row input'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(el,text); el.dispatchEvent(new Event('input',{bubbles:true})); };
      await until(() => button('Instant clone'));
      await click('Instant clone');
      const initialClips=window.store.getState().clips.length;
      const initialAssets=window.store.getState().assets.length;
      const originalGet=navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
      navigator.mediaDevices.getUserMedia=async()=>{throw new DOMException('Denied','NotAllowedError')};
      await click('Record sample');
      check(document.querySelector('[role="alert"]').textContent.includes('Microphone access denied'),'Permission error missing');
      check(!button('Back to editor').disabled,'Permission failure leaves navigation locked');
      navigator.mediaDevices.getUserMedia=async constraints=>{const s=await originalGet(constraints);window.lastStream=s;return s;};
      const record = async () => { await until(()=>button('Record sample') && !button('Record sample').disabled); await click('Record sample'); await until(()=>button('Stop & add sample')); check(button('Back to editor').disabled,'Navigation not locked'); await delay(1200); await click('Stop & add sample'); await until(()=>(button('Record sample') && !button('Record sample').disabled) || button('Retry saving')); };
      await record(); await record();
      check(document.querySelectorAll('.voice-file-row').length===2,'Two takes must accumulate');
      check(window.saved[0].path!==window.saved[1].path,'Takes overwrote each other');
      check(window.lastStream.getTracks().every(t=>t.readyState==='ended'),'Mic left open after saving');
      const audio=document.querySelector('audio'); await audio.play(); await delay(250); check(!audio.paused && audio.currentTime>0,'Sample does not play'); audio.pause();
      await click('Record sample'); await until(()=>button('Discard take')); await click('Discard take');
      check(document.querySelectorAll('.voice-file-row').length===2,'Discard saved unwanted take');
      window.failSave=true; await record(); check(!!button('Retry saving'),'Save failure lost take');
      await click('Retry saving'); await until(()=>document.querySelectorAll('.voice-file-row').length===3);
      document.querySelector('.voice-file-row button').click(); await delay(70);
      check(document.querySelectorAll('.voice-file-row').length===2,'Remove failed');
      await click('Choose files'); check(document.querySelectorAll('.voice-file-row').length===3,'Cannot mix microphone and file samples');
      name('Mic instant'); await delay(70); await click('Create instant preset'); await delay(100);
      const instant=window.requests.find(r=>r.url.endsWith('/clone'));
      check(instant.body.files.length===3,'Clone did not receive all remaining samples');
      check(!document.querySelector('.plan-chip'),'Plan selector remains visible');
      await click('Professional clone · Creator'); await record(); name('Mic pro'); await delay(70);
      check(!button('Start professional clone'),'Short sample should not pass the professional speech requirement');
      await click('Start anyway (may fail the quality gate)'); await delay(100);
      check(window.requests.find(r=>r.url.endsWith('/train')).body.files.length===1,'Pro training did not receive microphone sample');
      check(window.store.getState().clips.length===initialClips && window.store.getState().assets.length===initialAssets,'Clone recording changed timeline/media');
      await click('Instant clone'); await record(); await record();
      const rapidPayload={dataBase64:btoa('rapid take'),extension:'webm',skipProbe:true,measuredMs:100};
      const rapidA=await window.cuetwin.saveRecording(rapidPayload), rapidB=await window.cuetwin.saveRecording(rapidPayload);
      check(rapidA.path!==rapidB.path,'Rapid recordings overwrite each other');
      return {ok:true,saved:window.saved,requests:window.requests,checks:['permission failure','two takes','preview playback','discard','save retry','remove','mix files','instant payload','professional short-sample gate','pro payload with test entitlement','stream cleanup','timeline untouched','rapid recording collision']};
    })()`);
    for (const saved of report.saved) assert.ok(fs.statSync(saved.path).size > 100);
    fs.writeFileSync(path.join(output, 'studio.png'), (await win.webContents.capturePage()).toPNG());
    await win.webContents.executeJavaScript(`(async()=>{ document.querySelector('.voice-sample-controls button').click(); for(let i=0;i<80 && !window.lastStream?.active;i++)await new Promise(r=>setTimeout(r,50)); window.reactRoot.unmount(); await new Promise(r=>setTimeout(r,100)); if(!window.lastStream.getTracks().every(t=>t.readyState==='ended'))throw new Error('Unmount leaked microphone'); })()`);
    report.checks.push('unmount cleanup');
    fs.writeFileSync(path.join(output, 'report.json'), JSON.stringify(report,null,2));
    console.log(JSON.stringify({ok:report.ok,checks:report.checks,output}));
    clearTimeout(deadline); app.exit(0);
  } catch(error) { console.error(error); clearTimeout(deadline); app.exit(1); }
});
