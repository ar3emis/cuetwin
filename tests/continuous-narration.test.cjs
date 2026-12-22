const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const {transformSync}=require('esbuild');
const mod={exports:{}};
new Function('module','exports',transformSync(fs.readFileSync('src/media/continuousNarration.ts','utf8'),{loader:'ts',format:'cjs',target:'es2022'}).code)(mod,mod.exports);
const {ContinuousNarration}=mod.exports;
class Context {
 currentTime=0;destination={};nodes=[];gains=[];
 constructor(options){this.options=options;Context.last=this;}
 async resume(){} async decodeAudioData(bytes){return {duration:new Uint8Array(bytes)[0]};}
 createBufferSource(){const source={connect(){},disconnect(){},addEventListener(){},start(...args){this.args=args;},stop(time){this.stopped=time;}};this.nodes.push(source);return source;}
 createGain(){const events=[];const gain={gain:{value:1,cancelScheduledValues(t){events.push(['cancel',t]);},setValueAtTime(v,t){events.push(['set',v,t]);},linearRampToValueAtTime(v,t){events.push(['ramp',v,t]);}},connect(){},disconnect(){},events};this.gains.push(gain);return gain;}
}
global.AudioContext=Context;
global.fetch=async url=>({ok:true,arrayBuffer:async()=>new Uint8Array([Number(url)]).buffer});
const sections=[{audio:'2',duration:2},{audio:'3',duration:3}];
test('saved narration splits preserve their gap and original source offset',async()=>{
 const audio=new ContinuousNarration([{audio:'10',duration:12,audioClips:[{start:0,trim:0,duration:2,volume:1},{start:3,trim:2,duration:8,volume:1}]}],e=>assert.fail(e));
 await audio.play(0,0);assert.deepEqual(Context.last.nodes.map(n=>n.args),[[.01,0,2],[3.01,2,8]]);audio.pause();
 await audio.play(0,4);assert.deepEqual(Context.last.nodes.at(-1).args,[.01,3,7]);audio.pause();
});
test('adjacent narration is scheduled on one sample clock before the boundary',async()=>{
 const audio=new ContinuousNarration(sections,e=>assert.fail(e));await audio.play(0,0);const ctx=Context.last;
 assert.equal(ctx.options.sampleRate,48000);assert.deepEqual(ctx.nodes.map(n=>n.args),[[.01,0,2],[2.01,0,3]]);
 ctx.currentTime=2.51;assert.equal(audio.position(1),.5);assert.equal(ctx.nodes.length,2);
 assert.ok(ctx.gains.every(g=>g.events.some(e=>e[0]==='ramp'&&e[1]===0)));
 audio.pause();assert.ok(ctx.nodes.every(n=>Math.abs(n.stopped-2.515)<1e-9));
});
test('cancelled pending start cannot restart speech after pause',async()=>{
 const audio=new ContinuousNarration(sections,e=>assert.fail(e));const pending=audio.play(0,0);audio.pause();await pending;
 assert.equal(Context.last.nodes.length,0);
});
test('seeking stops the old queue before starting one replacement voice',async()=>{
 const audio=new ContinuousNarration(sections,e=>assert.fail(e));await audio.play(0,0);const ctx=Context.last;ctx.currentTime=.5;
 await audio.play(1,1);assert.ok(ctx.nodes.slice(0,2).every(n=>n.stopped===.505));
 assert.deepEqual(ctx.nodes.at(-1).args,[.51,1,2]);audio.pause();
});
