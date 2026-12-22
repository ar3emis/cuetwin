const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('fs'),{transformSync}=require('esbuild');
const mod={exports:{}};new Function('module','exports',transformSync(fs.readFileSync('src/media/videoSourceRange.ts','utf8'),{loader:'ts',format:'cjs'}).code)(mod,mod.exports);
test('source fragments use original timestamps, not short timeline duration',()=>{
 assert.equal(mod.exports.videoSourceRange('file:///recording.mp4',20340,103,210/103,30),'file:///recording.mp4#t=678.000000,685.000000');
 assert.equal(mod.exports.videoSourceRange('file:///recording.mp4#t=0',28800,50,1,30,true),'file:///recording.mp4#t=960.000000,960.033333');
});
test('preview keeps the same source across in-point, out-point and freeze edits',()=>{
 for (const trim of [0,20340,28800]) for (const duration of [50,103]) for (const freeze of [false,true]) {
  assert.equal(mod.exports.videoSourceRange('file:///recording.mp4#t=4,8',trim,duration,210/103,30,freeze,false),'file:///recording.mp4#t=0');
 }
});
