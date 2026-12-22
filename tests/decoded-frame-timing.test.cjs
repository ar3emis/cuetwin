const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const {transformSync}=require('esbuild');
const m={exports:{}};
new Function('module','exports',transformSync(fs.readFileSync('src/media/decodedFrameTiming.ts','utf8'),{loader:'ts',format:'cjs'}).code)(m,m.exports);
const {decodedFrameMatches:valid,heldFrameMatches:held}=m.exports;
test('a source poster cannot become valid just because the playback clock has sought',()=>{
 assert.equal(valid(0,172.5,172.5,185.2,false),false);
 assert.equal(valid(0,172.5,172.5,185.2,true),false);
 assert.equal(valid(172.5,172.5,172.5,185.2,false),true);
 assert.equal(valid(172.5,172.5,172.5,185.2,true),true);
 assert.equal(valid(185.2,185.2,172.5,185.2,false),true);
 assert.equal(valid(185.3,185.3,172.5,185.2,false),false);
 assert.equal(valid(180,172.5,172.5,185.2,false),false);
});
test('preview playback allows a wider decoder-vs-clock slack so a lagging tag stays on screen',()=>{
 assert.equal(valid(172.7,172.5,172.5,185.2,false),true);
 assert.equal(valid(172.9,172.5,172.5,185.2,false),false);
 assert.equal(valid(172.9,172.5,172.5,185.2,false,0.75),true);
});

// A screen capture is variable-frame-rate: the picture on screen is the last frame at or before the clock.
test('a held frame just before the in-point is the right picture once the seek has settled',()=>{
 // Real case: clip in-point 733 s, the decoder presents the frame stamped 732.9667.
 assert.equal(valid(732.966667,733,733,745,false,0.75),false);
 assert.equal(held(732.966667,733,733,745,false,4),true);
});
test('a frame held across a long gap is accepted when the clock is on the playhead',()=>{
 assert.equal(valid(3000,3031,0,5524,false,0.75),false);
 assert.equal(held(3000,3031,3031,5524,false,4),true);
});
test('a held frame is refused while the seek is still running or the tag has no data',()=>{
 assert.equal(held(732.9,733,733,745,true,4),false);
 assert.equal(held(732.9,733,733,745,false,1),false);
});
test('the file-start poster and frames from the future are never a held frame',()=>{
 // Poster at 0 while the tag clock is still parked at the in-point, not on the playhead.
 assert.equal(held(0,172.5,180,185.2,false,4),false);
 // A frame stamped after the clock is another moment.
 assert.equal(held(733.5,733,733,745,false,4),false);
 // Past the clip's out-point.
 assert.equal(held(746,745,745,745.5,false,4),false);
});
