// Isolated full-editor benchmark; the supplied project is read only.
// electron tests/editor-interaction.electron.cjs [--baseline] [--project file.json]
const { app, BrowserWindow } = require('electron');
const { build } = require('esbuild');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const assert = require('node:assert/strict');
const root = path.resolve(__dirname, '..');
const args = process.argv.slice(2);
const baseline = args.includes('--baseline');
const projectIndex = args.indexOf('--project');
const fixture = projectIndex < 0 ? null : JSON.parse(fs.readFileSync(args[projectIndex + 1], 'utf8'));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cuetwin-interaction-'));
const resultDir = path.join(root, 'scratch', 'editor-interaction');
let measuredResult;
app.setPath('userData', path.join(dir, 'profile'));
app.commandLine.appendSwitch('force-device-scale-factor', '1');
const source = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import App from './src/App';
import { useProjectStore as store } from './src/store/projectStore';
import './src/styles/app.css';
window.renderCounts = {};
window.textMeasurements = 0;
window.errors = [];
addEventListener('error', e => window.errors.push(e.message));
addEventListener('unhandledrejection', e => window.errors.push(String(e.reason)));
const wait = ms => new Promise(r => setTimeout(r, ms));
const painted = () => new Promise(r => requestAnimationFrame(() => setTimeout(r, 0)));
const stats = values => { const a = [...values].sort((a,b) => a-b); return {median:a[Math.floor(a.length/2)] || 0, p95:a[Math.floor(a.length*.95)] || 0, max:Math.max(0,...a)}; };
const fixture = ${JSON.stringify(fixture)};
createRoot(document.getElementById('root')).render(<App />);
window.prepare = async () => {
  await wait(1200);
  const s = store.getState();
  const tracks = [{id:'v', kind:'video', name:'V1'}, {id:'a', kind:'audio', name:'A1'}];
  const clips = fixture?.clips || Array.from({length:300}, (_,i) => ({id:'clip-'+i, name:'Title '+i,
    kind:'text', trackId:'v', startFrame:i*120, durationFrames:120, trimBefore:0, text:'Frame '+i}));
  store.setState({...fixture, clips, tracks:fixture?.tracks || tracks, assets:fixture?.assets || [],
    sequences:fixture?.sequences || [], transitions:fixture?.transitions || [],
    settings:{...s.settings, ...fixture?.settings}, playhead:0, zoom:.5, isPlaying:false, scrubbing:false,
    selectedClipId:null, selectedClipIds:[], selectedAssetId:null, magnet:false, relink:false});
  await wait(1000);
};
window.runPerformance = async () => {
  const s = store.getState();
  const before = {...window.renderCounts};
  const textBefore = window.textMeasurements;
  const calls = [], frames = [];
  s.setScrubbing(true);
  for(let i=1;i<=90;i++) {
    const start=performance.now(); s.setPlayhead(i); calls.push(performance.now()-start);
    await painted(); frames.push(performance.now()-start);
  }
  s.setScrubbing(false); await wait(150);
  const renders=Object.fromEntries(Object.entries(window.renderCounts).map(([k,v])=>[k,v-(before[k]||0)]));
  const textMeasurements=window.textMeasurements-textBefore;
  const transport = document.querySelector('.transport .primary');
  const start=performance.now(); transport.click(); await painted();
  const playPaint=performance.now()-start;
  await wait(300);
  const played=store.getState().playhead;
  const stop=performance.now(); transport.click(); await painted();
  const pausePaint=performance.now()-stop;
  const paused=store.getState().playhead;
  await wait(150);
  const held=store.getState().playhead === paused;

  // Dedicated lanes allow an actual move/trim without a neighbour correctly
  // clamping the gesture. Keep the rest of the large project mounted.
  const gestureClips=['video','audio'].map(kind=>({
    ...s.clips.find(c=>c.kind===kind), id:'bench-'+kind, kind, name:'Benchmark '+kind,
    trackId:'bench-'+kind, startFrame:120, durationFrames:180, trimBefore:0,
    linkId:undefined, syncGroupId:undefined,
  }));
  store.setState({clips:[...store.getState().clips,...gestureClips],zoom:.5,
    tracks:[...s.tracks, {id:'bench-video',kind:'video',name:'V99',hidden:true},
      {id:'bench-audio',kind:'audio',name:'A99',muted:true}]});
  await wait(500);

  // Synthetic pointer capture is stubbed only for dispatchEvent; production
  // pointer handlers and their scheduling run unchanged.
  Element.prototype.setPointerCapture = () => {};
  Element.prototype.releasePointerCapture = () => {};
  const pointer=(el,type,x,y,buttons=1)=>el.dispatchEvent(new PointerEvent(type,{bubbles:true,
    pointerId:1, pointerType:'mouse', button:0, buttons, clientX:x, clientY:y, altKey:true}));
  const gestures=[];
  for (const kind of ['scrub','move-video','trim-video','move-audio','trim-audio','panel']) {
    s.setPlayhead(0); await painted();
    const scroller=document.querySelector('.timeline-scroll');
    if(scroller) { scroller.scrollLeft=0; scroller.scrollTop=0; }
    await painted();
    const clip = document.querySelector('.clip[data-clip-id="bench-'+(kind.endsWith('audio')?'audio':'video')+'"]');
    const el = kind === 'scrub' ? document.querySelector('.playhead-handle')
      : kind === 'panel' ? document.querySelector('.resizer-horizontal')
      : kind.startsWith('trim') ? clip?.querySelector('.resize-handle.end') : clip;
    if(!el) throw Error('Missing gesture target: '+kind);
    el.scrollIntoView({block:'nearest', inline:'nearest'}); await painted();
    const r=el.getBoundingClientRect(), x=r.x+r.width/2, y=r.y+r.height/2;
    const clipId=clip.dataset.clipId;
    const original=store.getState().clips.find(c=>c.id===clipId);
    const panelHeight=document.querySelector('.timeline-shell').getBoundingClientRect().height;
    const changes=[]; let last=performance.now();
    const off=store.subscribe((next,prev)=>{
      if(kind==='scrub' ? next.playhead!==prev.playhead : next.clips!==prev.clips) {
        const now=performance.now(); changes.push(now-last); last=now;
      }
    });
    const gestureBefore={...window.renderCounts};
    pointer(el,'pointerdown',x,y); await painted();
    const direction=kind.startsWith('trim')?-1:1;
    for(let i=1;i<=45;i++) { pointer(el,'pointermove',kind==='panel'?x:x+i*2*direction,kind==='panel'?y-i*2:y); await painted(); }
    const liveAppRenders=(window.renderCounts.App||0)-(gestureBefore.App||0);
    pointer(el,'pointerup',kind==='panel'?x:x+90*direction,kind==='panel'?y-90:y,0); await painted(); off();
    const current=store.getState().clips.find(c=>c.id===clipId);
    gestures.push({kind, updates:changes.length, gaps:stats(changes.slice(1)),
      liveAppRenders,
      changed:kind==='panel' ? document.querySelector('.timeline-shell').getBoundingClientRect().height > panelHeight
        : kind==='scrub' ? store.getState().playhead > 0 : kind.startsWith('move')
        ? current.startFrame!==original.startFrame : current.durationFrames!==original.durationFrames,
      renders:Object.fromEntries(Object.entries(window.renderCounts).map(([k,v])=>[k,v-(gestureBefore[k]||0)]))});
    await wait(150);
  }
  return {calls:stats(calls),frames:stats(frames),renders,textMeasurements,transport:{playPaint,pausePaint,played,held},gestures,
    errors:window.errors,playerError:window.__cuetwinPlayerError || null};
};
`;
function finish(ok, detail) {
  fs.mkdirSync(resultDir, {recursive:true});
  fs.writeFileSync(path.join(resultDir, baseline ? 'baseline.json' : 'result.json'), JSON.stringify({ok,detail},null,2));
  console.log(JSON.stringify({ok,detail}));
  app.exit(ok?0:1);
}
setTimeout(()=>finish(false,'Editor test timed out'),60000).unref();
app.whenReady().then(async()=>{
  await build({stdin:{contents:source,resolveDir:root,loader:'tsx'},bundle:true,outdir:dir,entryNames:'test',
    platform:'browser',format:'iife',define:{'process.env.NODE_ENV':'"production"'},
    plugins:[{name:'render-counts',setup(builder){
      builder.onLoad({filter:/(?:App|Timeline|PreviewPanel|AIAssistant|MediaLibrary|TextCanvasEditor)\.tsx$/},({path:file})=>{
        const name=path.basename(file,'.tsx');
        let contents=fs.readFileSync(file,'utf8');
        const count=`window.renderCounts.${name}=(window.renderCounts.${name}||0)+1;`;
        if(name==='App') contents=contents.replace(/(export default function App\([^]*?\) \{)/,'$1'+count);
        else contents=contents.replace(new RegExp('(export const '+name+':[^]*?=> \\{)'), '$1'+count);
        if(name==='TextCanvasEditor') contents=contents.replace('const hr = host.getBoundingClientRect();','window.textMeasurements++; const hr = host.getBoundingClientRect();');
        return {contents,loader:'tsx'};
      });
    }}]});
  fs.writeFileSync(path.join(dir,'test.html'),'<link rel="stylesheet" href="test.css"><div id="root"></div><script src="test.js"></script>');
  const win=new BrowserWindow({show:false,width:1600,height:1000,webPreferences:{offscreen:true,
    backgroundThrottling:false,autoplayPolicy:'no-user-gesture-required'}});
  await win.loadFile(path.join(dir,'test.html'));
  await win.webContents.executeJavaScript('window.prepare()');
  win.webContents.debugger.attach('1.3');
  await win.webContents.debugger.sendCommand('Profiler.enable');
  await win.webContents.debugger.sendCommand('Profiler.start');
  const result=await win.webContents.executeJavaScript('window.runPerformance()',true);
  measuredResult=result;
  const {profile}=await win.webContents.debugger.sendCommand('Profiler.stop');
  fs.mkdirSync(resultDir,{recursive:true});
  fs.writeFileSync(path.join(resultDir,baseline?'baseline.cpuprofile':'result.cpuprofile'),JSON.stringify(profile));
  if(!baseline) {
    assert.equal(result.playerError,null);
    assert.deepEqual(result.errors,[]);
    assert.ok(result.transport.played>90,'Play must advance');
    assert.ok(result.transport.held,'Pause must hold');
    for(const gesture of result.gestures) {
      assert.ok(gesture.changed,gesture.kind+' must change the timeline');
      if(gesture.kind==='panel') assert.equal(gesture.liveAppRenders,0,'Resizing must not redraw the app on every move');
      else {
        assert.ok(gesture.updates>=40,gesture.kind+' must follow each painted pointer move');
        assert.ok(gesture.renders.MediaLibrary<=3,'Clip timing must not redraw the media library');
        assert.ok(gesture.renders.AIAssistant<=3,'Clip timing must not redraw the chat');
      }
    }
  }
  finish(true,result);
}).catch(error=>finish(false,{error:error.stack||String(error),metrics:measuredResult}));
