const {app,BrowserWindow}=require('electron');
const {build}=require('esbuild');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const root=path.resolve(__dirname,'..');
const baseline=process.argv.includes('--baseline');
const bundleIndex=process.argv.indexOf('--bundle');
const rendererBundle=bundleIndex>=0?process.argv[bundleIndex+1]:null;
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'cuetwin-global-export-'));
app.setPath('userData',path.join(dir,'profile'));
app.commandLine.appendSwitch('force-device-scale-factor','1');
const setup=`
window.exportFixture=[
 {id:'queued',status:'queued',progress:0,message:'Waiting...',fileName:'Second.mp4',projectPath:'D:/Projects/Two.cuetwin.json'},
 {id:'done',status:'done',progress:100,message:'Ready',fileName:'Earlier.mp4',projectPath:'D:/Projects/Other.cuetwin.json'},
 {id:'running',status:'rendering',progress:37,message:'Encoding...',fileName:'Trailer.mp4',projectPath:'D:/Projects/One.cuetwin.json'},
];
window.exportListeners=new Set(); window.exportRequests=[];
window.exportSnapshot=[];
window.cuetwin={
 listExportJobs: path=>{window.exportRequests.push(path||'');return new Promise(resolve=>window.resolveExportList=resolve);},
 onExportJobs: listener=>{window.exportListeners.add(listener);return()=>window.exportListeners.delete(listener);},
};
localStorage.setItem('cuetwin_opened_path','D:/Projects/One.cuetwin.json');
window.emitExports=jobs=>{window.exportSnapshot=jobs;for(const listener of window.exportListeners)listener(jobs);};
`;
const source=`
import React from 'react';
import {createRoot} from 'react-dom/client';
import {NoticeTray} from './src/components/NoticeTray';
import {useProjectStore as store} from './src/store/projectStore';
import './src/styles/app.css';
const root=createRoot(document.getElementById('root'));
const render=()=>root.render(<NoticeTray/>);
render();
const wait=()=>new Promise(resolve=>requestAnimationFrame(()=>setTimeout(resolve,0)));
const chip=()=>document.querySelector('.notice-tray-chip');
window.runGlobalExportCases=async()=>{
 const checks=[];
 const check=(name,ok)=>checks.push({name,ok:!!ok});
 await wait(); await wait();
 window.resolveExportList({ok:true,jobs:window.exportFixture});
 await wait();
 check('requests global export queue',window.exportRequests.every(path=>path===''));
 check('shows filename and percentage with other notices',chip()?.textContent.includes('Trailer.mp4')&&chip()?.textContent.includes('37%'));
 check('tray stays collapsed when exports appear',!document.querySelector('.notice-tray-dropdown')&&chip()?.getAttribute('aria-expanded')==='false');
 chip().click();await wait();
 check('shows project and filename for each export',document.body.textContent.includes('Earlier.mp4 - Other')&&document.body.textContent.includes('Trailer.mp4 - One'));
 check('store follows running export before queued jobs',store.getState().exportJob.id==='running'&&store.getState().exportJob.progress===37);
 document.body.dispatchEvent(new MouseEvent('mousedown',{bubbles:true})); await wait();
 localStorage.setItem('cuetwin_opened_path','D:/Projects/Unrelated.cuetwin.json');render();await wait();
 check('progress survives another project',chip()?.textContent.includes('37%'));
 check('project switch keeps subscription',window.exportRequests.length===1&&window.exportListeners.size===1);
 const newer=window.exportFixture.map(job=>job.id==='running'?{...job,progress:68}:job);
 window.emitExports(newer);await wait();
 check('background progress updates on other project',chip()?.textContent.includes('68%'));
 const pct=document.querySelector('.notice-tray-chip-status');
 const cr=chip()?.getBoundingClientRect(),pr=pct?.getBoundingClientRect();
 check('percentage remains visible in narrow tray',!!pr&&pr.width>10&&pr.left>=cr.left&&pr.right<=cr.right);
 chip().click();await wait();
 const completed=newer.map(job=>job.id==='running'?{...job,status:'done',progress:100}:job);
 window.emitExports(completed);await wait();
 check('finished export stays visible on other project',document.body.textContent.includes('Trailer.mp4 - One')&&document.body.textContent.includes('Export successful'));
 const queued=[{id:'only',status:'queued',progress:0,message:'Waiting...',fileName:'Queued.mp4',projectPath:'D:/Projects/One.cuetwin.json'}];
 window.emitExports(queued);await wait();
 check('queued export always shows zero percent',chip()?.textContent.includes('0.0%'));
 document.body.dispatchEvent(new MouseEvent('mousedown',{bubbles:true}));await wait();
 window.emitExports([{...queued[0],status:'done',progress:100,message:'Ready'}]);await wait();
 check('finished export stays collapsed and says so on the chip',!document.querySelector('.notice-tray-dropdown')&&chip()?.getAttribute('aria-expanded')==='false'&&chip()?.textContent.includes('Export ready'));
 window.emitExports([{...queued[0],status:'error',progress:0,message:'Encoder failed'}]);await wait();
 check('failed export stays collapsed and says so on the chip',!document.querySelector('.notice-tray-dropdown')&&chip()?.textContent.includes('Export failed'));
 const hidden=[{...queued[0],dismissed:true}];
 window.emitExports(hidden);await wait();
 check('dismissed exports stay hidden',!chip());
 root.unmount();await wait();
 const nextRoot=createRoot(document.getElementById('root'));
 nextRoot.render(<NoticeTray/>);await wait();await wait();
 const resolveStale=window.resolveExportList;
 window.emitExports(newer);await wait();
 resolveStale({ok:true,jobs:window.exportFixture});await wait();
 check('late snapshot cannot roll progress back',chip()?.textContent.includes('68%'));
 check('export after an empty queue starts collapsed',!document.querySelector('.notice-tray-dropdown')&&chip()?.getAttribute('aria-expanded')==='false');
 document.body.dispatchEvent(new MouseEvent('mousedown',{bubbles:true}));await wait();
 chip().click();await wait();
 return checks;
};
`;
async function prepareRenderer(){
if(rendererBundle){
 fs.copyFileSync(rendererBundle,path.join(dir,'bundle.js'));
 fs.copyFileSync(`${rendererBundle}.css`,path.join(dir,'test.css'));
 const helpers=source.replace(/^import[^\n]*\n/gm,'').replace("const root=createRoot(document.getElementById('root'));",'const root=window.__noticeTestRoot;').replace('root.render(<NoticeTray/>)','root.render(window.__noticeTestElement())').replace("const nextRoot=createRoot(document.getElementById('root'));","const nextRoot=window.__noticeTestCreateRoot(document.getElementById('root'));").replace('nextRoot.render(<NoticeTray/>)','nextRoot.render(window.__noticeTestElement())');
 fs.writeFileSync(path.join(dir,'test.js'),"import './bundle.js';\nconst store=window.__noticeTestStore;\n"+helpers);
}else{
 const plugins=baseline?[{name:'baseline',setup(build){build.onLoad({filter:/NoticeTray\.tsx$/},()=>({contents:fs.readFileSync(path.join(root,'scratch','NoticeTray.before-global.tsx'),'utf8'),loader:'tsx'}));}}]:[];
 const built=await build({stdin:{contents:source,resolveDir:root,loader:'tsx'},bundle:true,write:false,outdir:dir,entryNames:'test',platform:'browser',format:'iife',define:{'process.env.NODE_ENV':'"production"'},plugins});
 for(const file of built.outputFiles)fs.writeFileSync(file.path,file.contents);
}
fs.writeFileSync(path.join(dir,'test.html'),'<link rel="stylesheet" href="test.css"><style>body{margin:20px}.notice-tray{width:150px}</style><script>'+setup+'</script><div id="root"></div><script type="module" src="test.js"></script>');
}
const resultPath=path.join(root,'scratch',baseline?'global-export-baseline.json':'global-export-result.json');
let finished=false;
function finish(ok,detail){if(finished)return;finished=true;fs.writeFileSync(resultPath,JSON.stringify({ok,detail},null,2));console.log(JSON.stringify({ok,detail}));app.exit(ok?0:1)}
app.whenReady().then(async()=>{
 await prepareRenderer();
 const win=new BrowserWindow({show:false,width:700,height:620,webPreferences:{offscreen:true,backgroundThrottling:false}});
 win.webContents.on('console-message',(...args)=>{
  const message=args[0]?.message||args[2];
  if(message)console.log('Renderer: '+message);
 });
 await win.loadFile(path.join(dir,'test.html'));
 const checks=await win.webContents.executeJavaScript('window.runGlobalExportCases()',true);
 fs.writeFileSync(path.join(root,'scratch',baseline?'global-export-baseline.png':'global-export-result.png'),(await win.webContents.capturePage()).toPNG());
 finish(baseline||checks.every(check=>check.ok),checks);
}).catch(error=>finish(false,error.stack||String(error)));
setTimeout(()=>finish(false,'Global export test timed out'),30000).unref();
