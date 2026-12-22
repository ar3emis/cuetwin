// Real Project menu, transfer hook and notice tray; controlled long transfers.
// Backend streaming and output-path exclusion are covered by project-pack-ipc.
const { app, BrowserWindow } = require('electron');
const { build } = require('esbuild');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const root = path.resolve(__dirname, '..');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cuepack-parallel-'));
const output = path.join(root, 'scratch', 'cuepack-parallel');
app.setPath('userData', path.join(dir, 'profile'));
fs.mkdirSync(output, { recursive: true });
const source = `
import React from 'react';
import {createRoot} from 'react-dom/client';
import {TopBar} from './src/components/TopBar';
import {useProjectPack} from './src/edit/useProjectPack';
import {useProjectStore} from './src/store/projectStore';
import {useProjectTransfer} from './src/ui/projectTransfer';
import './src/styles/app.css';
const pending = new Map(), listeners = new Set(), calls = [], cancelled = [];
let activePath = 'C:/Projects/First/First.cuetwin.json';
const emit = p => listeners.forEach(f=>f(p));
window.cuetwin = {
  licenseStatus:async()=>({state:'beta'}),
  listExportJobs:async()=>({jobs:[]}), onExportJobs:()=>()=>{},
  exportProjectPack:payload=>{
    calls.push(payload);
    const bundleName = calls.length === 1 ? 'First.CuePack' : 'Second.CuePack';
    emit({jobId:payload.jobId,phase:'choosing',progress:0,bundleName,message:'Choose where to save the CuePack in the Save dialog.'});
    return new Promise(resolve=>pending.set(payload.jobId,resolve));
  },
  importProjectPack:async()=>({ok:false,cancelled:true}),
  onProjectPackProgress:f=>{listeners.add(f);return()=>listeners.delete(f);},
  cancelProjectPack:async id=>{cancelled.push(id);pending.get(id)?.({ok:false,cancelled:true});pending.delete(id);},
  revealInFolder:async()=>({ok:true})
};
const noop=()=>{};
function TestApp(){
  const pack=useProjectPack(()=>activePath,async()=>{});
  window.nativeExport=pack.exportPack;
  return <TopBar onNewProject={noop} onExportProject={pack.exportPack} onImportProject={pack.importPack}
    projectPackBusy={pack.busy} projectPackStatus={pack.status} onCancelProjectPack={pack.cancelPack}
    onToggleRecord={noop} onRecordSettings={noop} recordSettingsOpen={false} onImport={noop}
    onExport={noop} dockOpen={false} onToggleDock={noop} onOpenStudio={noop}/>;
}
createRoot(document.getElementById('root')).render(<TestApp/>);
const check=(yes,message)=>{if(!yes)throw Error(message);};
const wait=ms=>new Promise(r=>setTimeout(r,ms));
async function until(fn,label){for(let i=0;i<100;i++){if(fn())return;await wait(20);}throw Error(label);}
function clickExport(){
  const menu=document.querySelector('.project-pack-menu');menu.open=true;
  const button=menu.querySelector('.project-pack-options button');
  check(!button.disabled,'Export was disabled while another CuePack was running');button.click();
}
function setPicture(name){
  useProjectStore.setState({clips:[{id:name,name,kind:'text',trackId:'track-t1',startFrame:0,durationFrames:30,trimBefore:0,text:name}],assets:[],sequences:[]});
}
window.startTwo=async()=>{
  await until(()=>document.querySelector('.project-pack-menu'),'Project menu missing');
  setPicture('First edit'); clickExport();
  await until(()=>calls.length===1,'First Save dialog not requested');
  emit({jobId:calls[0].jobId,phase:'exporting',progress:31,bundleName:'First.CuePack',fileName:'first.mp4'});
  activePath='C:/Projects/Second/Second.cuetwin.json';setPicture('Second edit');
  await wait(40);clickExport();
  await until(()=>calls.length===2,'Second Save dialog not requested');
  emit({jobId:calls[1].jobId,phase:'exporting',progress:62,bundleName:'Second.CuePack',fileName:'second.mp4'});
  await until(()=>document.querySelectorAll('.notice-tray-item').length===2,'Both jobs must stay visible');
  const rows=[...document.querySelectorAll('.notice-tray-item')].map(e=>e.textContent);
  check(rows.some(t=>t.includes('First.CuePack')&&t.includes('31%')),'First progress was overwritten');
  check(rows.some(t=>t.includes('Second.CuePack')&&t.includes('62%')),'Second progress missing');
  check(calls[0].project.clips[0].text==='First edit','First snapshot changed with project tab');
  check(calls[1].project.clips[0].text==='Second edit','Second export has wrong snapshot');
  check(calls[0].projectPath!==calls[1].projectPath,'Second export has wrong project path');
  check(!document.querySelector('.toast'),'Transfer emitted a duplicate toast');
  return {dialogs:calls.length,rows};
};
window.finishCases=async()=>{
  const row=[...document.querySelectorAll('.notice-tray-item')].find(e=>e.textContent.includes('Second.CuePack'));
  row.querySelector('.notice-tray-close').click();
  await until(()=>useProjectTransfer.getState().jobs.some(j=>j.id===calls[1].jobId&&j.status==='cancelled'),'Second cancel not shown');
  check(cancelled.length===1&&cancelled[0]===calls[1].jobId,'Cancel targeted the wrong export');
  check(pending.has(calls[0].jobId),'Cancelling second stopped first');
  pending.get(calls[0].jobId)({ok:true,path:'C:/Exports/First.CuePack',fileCount:4});pending.delete(calls[0].jobId);
  await until(()=>document.body.textContent.includes('CuePack ready'),'First completion not shown');
  const first=[...document.querySelectorAll('.notice-tray-item')].find(e=>e.textContent.includes('First.CuePack'));
  first.querySelector('.notice-tray-close').click();
  await wait(40);
  check(useProjectTransfer.getState().jobs.length===1&&useProjectTransfer.getState().jobs[0].id===calls[1].jobId,'Dismiss removed another transfer');
  // Native File menu uses the same callback, and must start another job too.
  void window.nativeExport();
  await until(()=>calls.length===3,'Native File export was ignored');
  pending.get(calls[2].jobId)({ok:false,error:'Simulated missing source'});pending.delete(calls[2].jobId);
  await until(()=>document.body.textContent.includes('Simulated missing source'),'Per-job failure missing');
  check(listeners.size===0,'Finished jobs leaked progress subscriptions');
  return {independentCancel:true,independentDismiss:true,snapshotsIsolated:true,nativeMenu:true,errorsVisible:true};
};
`;
let done=false;
function finish(ok,detail){
  if(done)return;done=true;
  fs.writeFileSync(path.join(output,'result.json'),JSON.stringify({ok,detail,at:new Date().toISOString()},null,2));
  app.exit(ok?0:1);
}
setTimeout(()=>finish(false,'CuePack parallel UI test timed out'),30000).unref();
app.whenReady().then(async()=>{
  await build({stdin:{contents:source,resolveDir:root,loader:'tsx'},bundle:true,outdir:dir,
    entryNames:'test',platform:'browser',format:'iife',define:{'process.env.NODE_ENV':'"production"'}});
  fs.writeFileSync(path.join(dir,'test.html'),'<link rel="stylesheet" href="test.css"><div id="root"></div><script src="test.js"></script>');
  const win=new BrowserWindow({show:false,width:1600,height:700,webPreferences:{offscreen:true,backgroundThrottling:false}});
  await win.loadFile(path.join(dir,'test.html'));
  const started=await win.webContents.executeJavaScript('window.startTwo()',true);
  fs.writeFileSync(path.join(output,'two-exports.png'),(await win.webContents.capturePage()).toPNG());
  const completed=await win.webContents.executeJavaScript('window.finishCases()',true);
  finish(true,{...started,...completed});
}).catch(e=>finish(false,e.stack||String(e)));
