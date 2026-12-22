/** Production preview + timeline, with real decoded video and WebAudio.
 * Forced decoder waits and renderer stalls must not leave narration drifting.
 * Uses its own profile and generated media; does not touch the running editor.
 */
const { app, BrowserWindow } = require('electron');
const { build } = require('esbuild');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { pathToFileURL, fileURLToPath } = require('node:url');
const assert = require('node:assert/strict');
const root = path.resolve(__dirname, '..');
const rateTest = process.argv.includes('--rates');
const fixtureArg = process.argv.indexOf('--fixture');
const projectFixture = fixtureArg >= 0 ? JSON.parse(fs.readFileSync(process.argv[fixtureArg + 1], 'utf8')) : null;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cuetwin-playback-sync-'));
const resultPath = path.join(root, 'scratch', 'playback-sync', projectFixture ? 'fixture.json' : rateTest ? 'rates.json' : 'result.json');
app.setPath('userData', path.join(dir, 'profile'));
const ffmpeg = path.join(root, 'bundled-ffmpeg', 'ffmpeg.exe');
// Screen recordings can hold one source frame for a full second. Compare
// their decoded picture to actual presentation timestamps, not invented CFR.
const projectFrames = new Map();
for (const clip of projectFixture?.clips || []) {
  if (clip.kind !== 'video' || !clip.src || projectFrames.has(clip.src)) continue;
  const same = projectFixture.clips.filter(c=>c.kind==='video'&&c.src===clip.src);
  const fps = projectFixture.settings.fps;
  const from = Math.max(0,Math.min(...same.map(c=>c.trimBefore/fps))-2);
  const to = Math.max(...same.map(c=>(c.trimBefore+c.durationFrames*(c.playbackRate||1))/fps))+2;
  const out = execFileSync(path.join(root,'bundled-ffmpeg','ffprobe.exe'),['-v','error',
    '-read_intervals',from+'%'+to,'-select_streams','v:0','-show_frames',
    '-show_entries','frame=best_effort_timestamp_time','-of','json',fileURLToPath(clip.src)],{windowsHide:true});
  projectFrames.set(clip.src,JSON.parse(out).frames.map(f=>Number(f.best_effort_timestamp_time)));
}
const video = path.join(dir, 'clock.mp4');
const audio = path.join(dir, 'clock.wav');
execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=30', '-t', '24', '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '15', '-pix_fmt', 'yuv420p', video], { windowsHide: true });
execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-t', '24', audio], { windowsHide: true });
const fixture = { video: pathToFileURL(video).href, audio: pathToFileURL(audio).href };

// Observes the actual composition clock and audio output. The final gain is
// muted only after the analyser, so tests measure sound without playing it.
const probe = `
import { Internals as SyncInternals } from 'remotion';
function SyncProbe() {
  const shared = React.useContext(SyncInternals.SharedAudioContext);
  const buffering = React.useContext(SyncInternals.BufferingContextReact);
  const frame = useCurrentFrame();
  React.useLayoutEffect(() => {
    window.syncProbe = { ...window.syncProbe, shared, buffering, frame };
  });
  React.useEffect(() => {
    if (!shared?.audioContext || !shared.gainNode) return;
    const analyser = shared.audioContext.createAnalyser();
    const mute = shared.audioContext.createGain(); mute.gain.value = 0;
    shared.gainNode.disconnect(); shared.gainNode.connect(analyser);
    analyser.connect(mute); mute.connect(shared.audioContext.destination);
    window.syncProbe.analyser = analyser;
    return () => { analyser.disconnect(); mute.disconnect(); };
  }, [shared?.audioContext, shared?.gainNode]);
  return null;
}
`;

const source = `
import React from 'react';
import {createRoot} from 'react-dom/client';
import {PreviewPanel} from './src/components/PreviewPanel';
import {Timeline} from './src/components/Timeline';
import {useProjectStore} from './src/store/projectStore';
import {isSeekGateOpen} from './src/media/playbackHold';
import './src/styles/app.css';
const media = ${JSON.stringify(fixture)};
const initial = useProjectStore.getState();
const tracks = [{id:'v',name:'V1',kind:'video',locked:false,muted:false},
  {id:'a',name:'A1',kind:'audio',locked:false,muted:false}];
const clips = [
  ...[0,180,360,540].map((start, i) => ({id:'v'+i, kind:'video', trackId:'v', name:'Picture '+i,
    startFrame:start,durationFrames:180,trimBefore:start,src:media.video,volume:0})),
  {id:'a0',kind:'audio',trackId:'a',name:'Tone',startFrame:0,durationFrames:720,trimBefore:0,src:media.audio,volume:1}
];
useProjectStore.setState({clips,tracks,assets:[],sequences:[],transitions:[],
  settings:{...initial.settings,fps:30,width:640,height:360}, playhead:0,isPlaying:false,
  selectedClipId:null,selectedClipIds:[],selectedAssetId:null,activeSequenceId:'sync',zoom:1});
const records = [];
const originalSource = AudioContext.prototype.createBufferSource;
AudioContext.prototype.createBufferSource = function() {
  const source = originalSource.call(this), context = this;
  const start = source.start.bind(source), stop = source.stop.bind(source);
  const record = {source,context,when:Infinity,offset:0,duration:0,stop:Infinity};
  source.start = (when=0,offset=0,duration) => {
    Object.assign(record,{when,offset,duration}); records.push(record);
    return duration === undefined ? start(when,offset) : start(when,offset,duration);
  };
  source.stop = (when=context.currentTime) => { record.stop = when; return stop(when); };
  return source;
};
createRoot(document.getElementById('root')).render(<><PreviewPanel/><Timeline/></>);
const wait = ms => new Promise(r=>setTimeout(r,ms));
const samples = [];
function measure(label) {
  const state = useProjectStore.getState(), probe = window.syncProbe;
  const time = probe.shared.audioContext.currentTime;
  const active = records.filter(r=>r.context===probe.shared.audioContext && r.when<=time && time<r.stop
    && time<r.when+r.duration/r.source.playbackRate.value);
  const live = active.at(-1);
  const picture = state.clips.find(c=>c.kind==='video'&&c.startFrame<=state.playhead&&c.startFrame+c.durationFrames>state.playhead);
  const v = [...document.querySelectorAll('video[data-timeline-clip]')]
    .find(v=>v.dataset.timelineClip===picture?.id);
  const audioTime = live ? live.offset+(time-live.when)*live.source.playbackRate.value : null;
  const data = new Float32Array(2048); probe.analyser?.getFloatTimeDomainData(data);
  const rms = Math.sqrt(data.reduce((s,v)=>s+v*v,0)/data.length);
  const painted = Number(v?.dataset.decodedTime);
  const range = document.querySelector('.preview-scrubber-range');
  const marker = document.querySelector('.playhead');
  const markerX = marker ? new DOMMatrix(getComputedStyle(marker).transform).m41 : NaN;
  const row = {label,frame:state.playhead,compositionFrame:probe.frame,audioTime,videoTime:painted,
    videoCurrent:v?.currentTime,buffering:probe.buffering.buffering.current,gate:isSeekGateOpen(),
    playing:state.isPlaying,contextState:probe.shared.audioContext.state,rms,
    rangeFrame:Number(range?.value),markerX,plans:records.length,activeSources:active.length,
    clip:picture?.id,rate:picture?.playbackRate||1,
    fps:state.settings.fps,
    audioClips:state.clips.filter(c=>c.kind==='audio'&&(c.volume??1)>0&&c.startFrame<=state.playhead&&c.startFrame+c.durationFrames>state.playhead)
      .map(c=>({start:c.startFrame,end:c.startFrame+c.durationFrames,trim:c.trimBefore,rate:c.playbackRate||1})),
    expectedVideo:picture?(picture.trimBefore+(picture.freeze?0:state.playhead-picture.startFrame)*(picture.playbackRate||1))/state.settings.fps:null};
  samples.push(row); return row;
}
async function sampleFor(label, ms) {
  const until = performance.now()+ms;
  while(performance.now()<until) {await wait(60);measure(label);}
}
window.run = async () => {
  for(let i=0;i<100;i++) {
    if(window.syncProbe?.analyser && document.querySelector('video[data-frame-accepted="true"]')) break;
    await wait(50);
  }
  initial.setPlaying(true);
  await sampleFor('steady',1800);
  const hold = window.syncProbe.buffering.addBlock({id:'simulated-slow-decode'});
  await wait(200); const before = measure('buffer-start');
  await sampleFor('buffered',1900);
  const after = measure('buffer-end');
  hold.unblock();
  await sampleFor('resumed',1200);
  const target = document.querySelector('video[data-timeline-clip="v0"]');
  if(target) target.currentTime = Math.max(0,target.currentTime-.7);
  await sampleFor('video-recovery',1000);
  const blockedAt = performance.now();
  while(performance.now()-blockedAt<450) {} // audio thread keeps running
  await sampleFor('renderer-recovery',1100);
  // Seek during playback, including across a cut and back.
  initial.setScrubbing(true); initial.setPlayhead(330); await wait(180);
  initial.setScrubbing(false); initial.setPlaying(true);
  await sampleFor('seek-forward',1700);
  initial.setScrubbing(true); initial.setPlayhead(75); await wait(180);
  initial.setScrubbing(false); initial.setPlaying(true);
  await sampleFor('seek-back',1200);
  initial.setPlaying(false); await wait(250);
  const paused = measure('paused');
  await wait(1650); const stillPaused = measure('still-paused');
  return {samples,before,after,paused,stillPaused,error:window.__cuetwinPlayerError||null};
};
window.runRates = async () => {
  const rates = [7.66,3.3,.01,1];
  const duration = 150;
  useProjectStore.setState({settings:{...initial.settings,fps:60,width:640,height:360},
    clips:[...rates.map((rate,i)=>({id:'rate'+i,kind:'video',trackId:'v',name:'Rate '+rate,
      startFrame:i*duration,durationFrames:duration,trimBefore:i===2?60:0,
      playbackRate:rate,freeze:i===3,src:media.video,volume:0})),
      {...clips.at(-1),durationFrames:600}],playhead:0,isPlaying:false});
  await wait(500);
  initial.setPlaying(true);
  const started = performance.now();
  await sampleFor('rates',11500);
  initial.setPlaying(false);
  return {samples,elapsed:(performance.now()-started)/1000,error:window.__cuetwinPlayerError||null};
};
window.runFixture = async () => {
  useProjectStore.setState({...${JSON.stringify(projectFixture)},playhead:0,isPlaying:false});
  await wait(1000);
  initial.setPlaying(true);
  await sampleFor('fixture',11500);
  initial.setPlaying(false);
  return {samples,error:window.__cuetwinPlayerError||null};
};
`;

let measured;
function finish(ok, detail) {
  fs.mkdirSync(path.dirname(resultPath), {recursive:true});
  fs.writeFileSync(resultPath, JSON.stringify({ok,detail,at:new Date().toISOString()},null,2));
  app.exit(ok ? 0 : 1);
}
setTimeout(()=>finish(false,'Playback sync test timed out'),60000).unref();
app.whenReady().then(async()=>{
  await build({stdin:{contents:source,resolveDir:root,loader:'tsx'},bundle:true,outdir:dir,
    entryNames:'test',platform:'browser',format:'iife',define:{'process.env.NODE_ENV':'"production"'},
    plugins:[{name:'observe-composition',setup(b){
      b.onLoad({filter:/[/\\]remotion[/\\]Composition\.tsx$/},args=>({
        contents:fs.readFileSync(args.path,'utf8').replace('<PlaybackAudioRuntime />','<PlaybackAudioRuntime /><SyncProbe />')+probe,
        loader:'tsx',resolveDir:path.dirname(args.path)}));
    }}]});
  fs.writeFileSync(path.join(dir,'test.html'),'<link rel="stylesheet" href="test.css"><div id="root"></div><script src="test.js"></script>');
  const win = new BrowserWindow({show:false,width:1280,height:900,
    webPreferences:{offscreen:true,backgroundThrottling:false,autoplayPolicy:'no-user-gesture-required'}});
  win.webContents.setFrameRate(60);
  await win.loadFile(path.join(dir,'test.html'));
  measured = await win.webContents.executeJavaScript(projectFixture?'window.runFixture()':rateTest?'window.runRates()':'window.run()',true);
  if (projectFixture) {
    assert.equal(measured.error,null);
    const rows=measured.samples.filter(s=>s.frame>30);
    assert.ok(rows.at(-1).frame/rows.at(-1).fps>=10,'Real footage did not keep playing');
    assert.ok(rows.filter(s=>s.buffering).length<rows.length*.15,'Real footage repeatedly buffered');
    assert.ok(rows.at(-1).plans<=projectFixture.clips.filter(c=>c.kind==='audio').length*2+2,'Real narration repeatedly restarted');
    const voice=rows.filter(s=>s.audioClips.length===1&&s.frame>s.audioClips[0].start+12&&s.frame<s.audioClips[0].end-12&&!s.buffering);
    assert.ok(voice.length>30,'Not enough narrated playback');
    assert.ok(voice.every(s=>s.activeSources===1),'Real narration dropped or played twice');
    assert.ok(voice.every(s=>Math.abs((s.audioTime-s.audioClips[0].trim/s.fps)/s.audioClips[0].rate+s.audioClips[0].start/s.fps-s.frame/s.fps)<.15),'Real narration lost sync');
    const pictures=rows.filter(s=>!s.buffering&&Number.isFinite(s.videoTime));
    assert.ok(pictures.length>=rows.length*.9,'Missing decoded pictures');
    const incorrect=pictures.filter(s=>{
      const clip=projectFixture.clips.find(c=>c.id===s.clip);
      const tolerance=Math.max(.08,.16*s.rate);
      const earliest=projectFrames.get(clip.src).findLast(t=>t<=s.expectedVideo-tolerance);
      return Math.abs(s.videoCurrent-s.expectedVideo)>tolerance
        || s.videoTime<(earliest??0)-.00001 || s.videoTime>s.expectedVideo+tolerance;
    });
    assert.ok(incorrect.length<pictures.length*.05,'Real picture lost sync');
    return finish(true,measured);
  }
  if (rateTest) {
    assert.equal(measured.error,null);
    const rows=measured.samples.filter(s=>s.frame>15&&s.frame<590);
    assert.ok(measured.samples.at(-1).frame>=590,'Rate playback stalled: '+measured.samples.at(-1).frame);
    assert.ok(rows.every(s=>s.activeSources<=1),'Narration played twice');
    assert.ok(rows.at(-1).plans<=6,'Narration repeatedly restarted: '+rows.at(-1).plans);
    assert.ok(rows.filter(s=>s.buffering).length<rows.length*.15,'Preview repeatedly buffered');
    for(const clip of ['rate0','rate1','rate2','rate3']) {
      const part=rows.filter(s=>s.clip===clip).slice(4);
      assert.ok(part.length>=5,clip+': insufficient playback');
      assert.ok(part.every(s=>Math.abs(s.videoTime-s.expectedVideo)<Math.max(.08,.16*s.rate)),clip+': wrong decoded picture');
    }
    return finish(true,measured);
  }
  assert.equal(measured.error,null);
  assert.ok(Math.abs(measured.after.frame-measured.before.frame)<=1,'Playhead advanced during buffering');
  // A suspended AudioContext retains its analyser's last block. That cached
  // waveform is not sound advancing at the device.
  assert.ok(measured.samples.filter(s=>s.label==='buffered').every(s=>s.contextState==='suspended'||s.rms<.001),'Audio ran while picture was buffering');
  assert.ok(measured.samples.filter(s=>s.label==='buffered').every(s=>s.playing),'Buffering changed user playback intent');
  assert.equal(measured.stillPaused.frame,measured.paused.frame,'Pause moved the timeline');
  assert.ok(measured.stillPaused.contextState==='suspended'||measured.stillPaused.rms<.001,'Recovery timer woke paused audio');
  const stats = {};
  for(const label of ['steady','resumed','video-recovery','renderer-recovery','seek-forward','seek-back']) {
    const rows = measured.samples.filter(s=>s.label===label).slice(4).filter(s=>!s.buffering&&!s.gate);
    assert.ok(rows.length>=4,label+': insufficient advancing frames');
    const audio = rows.filter(s=>s.audioTime!==null);
    assert.ok(rows.every(s=>s.activeSources<=1),label+': narration played twice');
    assert.ok(audio.length>=rows.length*.8,label+': narration did not resume');
    const worstAudio = Math.max(...audio.map(s=>Math.abs(s.audioTime-s.frame/30)));
    const worstPicture = Math.max(...rows.map(s=>Math.abs(s.videoTime-s.frame/30)));
    assert.ok(worstAudio<.15,label+': audio drift '+worstAudio);
    assert.ok(worstPicture<.17,label+': decoded video drift '+worstPicture);
    assert.ok(rows.every(s=>Math.abs(s.rangeFrame-s.frame)<=1),label+': preview timer differs from timeline');
    assert.ok(rows.every(s=>Math.abs(s.compositionFrame-s.frame)<=1),label+': composition differs from timeline');
    assert.ok(rows.at(-1).frame>rows[0].frame,label+': playback did not advance');
    stats[label]={worstAudio,worstPicture,samples:rows.length};
  }
  // Both ruler and track playheads use the same store-to-pixel mapping.
  const points=measured.samples.filter(s=>s.frame>0&&s.markerX>0&&!s.gate);
  const ratio=points[0].markerX/points[0].frame;
  assert.ok(points.every(s=>Math.abs(s.markerX-s.frame*ratio)<.1),'Timeline marker lags the transport');
  finish(true,{stats,...measured});
}).catch(e=>finish(false,{error:e.stack||String(e),measured}));
