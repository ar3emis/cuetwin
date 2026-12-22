const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const {transformSync}=require('esbuild');
const mod={exports:{}};
new Function('module','exports',transformSync(fs.readFileSync('src/media/continuousVideo.ts','utf8'),{loader:'ts',format:'cjs',target:'es2022'}).code)(mod,mod.exports);
const {ContinuousVideo,mergePictureHolds}=mod.exports;
global.document={baseURI:'http://localhost/'};
global.requestAnimationFrame=fn=>setImmediate(fn);
class Video extends EventTarget {
  src='';readyState=0;seeking=false;paused=true;videoWidth=1920;videoHeight=1080;time=0;delay=1;seeks=0;events=true;
  requestVideoFrameCallback(fn){this.onFrame=fn;return 1;} cancelVideoFrameCallback(){}
  load(){setTimeout(()=>{this.readyState=2;if(this.events)this.dispatchEvent(new Event('loadedmetadata'));},this.delay);}
  pause(){this.paused=true;} async play(){this.paused=false;}
  get currentTime(){return this.time;}
  set currentTime(t){this.seeks++;this.seeking=true;setTimeout(()=>{this.time=t;this.seeking=false;this.readyState=2;if(this.events)this.dispatchEvent(new Event('seeked'));},this.delay);}
}
function setup(){
 const videos=[new Video(),new Video(),new Video()],draws=[],waits=[];
 const canvas={width:1920,height:1080,getContext:()=>({fillRect(){},drawImage(v,...bounds){draws.push({src:v.src,time:v.currentTime,bounds});}})};
 const player=new ContinuousVideo(videos,canvas,w=>waits.push(w),e=>assert.fail(e));
 return {player,videos,draws,waits};
}
const ranges=[{id:'a',url:'original-a.mp4',start:0,duration:30,trim:300,rate:1},{id:'b',url:'original-b.mp4',start:30,duration:30,trim:900,rate:1}];
test('paused video does not need a compositor callback; full frame is drawable',async()=>{
 const {player,draws}=setup();player.setRanges([ranges[0]],30);await player.update(0,false);
 assert.equal(draws.at(-1).time,10);assert.deepEqual(draws.at(-1).bounds,[0,0,1920,1080]);player.dispose();
});
test('cold cut retains the last good picture without interrupting the audio clock',async()=>{
 const {player,videos,draws,waits}=setup();player.setRanges([ranges[0]],30);await player.update(0,false);
 player.setRanges([ranges[1]],30);videos.forEach(v=>v.delay=25);const count=draws.length;
 const pending=player.update(30,true);assert.equal(waits.at(-1),false);assert.equal(draws.length,count);
 await pending;assert.equal(draws.at(-1).time,30);assert.equal(waits.at(-1),false);
 assert.equal(videos.filter(v=>!v.paused).length,1);assert.ok(videos.every(v=>v.muted&&v.volume===0));player.dispose();
});
test('ready frame completes even when metadata and seek events are missing',async()=>{
 const {player,videos,draws}=setup();videos.forEach(v=>v.events=false);player.setRanges([ranges[0]],30);
 await player.update(0,false);assert.equal(draws.at(-1).time,10);player.dispose();
});
test('normal playback never seeks on each arriving timeline frame',async()=>{
 const {player,videos}=setup();player.setRanges([ranges[0]],30);await player.update(0,true);
 const v=videos.find(v=>!v.paused), count=v.seeks;
 for(let f=1;f<15;f++){v.time=10+f/30-.1;await player.update(f,true);}
 assert.equal(v.seeks,count);assert.equal(v.paused,false);player.dispose();
});
test('a stale decoded picture is rejected even when the playback clock is at the requested time',async()=>{
 const {player,videos,draws}=setup();player.setRanges([ranges[0]],30);await player.update(0,true);
 const v=videos.find(v=>!v.paused), count=draws.length;
 v.time=10.1;v.onFrame(0,{mediaTime:0});await player.update(3,true);
 assert.equal(draws.length,count);
 v.onFrame(0,{mediaTime:10.1});assert.equal(draws.length,count+1);player.dispose();
});
test('paused stepping lands on the requested frame instead of accepting playback drift',async()=>{
 const {player,draws}=setup();player.setRanges([ranges[0]],30);await player.update(0,false);await player.update(1,false);
 assert.equal(draws.at(-1).time,10+1/30);player.dispose();
});
test('audio advancing during a cold seek does not turn a late picture into a playback failure',async()=>{
 const {player,videos,waits}=setup();videos.forEach(v=>v.delay=40);player.setRanges([ranges[0]],30);
 const pending=player.update(0,true);setTimeout(()=>void player.update(10,true),70);await pending;
 assert.equal(waits.at(-1),false);assert.equal(videos.filter(v=>!v.paused).length,1);player.dispose();
});
test('section change cancels incoming stale picture',async()=>{
 const {player,videos,draws}=setup();videos.forEach(v=>v.delay=15);player.setRanges([ranges[0]],30);
 const old=player.update(0,false);player.setRanges([ranges[1]],30);await player.update(30,false);await old;
 assert.ok(draws.every(d=>d.src.endsWith('original-b.mp4')));player.dispose();
});
test('saved hold shares its moving decoder and does not replay the range',()=>{
 const hold={...ranges[0],id:'hold',start:30,duration:60,trim:329,freeze:true};
 assert.deepEqual(mergePictureHolds([ranges[0],hold]),[{...ranges[0],duration:90,movingDuration:30}]);
});
test('equivalent clip objects from background probes do not cancel a pending seek',async()=>{
 const {player,videos,draws}=setup();videos.forEach(v=>v.delay=20);player.setRanges([ranges[0]],30);
 const pending=player.update(0,false);player.setRanges([{...ranges[0]}],30);await pending;
 assert.equal(draws.at(-1).time,10);player.dispose();
});
test('rapid seek to another cut rejects the older pending picture',async()=>{
 const {player,videos,draws}=setup();videos.forEach(v=>v.delay=20);player.setRanges(ranges,30);
 const old=player.update(0,false);await player.update(30,false);await old;
 assert.ok(draws.length>0);assert.ok(draws.every(d=>d.src.endsWith('original-b.mp4')));player.dispose();
});
