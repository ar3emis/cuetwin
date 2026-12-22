const { app, BrowserWindow } = require('electron');
const { buildSync } = require('esbuild');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const baseline = process.argv.includes('--baseline');
const bundleIndex = process.argv.indexOf('--bundle');
const rendererBundle = bundleIndex >= 0 ? process.argv[bundleIndex + 1] : null;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cuetwin-drag-history-'));
app.setPath('userData', path.join(dir, 'profile'));
app.commandLine.appendSwitch('force-device-scale-factor', '1');
const source = `
import React from 'react';
import {createRoot} from 'react-dom/client';
import {Timeline} from './src/components/Timeline';
import {useProjectStore as store} from './src/store/projectStore';
import './src/styles/app.css';
const painted = () => new Promise(resolve => requestAnimationFrame(() => setTimeout(resolve, 0)));
const tracks = [{id:'v',kind:'video',name:'V1'}, {id:'a',kind:'audio',name:'A1'}];
const initialClips = ['video','audio'].map(kind=>({id:kind,kind,name:kind,trackId:kind==='audio'?'a':'v',startFrame:60,durationFrames:90,trimBefore:0,volume:1}));
const reset = () => {
  store.getState().clearTimelineDragPreview();
  store.setState({clips:initialClips.map(c=>({...c})),tracks,assets:[],sequences:[],transitions:[],dividers:[],past:[],future:[],playhead:0,zoom:2,magnet:false,relink:false,isPlaying:false,scrubbing:false,selectedClipId:null,selectedClipIds:[]});
};
reset();
createRoot(document.getElementById('root')).render(<Timeline/>);
Element.prototype.setPointerCapture = () => {};
Element.prototype.releasePointerCapture = () => {};
const pointer = (el,type,x,y,buttons=1) => el.dispatchEvent(new PointerEvent(type,{bubbles:true,pointerId:1,pointerType:'mouse',button:0,buttons,clientX:x,clientY:y,altKey:true}));
async function drag(kind, burst, end='pointerup', immediate=false) {
  const el=document.querySelector('[data-clip-id="'+kind+'"]');
  const r=el.getBoundingClientRect(), x=r.x+r.width/2, y=r.y+r.height/2;
  pointer(el,'pointerdown',x,y); if(!immediate) await painted();
  for(let i=1;i<=60;i++) {
    pointer(el,'pointermove',x+i,y);
    if(!burst) await painted();
  }
  if(!immediate) await painted();
  if(end==='blur') window.dispatchEvent(new Event('blur'));
  else pointer(el,end,x+60,y,0);
  await painted();
}
window.runHistoryCases=async()=>{
  await painted(); await painted();
  const cases=[];
  for(const kind of ['video','audio']) for(const burst of [false,true]) {
    reset(); await painted();
    const before=JSON.stringify(store.getState().clips);
    await drag(kind,burst);
    const state=store.getState(), after=JSON.stringify(state.clips);
    const history=state.past.length;
    state.undo(); const undone=JSON.stringify(store.getState().clips);
    state.redo(); const redone=JSON.stringify(store.getState().clips);
    cases.push({kind,burst,history,changed:before!==after,undoRestoresStart:undone===before,redoRestoresEnd:redone===after});
  }
  reset(); await painted();
  const before=JSON.stringify(store.getState().clips);
  await drag('video',true);
  const first=JSON.stringify(store.getState().clips);
  await drag('video',true);
  const second=JSON.stringify(store.getState().clips);
  const history=store.getState().past.length;
  store.getState().undo(); const backToFirst=JSON.stringify(store.getState().clips)===first;
  store.getState().undo(); const backToStart=JSON.stringify(store.getState().clips)===before;
  store.getState().redo(); const forwardToFirst=JSON.stringify(store.getState().clips)===first;
  store.getState().redo(); const forwardToSecond=JSON.stringify(store.getState().clips)===second;
  cases.push({kind:'two-separate-drags',history,backToFirst,backToStart,forwardToFirst,forwardToSecond});
  reset(); await painted();
  const el=document.querySelector('[data-clip-id="video"]');
  const r=el.getBoundingClientRect();
  pointer(el,'pointerdown',r.x+r.width/2,r.y+r.height/2); await painted();
  pointer(el,'pointerup',r.x+r.width/2,r.y+r.height/2,0); await painted();
  cases.push({kind:'click',history:store.getState().past.length});
  for(const end of ['pointercancel','blur']) {
    reset(); await painted();
    const before=JSON.stringify(store.getState().clips);
    await drag('video',true,end);
    const first=JSON.stringify(store.getState().clips);
    await drag('audio',true);
    const second=JSON.stringify(store.getState().clips);
    const history=store.getState().past.length;
    store.getState().undo(); const backToFirst=JSON.stringify(store.getState().clips)===first;
    store.getState().undo(); const backToStart=JSON.stringify(store.getState().clips)===before;
    store.getState().redo(); const forwardToFirst=JSON.stringify(store.getState().clips)===first;
    store.getState().redo(); const forwardToSecond=JSON.stringify(store.getState().clips)===second;
    cases.push({kind:'two-separate-drags',end,history,backToFirst,backToStart,forwardToFirst,forwardToSecond});
  }
  for(const kind of ['video','audio']) {
    reset(); await painted();
    const before=JSON.stringify(store.getState().clips);
    await drag(kind,true,'pointerup',true);
    const state=store.getState(), after=JSON.stringify(state.clips), history=state.past.length;
    state.undo(); const undone=JSON.stringify(store.getState().clips);
    state.redo(); const redone=JSON.stringify(store.getState().clips);
    cases.push({kind,burst:true,immediate:true,history,changed:before!==after,undoRestoresStart:undone===before,redoRestoresEnd:redone===after});
  }
  reset();
  store.setState({relink:true,clips:initialClips.map(c=>({...c,linkId:'linked-av'}))});
  await painted();
  const linkedBefore=JSON.stringify(store.getState().clips);
  await drag('video',true);
  const linkedAfter=JSON.stringify(store.getState().clips);
  const linkedState=store.getState(), linkedHistory=linkedState.past.length;
  const linkedTogether=linkedState.clips[0].startFrame===linkedState.clips[1].startFrame && linkedState.clips[0].startFrame!==60;
  linkedState.undo(); const linkedUndone=JSON.stringify(store.getState().clips);
  linkedState.redo(); const linkedRedone=JSON.stringify(store.getState().clips);
  cases.push({kind:'linked-av',history:linkedHistory,changed:linkedTogether,undoRestoresStart:linkedUndone===linkedBefore,redoRestoresEnd:linkedRedone===linkedAfter});
  return cases;
};
`;
if(rendererBundle) {
  fs.copyFileSync(rendererBundle,path.join(dir,'bundle.js'));
  fs.copyFileSync(`${rendererBundle}.css`,path.join(dir,'test.css'));
  const helpers=source.replace(/^import[^\n]*\n/gm,'').replace("createRoot(document.getElementById('root')).render(<Timeline/>);",'');
  fs.writeFileSync(path.join(dir,'test.js'),"import './bundle.js';\nconst store=window.__dragHistoryStore;\n"+helpers);
} else {
  const build=buildSync({stdin:{contents:source,resolveDir:root,loader:'tsx'},bundle:true,write:false,outdir:dir,entryNames:'test',platform:'browser',format:'iife',define:{'process.env.NODE_ENV':'"production"'}});
  for(const file of build.outputFiles) fs.writeFileSync(file.path,file.contents);
}
fs.writeFileSync(path.join(dir,'test.html'),'<link rel="stylesheet" href="test.css"><style>body{margin:0}#root{height:500px}</style><div id="root"></div><script type="module" src="test.js"></script>');
const result=path.join(root,'scratch',baseline?'drag-history-baseline.json':'drag-history-result.json');
let finished=false;
function finish(ok,detail){if(finished)return;finished=true;fs.writeFileSync(result,JSON.stringify({ok,detail},null,2));console.log(JSON.stringify({ok,detail}));app.exit(ok?0:1)}
app.whenReady().then(async()=>{
  const win=new BrowserWindow({show:false,width:1400,height:600,webPreferences:{offscreen:true,backgroundThrottling:false}});
  await win.loadFile(path.join(dir,'test.html'));
  const cases=await win.webContents.executeJavaScript('window.runHistoryCases()',true);
  const ok=cases.every(c=>c.kind==='click'?c.history===0:c.kind==='two-separate-drags'?c.history===2&&c.backToFirst&&c.backToStart&&c.forwardToFirst&&c.forwardToSecond:c.history===1&&c.changed&&c.undoRestoresStart&&c.redoRestoresEnd);
  finish(baseline||ok,cases);
}).catch(error=>finish(false,error.stack||String(error)));
setTimeout(()=>finish(false,'Drag history test timed out'),45000).unref();
