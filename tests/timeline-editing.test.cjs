const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');
const { buildSync } = require('esbuild');
const bundled = buildSync({entryPoints:[path.join(__dirname,'../src/store/projectStore.ts')],bundle:true,platform:'node',format:'cjs',write:false});
const compiled = new Module(path.join(__dirname,'timeline-store.cjs'),module);
compiled.filename = path.join(__dirname,'timeline-store.cjs');
compiled._compile(bundled.outputFiles[0].text,compiled.filename);
const {useProjectStore:store, applyTrackFlags, muteDuplicateVideoSound, clipAtSourceEnd, resetSequenceHistoryForTests} = compiled.exports;
const clip=(id,kind,start,duration,extra={})=>({id,kind,startFrame:start,durationFrames:duration,trackId:kind==='audio'?'a':'v',trimBefore:0,volume:1,name:id,...extra});
const picture=()=>clip('picture','video',100,300,{syncGroupId:'scene'});
const voice=()=>clip('voice','audio',130,60,{syncGroupId:'scene',assetId:'narration'});
function setup(clips,extra={}){
  if (typeof resetSequenceHistoryForTests === 'function') resetSequenceHistoryForTests();
  store.setState({clips,tracks:[{id:'v',kind:'video'},{id:'a',kind:'audio'}],selectedClipId:null,selectedClipIds:[],transitions:[],dividers:[],relink:true,magnet:false,zoom:1,playhead:0,past:[],future:[],assets:[],sequences:[{id:'sequence-root',name:'Timeline 1',role:'timeline',tracks:[],clips:[],transitions:[],dividers:[]}],...extra});
}
const get=id=>store.getState().clips.find(c=>c.id===id);
test('Play at the last picture restarts this section',()=>{
 setup([clip('video','video',0,120)],{playhead:119,isPlaying:false,activeSequenceId:'sequence-root'});
 store.getState().setPlaying(true);
 assert.equal(store.getState().playhead,0);
 assert.equal(store.getState().isPlaying,true);
 store.getState().setPlaying(false);
 store.getState().setPlayhead(118);
 store.getState().setPlaying(true);
 assert.equal(store.getState().playhead,118,'Play before the end stays at the chosen frame');
});
test('narration follows footage when Relink is on',()=>{
 setup([picture(),voice(),clip('other','audio',800,40)],{magnet:true,relink:true});
 store.getState().moveClip('picture',200); store.getState().finishClipMove('picture');
 assert.equal(get('picture').startFrame,200);
 assert.equal(get('voice').startFrame,230);
 assert.equal(get('other').startFrame,800, 'unrelated later audio is not packed');
});
test('Relink off moves picture alone',()=>{setup([picture(),voice()],{relink:false});store.getState().moveClip('picture',200);assert.equal(get('voice').startFrame,130);});
test('dragging narration does not shove the picture',()=>{setup([picture(),voice()]);store.getState().moveClip('voice',0);assert.equal(get('picture').startFrame,100);assert.equal(get('voice').startFrame,0);});
test('a locked companion prevents a partial group move',()=>{setup([picture(),voice()],{tracks:[{id:'v',kind:'video'},{id:'a',kind:'audio',locked:true}]});store.getState().moveClip('picture',200);assert.equal(get('picture').startFrame,100);assert.equal(get('voice').startFrame,130);});
test('narration keeps its independent trim length',()=>{setup([picture(),voice()]);store.getState().resizeClip('picture',400);assert.equal(get('voice').durationFrames,60);});
test('ordinary linked audio still follows a video move',()=>{setup([clip('v','video',100,300,{linkId:'av'}),clip('a','audio',100,300,{linkId:'av'})]);store.getState().moveClip('v',200);assert.equal(get('a').startFrame,200);});
test('trimming a video does not trim linked audio on another track',()=>{setup([clip('v','video',100,300,{linkId:'av'}),clip('a','audio',100,300,{linkId:'av'})]);store.getState().resizeClip('v',250);assert.equal(get('v').durationFrames,250);assert.equal(get('a').durationFrames,300);});

test('a locked audio track does not block trimming the picture',()=>{setup([clip('v','video',100,300,{linkId:'av'}),clip('a','audio',100,300,{linkId:'av'})],{tracks:[{id:'v',kind:'video'},{id:'a',kind:'audio',locked:true}]});store.getState().resizeClip('v',250);assert.equal(get('v').durationFrames,250);assert.equal(get('a').durationFrames,300);});
test('subframe pointer movement does not rebuild the timeline',()=>{setup([picture()]);const before=store.getState().clips;store.getState().resizeClip('picture',300.1,100.1,0.1);assert.equal(store.getState().clips,before);});
test('splitting a narrated picture assigns cues to the correct half',()=>{
 setup([picture(),voice(),clip('later','audio',300,30,{syncGroupId:'scene'})],{selectedClipId:'picture',playhead:250});
 store.getState().splitClipAtPlayhead();const right=store.getState().selectedClipId;store.getState().moveClip(right,500);
 assert.equal(get('picture').startFrame,100);assert.equal(get('voice').startFrame,130);assert.equal(get('later').startFrame,550);
});
test('splitting a selected video does not blade overlapping audio',()=>{
 setup([clip('v','video',0,100,{linkId:'av'}),clip('a','audio',0,100,{linkId:'av'})],{selectedClipId:'v',selectedClipIds:['v'],playhead:40,relink:true});
 store.getState().splitClipAtPlayhead();
 assert.equal(store.getState().clips.filter((c)=>c.kind==='audio').length,1);
 assert.equal(get('a').durationFrames,100);
 assert.equal(store.getState().clips.filter((c)=>c.kind==='video').length,2);
});
test('splitting with video and audio selected still blades both',()=>{
 setup([clip('v','video',0,100,{linkId:'av'}),clip('a','audio',0,100,{linkId:'av'})],{selectedClipId:'v',selectedClipIds:['v','a'],playhead:40,relink:true});
 store.getState().splitClipAtPlayhead();
 assert.equal(store.getState().clips.filter((c)=>c.kind==='audio').length,2);
 assert.equal(store.getState().clips.filter((c)=>c.kind==='video').length,2);
});
test('undo after switching timelines still restores a cut on the original timeline', () => {
  setup(
    [clip('v1', 'video', 0, 100), clip('v2', 'video', 100, 100)],
    {
      magnet: false,
      relink: false,
      selectedClipId: 'v1',
      selectedClipIds: ['v1'],
      activeSequenceId: 'main',
      sequences: [
        { id: 'main', name: 'Main', clips: [], tracks: [], transitions: [] },
        {
          id: 'section-1',
          name: 'Section 1',
          role: 'section',
          clips: [clip('inner', 'video', 0, 80)],
          tracks: [{ id: 'v', kind: 'video' }],
          transitions: [],
        },
      ],
    },
  );
  store.getState().cutSelected();
  assert.equal(get('v1'), undefined);
  store.getState().switchSequence('section-1');
  store.getState().undo();
  assert.equal(store.getState().clips.some((c) => c.id === 'inner'), true, 'section undo stack starts empty');
  store.getState().switchSequence('main');
  store.getState().undo();
  assert.equal(get('v1').startFrame, 0, 'cut on Main is still undoable after visiting a section');
  assert.equal(get('v2').startFrame, 100);
});

test('growing a nested section with magnet on shifts later Main video and audio', () => {
  setup(
    [
      clip('sec', 'compound', 0, 80, { sequenceId: 'section-1' }),
      clip('laterV', 'video', 80, 80),
      clip('laterA', 'audio', 80, 50),
    ],
    {
      magnet: true,
      relink: true,
      activeSequenceId: 'main',
      tracks: [
        { id: 'v', kind: 'video' },
        { id: 'a', kind: 'audio' },
      ],
      sequences: [
        {
          id: 'main',
          name: 'Main',
          role: 'timeline',
          clips: [],
          tracks: [
            { id: 'v', kind: 'video' },
            { id: 'a', kind: 'audio' },
          ],
          transitions: [],
        },
        {
          id: 'section-1',
          name: 'Section 1',
          role: 'section',
          parentSequenceId: 'main',
          clips: [clip('inner', 'video', 0, 80)],
          tracks: [
            { id: 'v', kind: 'video' },
            { id: 'a', kind: 'audio' },
          ],
          transitions: [],
        },
      ],
    },
  );
  store.getState().switchSequence('section-1');
  store.getState().appendClips([clip('added', 'video', 80, 40)]);
  store.getState().switchSequence('main');
  assert.equal(get('sec').durationFrames, 120, 'section holder grows to inner length');
  assert.equal(get('laterV').startFrame, 120, 'later picture moves instead of overlapping');
  assert.equal(get('laterA').startFrame, 120, 'later narration follows the picture');
  const v = store.getState().clips.filter((c) => c.trackId === 'v').sort((a, b) => a.startFrame - b.startFrame);
  assert.equal(v[0].startFrame + v[0].durationFrames, v[1].startFrame, 'Main A-roll abuts');
});

test('growing a nested section with magnet off leaves later Main clips in place', () => {
  setup(
    [
      clip('sec', 'compound', 0, 80, { sequenceId: 'section-1' }),
      clip('laterV', 'video', 80, 80),
    ],
    {
      magnet: false,
      relink: false,
      activeSequenceId: 'main',
      tracks: [
        { id: 'v', kind: 'video' },
        { id: 'a', kind: 'audio' },
      ],
      sequences: [
        {
          id: 'main',
          name: 'Main',
          role: 'timeline',
          clips: [],
          tracks: [
            { id: 'v', kind: 'video' },
            { id: 'a', kind: 'audio' },
          ],
          transitions: [],
        },
        {
          id: 'section-1',
          name: 'Section 1',
          role: 'section',
          parentSequenceId: 'main',
          clips: [clip('inner', 'video', 0, 80)],
          tracks: [{ id: 'v', kind: 'video' }],
          transitions: [],
        },
      ],
    },
  );
  store.getState().switchSequence('section-1');
  store.getState().appendClips([clip('added', 'video', 80, 40)]);
  store.getState().switchSequence('main');
  assert.equal(get('sec').durationFrames, 120);
  assert.equal(get('laterV').startFrame, 80, 'magnet off does not shove later picture');
});

test('magnet paste inserts and shifts later video and audio', () => {
  setup(
    [
      clip('keepV', 'video', 0, 100),
      clip('keepA', 'audio', 0, 80),
    ],
    { magnet: true, relink: false, playhead: 0 },
  );
  store.setState({
    clipClipboard: [
      clip('pasteV', 'video', 0, 50),
      clip('pasteA', 'audio', 0, 40),
    ],
  });
  store.getState().pasteClipboard();
  const v = store.getState().clips.filter((c) => c.kind === 'video').sort((a, b) => a.startFrame - b.startFrame);
  const a = store.getState().clips.filter((c) => c.kind === 'audio').sort((a, b) => a.startFrame - b.startFrame);
  assert.equal(v[0].durationFrames, 50);
  assert.equal(v[0].startFrame, 0);
  assert.equal(get('keepV').startFrame, 50, 'existing picture moves right');
  assert.equal(a[0].durationFrames, 40);
  assert.equal(a[0].startFrame, 0);
  assert.equal(get('keepA').startFrame, 40, 'existing audio moves right');
});

test('switching timelines isolates edits and preserves links through save and reload',()=>{
 setup([picture(),voice()],{activeSequenceId:'aura',sequences:[{id:'aura',name:'Aura',clips:[],tracks:[],transitions:[]},{id:'worldgen',name:'WorldGen',clips:[clip('wg','video',0,200)],tracks:[{id:'v',kind:'video'}],transitions:[]}]});
 store.getState().switchSequence('worldgen');store.getState().moveClip('wg',50);store.getState().switchSequence('aura');assert.equal(get('picture').startFrame,100);store.getState().moveClip('picture',200);assert.equal(get('voice').startFrame,230);store.getState().switchSequence('worldgen');assert.equal(get('wg').startFrame,50);
 const s=store.getState();store.getState().hydrate(JSON.parse(JSON.stringify(s)));store.getState().switchSequence('aura');assert.equal(get('voice').syncGroupId,'scene');assert.equal(get('voice').startFrame,230);
});
test('hydrate strips chapter label tracks and images',()=>{
 const tracks=[
  {id:'v',name:'V1',kind:'video',locked:false,muted:false},
  {id:'wg-label',name:'Chapter labels',kind:'video',locked:false,muted:false},
  {id:'a',name:'A1',kind:'audio',locked:false,muted:false},
 ];
 setup([
  clip('keep','video',0,100,{assetId:'shot',trackId:'v'}),
  clip('ch','image',0,90,{assetId:'wg-label-01',trackId:'wg-label',name:'Chapter 01'}),
 ],{
  magnet:false,
  relink:true,
  tracks,
  assets:[
   {id:'shot',name:'shot.mp4',kind:'video',path:'G:\\\\x\\\\shot.mp4',url:'file:///x/shot.mp4',durationFrames:100,thumbColor:'#000'},
   {id:'wg-label-01',name:'Chapter 01',kind:'image',path:'G:\\\\x\\\\chapter-01.svg',url:'file:///x/chapter-01.svg',durationFrames:90,thumbColor:'#000'},
  ],
 });
 const s=store.getState();
 store.getState().hydrate(JSON.parse(JSON.stringify({...s,tracks,assets:s.assets,clips:s.clips,magnet:false,relink:true})));
 assert.equal(store.getState().tracks.some((t)=>t.id==='wg-label'||/chapter/i.test(t.name)),false);
 assert.equal(store.getState().assets.some((a)=>/chapter/i.test(a.name)),false);
 assert.equal(store.getState().clips.some((c)=>c.id==='ch'),false);
 assert.ok(store.getState().clips.some((c)=>c.id==='keep'));
});
test('Relink packs later audio when video gaps are closed',()=>{
 setup([
  clip('v1','video',0,100),
  clip('v2','video',200,100),
  clip('a1','audio',0,80),
  clip('a2','audio',200,80),
 ],{magnet:true,relink:true});
 store.getState().closeGapsOnTrack('v');
 assert.equal(get('v2').startFrame,100);
 assert.equal(get('a2').startFrame,100);
 assert.equal(get('a1').startFrame,0);
});
test('Relink off leaves later audio put when video gaps are closed',()=>{
 setup([
  clip('v1','video',0,100),
  clip('v2','video',200,100),
  clip('a2','audio',200,80),
 ],{magnet:true,relink:false});
 store.getState().closeGapsOnTrack('v');
 assert.equal(get('v2').startFrame,100);
 assert.equal(get('a2').startFrame,200);
});
test('turning magnet on packs A-roll gaps',()=>{
 setup([
  clip('v1','video',0,100),
  clip('v2','video',200,100),
 ],{magnet:false,relink:true});
 store.getState().setMagnet(true);
 assert.equal(get('v2').startFrame,100);
 assert.equal(get('v1').startFrame,0);
});
test('in-point trim holds the out-point during drag and packs on release',()=>{
 setup([
  clip('v1','video',0,100),
  clip('v2','video',100,100),
  clip('v3','video',200,100),
 ],{magnet:true,relink:false,selectedClipId:'v2'});
 store.getState().resizeClip('v2', 70, 130, 30);
 assert.equal(get('v1').startFrame, 0);
 assert.equal(get('v1').durationFrames, 100, 'previous clip is not shrunk or grown');
 assert.equal(get('v2').startFrame, 130, 'the edge follows the pointer while dragging');
 assert.equal(get('v2').durationFrames, 70);
 assert.equal(get('v3').startFrame, 200, 'the out-point stays fixed during the drag');
 store.getState().finishClipResize('v2', 'start');
 assert.equal(get('v2').startFrame, 100);
 assert.equal(get('v3').startFrame, 170);
});
test('in-point extend stops at a neighbour when earlier footage cannot move left',()=>{
 setup([
  clip('v1','video',0,100,{trimBefore:0}),
  clip('v2','video',100,100,{trimBefore:40,assetId:'source'}),
  clip('v3','video',200,100),
 ],{magnet:true,relink:false,selectedClipId:'v2',assets:[{id:'source',kind:'video',durationFrames:300}]});
 store.getState().resizeClip('v2', 130, 70, 10);
 assert.equal(get('v1').durationFrames, 100, 'previous clip keeps its length');
 assert.equal(get('v1').startFrame + get('v1').durationFrames, get('v2').startFrame, 'still joined to previous');
 assert.equal(get('v2').startFrame, 100);
 assert.equal(get('v2').durationFrames, 100, 'blocked movement keeps the out-point');
 assert.equal(get('v2').trimBefore, 40, 'blocked movement cannot silently change the source content');
 assert.equal(get('v3').startFrame, 200);
});

test('in-point extend moves earlier footage left when there is room',()=>{
 setup([
  clip('v1','video',50,100),
  clip('v2','video',150,100,{trimBefore:40,assetId:'source'}),
  clip('v3','video',250,100),
 ],{magnet:true,relink:false,assets:[{id:'source',kind:'video',durationFrames:300}]});
 store.getState().resizeClip('v2',130,120,10);
 assert.equal(get('v1').startFrame,20);
 assert.equal(get('v2').startFrame,120);
 assert.equal(get('v2').durationFrames,130);
 assert.equal(get('v2').trimBefore,10);
 assert.equal(get('v3').startFrame,250,'the out-point and following clip stay fixed');
});
test('magnet off cannot extend a clip into a neighbor',()=>{
 setup([
  clip('v1','video',0,100),
  clip('v2','video',100,100,{trimBefore:40}),
 ],{magnet:false,relink:false,selectedClipId:'v2'});
 store.getState().resizeClip('v2', 130, 70, 10);
 assert.equal(get('v2').startFrame, 100, 'left edge stays at the previous out-point');
 assert.equal(get('v2').durationFrames, 100);
 assert.equal(get('v1').durationFrames, 100);
 store.getState().resizeClip('v1', 150);
 assert.equal(get('v1').durationFrames, 100, 'right edge cannot grow without a gap');
});
test('magnet off can shrink an in-point without a gap',()=>{
 setup([
  clip('v1','video',0,100),
  clip('v2','video',100,100),
 ],{magnet:false,relink:false,selectedClipId:'v2'});
 store.getState().resizeClip('v2', 70, 130, 30);
 assert.equal(get('v2').startFrame, 130);
 assert.equal(get('v2').durationFrames, 70);
 assert.equal(get('v1').durationFrames, 100);
});
test('magnet off can extend into a gap on either end',()=>{
 setup([
  clip('v1','video',0,80),
  clip('v2','video',120,80,{trimBefore:40}),
 ],{magnet:false,relink:false});
 store.getState().resizeClip('v2', 100, 100, 20);
 assert.equal(get('v2').startFrame, 100);
 assert.equal(get('v2').durationFrames, 100);
 assert.equal(get('v1').durationFrames, 80);
 store.getState().resizeClip('v1', 100);
 assert.equal(get('v1').durationFrames, 100);
 assert.equal(get('v1').startFrame + get('v1').durationFrames, get('v2').startFrame);
});
test('magnet off gap fill does not move far clips past the gap',()=>{
 setup([
  clip('v1','video',0,80),
  clip('far','video',390,60),
  clip('far2','video',460,40),
 ],{magnet:false,relink:false});
 store.getState().resizeClip('v1', 200);
 assert.equal(get('v1').durationFrames, 200, 'clip grows into the empty gap');
 assert.equal(get('far').startFrame, 390, 'far clip past the gap stays put');
 assert.equal(get('far2').startFrame, 460, 'clips after that also stay put');
 // Growing all the way to the far neighbour hard-stops at its in-point.
 store.getState().resizeClip('v1', 500);
 assert.equal(get('v1').durationFrames, 390, 'hard-stop at the next neighbour');
 assert.equal(get('far').startFrame, 390);
});

test('deleting audio keeps other takes on their current channels', () => {
  setup(
    [
      clip('block', 'audio', 0, 100, { trackId: 'a', preferredTrackId: 'a' }),
      clip('take', 'audio', 40, 80, { trackId: 'a2', preferredTrackId: 'a' }),
    ],
    { magnet: false, relink: false, tracks: audioTracks() },
  );
  assert.equal(get('take').trackId, 'a2');
  assert.equal(get('take').preferredTrackId, 'a');
  store.setState({ selectedClipId: 'block', selectedClipIds: ['block'] });
  store.getState().deleteSelected();
  assert.equal(get('block'), undefined);
  assert.equal(get('take').trackId, 'a2', 'audio stays on its current channel when a gap opens');
  assert.equal(get('take').preferredTrackId, 'a');
  assert.equal(get('take').startFrame, 40);
});

test('Relink spill keeps its channel when the overlap clears', () => {
  setup(
    [
      clip('v1', 'video', 0, 100, { linkId: 'p1' }),
      clip('a1', 'audio', 0, 120, { linkId: 'p1' }),
      clip('v2', 'video', 100, 100, { linkId: 'p2' }),
      clip('a2', 'audio', 100, 80, { linkId: 'p2' }),
    ],
    { magnet: true, relink: true },
  );
  store.getState().resizeClip('v1', 40);
  assert.equal(get('a2').startFrame, 40, 'audio follows picture time');
  assert.notEqual(get('a2').trackId, get('a1').trackId, 'a2 spills off a1');
  const spilledOn = get('a2').trackId;
  assert.equal(get('a2').preferredTrackId || 'a', 'a', 'home stays A1 after spill');
  // Open A1 under a2 by shortening a1 in place, then drop-finish a2 to re-resolve.
  store.setState({
    clips: store.getState().clips.map((c) =>
      c.id === 'a1' ? { ...c, durationFrames: 30 } : c,
    ),
  });
  store.getState().beginClipMoveDrag();
  store.getState().moveClip('a2', 40);
  store.getState().finishClipMove('a2', 40);
  assert.equal(get('a2').startFrame, 40);
  assert.equal(get('a2').trackId, spilledOn, 'audio does not jump channels on drop');
  assert.notEqual(spilledOn, 'a');
});

test('deleting V1 keeps spilled video on V2 when its old home lane opens', () => {
  setup(
    [
      clip('base', 'video', 0, 200, { trackId: 'v', preferredTrackId: 'v' }),
      clip('overlay', 'video', 50, 80, { trackId: 'v2', preferredTrackId: 'v' }),
    ],
    {
      magnet: false,
      relink: false,
      tracks: videoStack(),
    },
  );
  assert.equal(get('overlay').trackId, 'v2');
  store.setState({ selectedClipId: 'base', selectedClipIds: ['base'] });
  store.getState().deleteSelected();
  assert.equal(get('base'), undefined);
  assert.equal(get('overlay').trackId, 'v2', 'spilled video stays on V2 when V1 opens');
  assert.equal(get('overlay').preferredTrackId, 'v');
  assert.equal(get('overlay').startFrame, 50);
});

for (const kind of ['video', 'image', 'compound']) {
  for (const magnet of [false, true]) {
    for (const relink of [false, true]) {
      for (const ripple of [false, true]) {
        test(`V1 delete preserves V2 ${kind} clips (magnet ${magnet}, relink ${relink}, ripple ${ripple})`, () => {
          const overlays = [
            clip('overlay', kind, 50, 80, { trackId: 'v2', preferredTrackId: 'v' }),
            clip('later-overlay', kind, 350, 40, { trackId: 'v2', preferredTrackId: 'v' }),
          ];
          setup([
            clip('before', 'video', 0, 100),
            clip('gone', 'video', 100, 100),
            clip('next', 'video', 200, 100),
            ...overlays,
          ], { magnet, relink, tracks: videoStack(), selectedClipId: 'gone', selectedClipIds: ['gone'] });
          const tracks = store.getState().tracks;
          store.getState().deleteSelected(ripple);
          assert.equal(get('gone'), undefined);
          for (const overlay of overlays) assert.deepEqual(get(overlay.id), overlay);
          assert.equal(store.getState().tracks, tracks, 'delete keeps the video lanes');
        });
      }
    }
  }
}

for (const action of ['move', 'trim']) {
  test(`${action} on V1 keeps spilled V2 video on its current lane`, () => {
    const overlay = clip('overlay', 'video', 50, 80, { trackId: 'v2', preferredTrackId: 'v' });
    setup([clip('base', 'video', 0, 200), overlay], { magnet: false, relink: false, tracks: videoStack() });
    if (action === 'move') {
      store.getState().beginClipMoveDrag();
      store.getState().moveClip('base', 200);
      store.getState().finishClipMove('base', 0);
    } else {
      store.getState().resizeClip('base', 40);
      store.getState().finishClipResize('base', 'end');
    }
    assert.deepEqual(get('overlay'), overlay);
  });
}

test('nudging spilled V2 video keeps its current lane when V1 is free', () => {
  setup([clip('overlay', 'video', 50, 80, { trackId: 'v2', preferredTrackId: 'v' })], {
    magnet: false, relink: false, tracks: videoStack(),
  });
  store.getState().beginClipMoveDrag();
  store.getState().moveClip('overlay', 70);
  store.getState().finishClipMove('overlay', 50);
  assert.equal(get('overlay').trackId, 'v2');
  assert.equal(get('overlay').startFrame, 70);
});

test('trimming stacked audio keeps its out-point and moves to a free channel', () => {
  setup([
    clip('bed', 'audio', 0, 1000),
    clip('take', 'audio', 100, 100, { assetId: 'take-source' }),
    clip('parked', 'audio', 300, 40, { trackId: 'a2', preferredTrackId: 'a' }),
  ], { relink: false, tracks: audioTracks(), assets: [{ id: 'take-source', kind: 'audio', durationFrames: 100 }] });
  store.getState().resizeClip('take', 80, 120, 20);
  store.getState().finishClipResize('take', 'start');
  assert.equal(get('take').startFrame, 120);
  assert.equal(get('take').durationFrames, 80);
  assert.equal(get('take').trimBefore, 20);
  assert.equal(get('take').trackId, 'a2');
  assert.equal(get('bed').startFrame, 0);
  assert.equal(get('parked').trackId, 'a2');
});

test('shrinking audio leaves unrelated clips in place even when a home gap opens', () => {
  setup([
    clip('trim', 'audio', 0, 100),
    clip('parked', 'audio', 70, 50, { trackId: 'a2', preferredTrackId: 'a' }),
  ], { relink: false, tracks: audioTracks() });
  store.getState().resizeClip('trim', 40);
  store.getState().finishClipResize('trim', 'end');
  assert.equal(get('trim').startFrame, 0);
  assert.equal(get('parked').startFrame, 70);
  assert.equal(get('parked').trackId, 'a2');
});

test('audio out-point expansion keeps the requested length on a free channel', () => {
  setup([clip('trim', 'audio', 0, 40), clip('next', 'audio', 70, 50)], { relink: false });
  store.getState().resizeClip('trim', 100);
  store.getState().finishClipResize('trim', 'end');
  assert.equal(get('trim').durationFrames, 100);
  assert.notEqual(get('trim').trackId, 'a');
  assert.equal(get('next').startFrame, 70);
  assert.equal(get('next').trackId, 'a');
});

test('audio drag moves to a free channel during the drag, before release', () => {
  setup([
    clip('moving', 'audio', 0, 60),
    clip('blocker', 'audio', 100, 100),
  ], { magnet: false, relink: false, tracks: audioTracks() });
  store.getState().beginClipMoveDrag();
  store.getState().moveClip('moving', 120, 'a');
  assert.equal(get('moving').startFrame, 120);
  assert.notEqual(get('moving').trackId, get('blocker').trackId);
  store.getState().finishClipMove('moving', 0);
  assert.equal(get('moving').startFrame, 120);
  assert.notEqual(get('moving').trackId, get('blocker').trackId);
});

test('audio drag creates a channel only when every existing one is occupied', () => {
  setup([
    clip('moving', 'audio', 0, 60),
    clip('a1', 'audio', 100, 100),
    clip('a2', 'audio', 100, 100, { trackId: 'a2' }),
  ], { magnet: false, relink: false, tracks: audioTracks() });
  store.getState().beginClipMoveDrag();
  store.getState().moveClip('moving', 120, 'a');
  assert.equal(get('moving').startFrame, 120);
  assert.equal(store.getState().tracks.filter(t => t.kind === 'audio').length, 3);
  assert.notEqual(get('moving').trackId, 'a');
  assert.notEqual(get('moving').trackId, 'a2');
});

test('audio drag reuses an earlier free channel before creating a new one', () => {
  setup([
    clip('moving', 'audio', 0, 60, { trackId: 'a3' }),
    clip('a2', 'audio', 100, 100, { trackId: 'a2' }),
    clip('a3', 'audio', 100, 100, { trackId: 'a3' }),
  ], { magnet: false, relink: false,
    tracks: [...audioTracks(), { id: 'a3', kind: 'audio', name: 'A3' }] });
  store.getState().beginClipMoveDrag();
  store.getState().moveClip('moving', 120, 'a3');
  assert.equal(get('moving').trackId, 'a');
  assert.equal(store.getState().tracks.filter(t => t.kind === 'audio').length, 3);
});

test('Relink audio follows a moved picture onto a free channel during the drag', () => {
  setup([
    clip('picture-1', 'video', 0, 100, { linkId: 'pair-1' }),
    clip('sound-1', 'audio', 0, 150, { linkId: 'pair-1' }),
    clip('picture-2', 'video', 200, 100, { linkId: 'pair-2' }),
    clip('sound-2', 'audio', 200, 100, { linkId: 'pair-2' }),
  ], { magnet: false, relink: true, tracks: [...audioTracks(), { id: 'v', kind: 'video', name: 'V1' }] });
  store.getState().beginClipMoveDrag();
  store.getState().moveClip('picture-2', 50, 'v');
  assert.equal(get('sound-2').startFrame, get('picture-2').startFrame);
  assert.notEqual(get('sound-1').trackId, get('sound-2').trackId);
});

test('moving audio cannot borrow a lane occupied by a later pinned take', () => {
  setup([
    clip('moving', 'audio', 0, 100, { trackId: 'a3', preferredTrackId: 'a' }),
    clip('bed', 'audio', 20, 120),
    clip('parked', 'audio', 30, 80, { trackId: 'a2', preferredTrackId: 'a' }),
  ], { relink: false, tracks: [...audioTracks(), { id: 'a3', kind: 'audio', name: 'A3' }] });
  store.getState().beginClipMoveDrag();
  store.getState().moveClip('moving', 10, 'a');
  store.getState().finishClipMove('moving', 0);
  assert.equal(get('parked').trackId, 'a2');
  assert.equal(get('bed').trackId, 'a');
  assert.equal(get('moving').trackId, 'a3');
  assert.equal(get('moving').startFrame, 10);
});

test('Relink spill keeps timing and uses a free A channel on overlap',()=>{
 setup([
  clip('v1','video',0,100,{linkId:'p1'}),
  clip('a1','audio',0,120,{linkId:'p1'}),
  clip('v2','video',100,100,{linkId:'p2'}),
  clip('a2','audio',100,80,{linkId:'p2'}),
 ],{magnet:true,relink:true});
 store.getState().resizeClip('v1',40);
 assert.equal(get('v2').startFrame,40);
 assert.equal(get('a2').startFrame,40,'audio follows picture time');
 assert.equal(get('a1').startFrame,0);
 assert.equal(get('a1').durationFrames,120);
 assert.ok(
  get('a2').trackId !== get('a1').trackId,
  'a2 spills off a1 instead of overlapping or flipping on A1',
 );
 // Duration must stay positive / unflipped.
 assert.ok(get('a2').durationFrames > 0);
 assert.ok(get('a2').startFrame + get('a2').durationFrames > get('a2').startFrame);
});
test('trimming a video to fit shifts audio after that position when Relink is on',()=>{
 setup([
  clip('v1','video',0,100,{syncGroupId:'b1'}),
  clip('a1','audio',0,80,{syncGroupId:'b1'}),
  clip('v2','video',100,100,{syncGroupId:'b2'}),
  clip('a2','audio',100,80,{syncGroupId:'b2'}),
 ],{magnet:true,relink:true,selectedClipId:'v1'});
 store.getState().resizeClip('v1',50);
 assert.equal(get('v2').startFrame,50,'neighbors pack while the trim handle is still down');
 // a1 is 80 frames long but its shot is now 50, so a2 cannot both follow the
 // picture to 50 and stay clear of a1 on the same A lane. Keep Relink timing
 // (a2 at 50) and spill a2 onto a free A channel instead of sliding/flipping it.
 assert.equal(get('a2').startFrame,50,'relink keeps picture timing');
 assert.notEqual(get('a2').trackId,get('a1').trackId,'overlap spills onto a free A channel');
 store.getState().finishClipResize('v1');
 assert.equal(get('v1').durationFrames,50);
 assert.equal(get('v2').startFrame,50);
 assert.equal(get('a2').startFrame,50);
 assert.equal(get('a1').startFrame,0);
 assert.equal(get('a1').durationFrames,80);
 assert.notEqual(get('a2').trackId,get('a1').trackId);
});
test('switching timelines drops leftover move ghosts from the previous row',()=>{
 setup(
  [
   clip('v1','video',0,100),
   clip('vo','audio',100,90,{name:'voice-2026-09-17T01-55-32.wav',trackId:'a'}),
  ],
  {
   magnet:true,
   relink:false,
   activeSequenceId:'main',
   sequences:[
    {id:'main',name:'Main',clips:[],tracks:[],transitions:[]},
    {id:'section-1',name:'Section 1',role:'section',clips:[clip('inner','video',0,80)],tracks:[{id:'v',kind:'video'},{id:'a',kind:'audio'}],transitions:[]},
   ],
  },
 );
 store.getState().beginClipMoveDrag();
 store.getState().moveClip('vo', 3144);
 assert.ok(store.getState().clipMovePreview?.ghosts.some((g)=>g.id==='vo' && g.startFrame===3144));
 store.getState().switchSequence('section-1');
 assert.equal(store.getState().clipMovePreview, null, 'section view must not keep the parent drag ghost');
 assert.equal(store.getState().mediaDropPreview, null);
 assert.equal(store.getState().clips.some((c)=>c.id==='vo'), false);
 assert.ok(store.getState().clips.some((c)=>c.id==='inner'));
});
test('clearTimelineDragPreview drops a stuck ghost without moving clips',()=>{
 setup([clip('v1','video',0,100),clip('v2','video',100,100)],{magnet:true,relink:false});
 store.getState().beginClipMoveDrag();
 store.getState().moveClip('v2', 260);
 const packed = get('v2').startFrame;
 store.getState().clearTimelineDragPreview();
 assert.equal(store.getState().clipMovePreview, null);
 assert.equal(get('v2').startFrame, packed, 'live landing stays; only the pointer ghost is removed');
});
test('live magnet drag shows packed landing and pointer ghosts before release',()=>{
 setup([
  clip('v1','video',0,100),
  clip('v2','video',100,100),
  clip('v3','video',200,100),
  clip('a2','audio',100,80),
  clip('a3','audio',200,80),
 ],{magnet:true,relink:true});
 store.getState().beginClipMoveDrag();
 store.getState().moveClip('v2', 260);
 const live = Object.fromEntries(store.getState().clips.map((c)=>[c.id,c.startFrame]));
 assert.equal(live.v1, 0);
 // v2 is inserted after v3 once the pointer is past v3's body.
 assert.equal(live.v3, 100);
 assert.equal(live.v2, 200);
 const ghosts = store.getState().clipMovePreview?.ghosts || [];
 assert.ok(ghosts.some((g)=>g.id==='v2' && g.startFrame===260), 'ghost follows the pointer, not the packed slot');
 const packed = {...live};
 store.getState().finishClipMove('v2', 100);
 assert.equal(store.getState().clipMovePreview, null);
 assert.equal(get('v2').startFrame, packed.v2);
 assert.equal(get('v3').startFrame, packed.v3);
 assert.equal(get('a3').startFrame, get('v3').startFrame);
});
test('closeGap moves adjacent audio and leaves disconnected audio and video put', () => {
  setup(
    [
      clip('a1', 'audio', 0, 50),
      clip('a2', 'audio', 100, 50),
      clip('a3', 'audio', 200, 50),
      clip('v1', 'video', 0, 300),
    ],
    { magnet: true, relink: true },
  );
  store.getState().closeGap('a', 50, 100);
  assert.equal(get('a1').startFrame, 0);
  assert.equal(get('a2').startFrame, 50);
  assert.equal(get('a3').startFrame, 200, 'a later take behind another gap stays put');
  assert.equal(get('v1').startFrame, 0);
});
test('audio gap removal moves the touching run, stops at a one-frame gap, and undoes once', () => {
  const script = { kind: 'voice', scriptScope: 'clip', script: 'Exact spoken text.' };
  setup([
    clip('left', 'audio', 0, 50),
    clip('head', 'audio', 100, 50, { trimBefore: 30, voiceGeneration: script }),
    clip('tail', 'audio', 150, 40),
    clip('separate', 'audio', 191, 30),
    clip('separate-tail', 'audio', 221, 30),
    clip('other-row', 'audio', 100, 50, { trackId: 'a2' }),
  ], { magnet: true, relink: true, tracks: [{ id: 'a', kind: 'audio' }, { id: 'a2', kind: 'audio' }] });
  const original = store.getState().clips;
  store.getState().closeGap('a', 50, 100);
  assert.equal(get('head').startFrame, 50);
  assert.equal(get('tail').startFrame, 100);
  assert.equal(get('separate').startFrame, 191);
  assert.equal(get('separate-tail').startFrame, 221);
  assert.equal(get('other-row').startFrame, 100);
  assert.equal(get('head').trimBefore, 30);
  assert.deepEqual(get('head').voiceGeneration, script);
  store.getState().undo();
  assert.deepEqual(store.getState().clips, original);
});

test('closing leading audio silence moves only the first touching run', () => {
  setup([clip('first', 'audio', 50, 30), clip('next', 'audio', 80, 20), clip('separate', 'audio', 150, 40)], { relink: false });
  store.getState().closeGap('a', 0, 50);
  assert.equal(get('first').startFrame, 0);
  assert.equal(get('next').startFrame, 30);
  assert.equal(get('separate').startFrame, 150);
});

test('closeGap on video with Relink shifts later audio', () => {
  setup(
    [
      clip('v1', 'video', 0, 50),
      clip('v2', 'video', 100, 50),
      clip('a2', 'audio', 100, 40),
    ],
    { magnet: false, relink: true },
  );
  store.getState().closeGap('v', 50, 100);
  assert.equal(get('v1').startFrame, 0);
  assert.equal(get('v2').startFrame, 50);
  assert.equal(get('a2').startFrame, 50);
});
test('explicit closeGap on video closes a leftover hole while magnet is on', () => {
  setup(
    [clip('v1', 'video', 0, 50), clip('v2', 'video', 100, 50)],
    { magnet: true, relink: false },
  );
  store.getState().closeGap('v', 50, 100);
  assert.equal(get('v2').startFrame, 50);
});
test('closeGap stops at a track divider', () => {
  setup(
    [
      clip('a1', 'audio', 0, 50),
      clip('a2', 'audio', 100, 50),
      clip('a3', 'audio', 150, 50),
    ],
    { magnet: true, relink: false },
  );
  const id = store.getState().addTrackDivider('a', 150);
  assert.ok(id);
  store.getState().closeGap('a', 50, 100);
  assert.equal(get('a1').startFrame, 0);
  assert.equal(get('a2').startFrame, 50);
  assert.equal(get('a3').startFrame, 150, 'a divider stops an otherwise touching run');
});
test('closing the gap that holds a divider does not pull clips past it', () => {
  setup(
    [clip('a1', 'audio', 0, 50), clip('a2', 'audio', 100, 50)],
    { magnet: true, relink: false },
  );
  store.getState().addTrackDivider('a', 100);
  store.getState().closeGap('a', 50, 100);
  assert.equal(get('a2').startFrame, 100);
});
test('closeGapsOnTrack packs only left of a divider', () => {
  setup(
    [
      clip('a1', 'audio', 0, 50),
      clip('a2', 'audio', 100, 50),
      clip('a3', 'audio', 200, 50),
    ],
    { magnet: true, relink: false },
  );
  store.getState().addTrackDivider('a', 200);
  store.getState().closeGapsOnTrack('a');
  assert.equal(get('a1').startFrame, 0);
  assert.equal(get('a2').startFrame, 50);
  assert.equal(get('a3').startFrame, 200);
});
test('switching timelines parks track dividers', () => {
  setup(
    [clip('a1', 'audio', 0, 50), clip('a2', 'audio', 100, 50)],
    {
      activeSequenceId: 'aura',
      sequences: [
        { id: 'aura', name: 'Aura', clips: [], tracks: [], transitions: [], dividers: [] },
        {
          id: 'worldgen',
          name: 'WorldGen',
          clips: [clip('wg', 'video', 0, 200)],
          tracks: [{ id: 'v', kind: 'video' }],
          transitions: [],
          dividers: [],
        },
      ],
    },
  );
  store.getState().addTrackDivider('a', 100);
  store.getState().switchSequence('worldgen');
  assert.equal(store.getState().dividers.length, 0);
  store.getState().switchSequence('aura');
  assert.equal(store.getState().dividers.length, 1);
  assert.equal(store.getState().dividers[0].frame, 100);
});
test('changing speed applies to every selected clip', () => {
  setup(
    [clip('v1', 'video', 0, 100), clip('v2', 'video', 100, 100)],
    { magnet: false, relink: false },
  );
  store.getState().setClipsSpeed(['v1', 'v2'], 2);
  assert.equal(get('v1').playbackRate, 2);
  assert.equal(get('v2').playbackRate, 2);
  assert.equal(get('v1').durationFrames, 50);
  assert.equal(get('v2').durationFrames, 50);
});
test('changing volume applies to every given clip', () => {
  setup(
    [clip('v1', 'video', 0, 50, { volume: 1 }), clip('a1', 'audio', 0, 50, { volume: 1 })],
    { magnet: false, relink: false },
  );
  store.getState().updateClips(['v1', 'a1'], { volume: 0.25 });
  assert.equal(get('v1').volume, 0.25);
  assert.equal(get('a1').volume, 0.25);
});
test('linked video soundtrack is muted when the detached audio is playing', () => {
  const clips = muteDuplicateVideoSound([
    clip('v', 'video', 0, 100, { linkId: 'pair', volume: 1 }),
    clip('a', 'audio', 0, 100, { linkId: 'pair', volume: 1 }),
  ]);
  assert.equal(clips.find((c) => c.id === 'v').volume, 0);
  assert.equal(clips.find((c) => c.id === 'a').volume, 1);
});
test('unrelated music does not mute a video soundtrack', () => {
  const clips = muteDuplicateVideoSound([
    clip('v', 'video', 0, 100, { assetId: 'cam', volume: 1 }),
    clip('a', 'audio', 0, 100, { assetId: 'bed', volume: 1 }),
  ]);
  assert.equal(clips.find((c) => c.id === 'v').volume, 1);
});
test('hidden-track flags still mute after duplicate-sound cleanup', () => {
  const clips = applyTrackFlags(
    [clip('v', 'video', 0, 40, { trackId: 'v', volume: 1 }), clip('a', 'audio', 0, 40, { trackId: 'a', volume: 1, linkId: 'x' })],
    [{ id: 'v', kind: 'video', muted: false, hidden: false, locked: false, name: 'V1' }, { id: 'a', kind: 'audio', muted: true, hidden: false, locked: false, name: 'A1' }],
  );
  assert.equal(clips.find((c) => c.id === 'a').volume, 0);
  assert.equal(clips.find((c) => c.id === 'v').volume, 1);
});
test('muted linked A track keeps the video soundtrack silent for export', () => {
  const clips = applyTrackFlags(
    [
      clip('v', 'video', 0, 40, { trackId: 'v', volume: 1, linkId: 'pair' }),
      clip('a', 'audio', 0, 40, { trackId: 'a', volume: 1, linkId: 'pair' }),
    ],
    [
      { id: 'v', kind: 'video', muted: false, hidden: false, locked: false, name: 'V1' },
      { id: 'a', kind: 'audio', muted: true, hidden: false, locked: false, name: 'A1' },
    ],
  );
  assert.equal(clips.find((c) => c.id === 'a').volume, 0);
  assert.equal(clips.find((c) => c.id === 'v').volume, 0);
});
test('video clip cannot grow past remaining source length', () => {
  setup([clip('v', 'video', 0, 100, { assetId: 'cam', trimBefore: 20 })], {
    assets: [{ id: 'cam', name: 'cam.mp4', kind: 'video', path: 'x', url: 'file://x', durationFrames: 200, thumbColor: '#000' }],
  });
  store.getState().resizeClip('v', 999);
  assert.equal(get('v').durationFrames, 180);
  assert.equal(clipAtSourceEnd(get('v'), store.getState().assets, store.getState().sequences), true);
});
test('section clip cannot grow past nested timeline length', () => {
  setup([clip('sec', 'compound', 0, 80, { sequenceId: 'sec-1' })], {
    sequences: [
      { id: 'sequence-root', name: 'Main', role: 'timeline', tracks: [], clips: [], transitions: [] },
      {
        id: 'sec-1',
        name: 'Section',
        role: 'section',
        parentSequenceId: 'sequence-root',
        tracks: [],
        clips: [clip('inner', 'video', 0, 120)],
        transitions: [],
      },
    ],
  });
  store.getState().resizeClip('sec', 400);
  assert.equal(get('sec').durationFrames, 120);
  assert.equal(clipAtSourceEnd(get('sec'), store.getState().assets, store.getState().sequences), true);
});
test('refuses to delete a track that still has clips', () => {
  setup([clip('keep', 'video', 0, 100)], {
    tracks: [
      { id: 'v', kind: 'video', name: 'V1' },
      { id: 'v2', kind: 'video', name: 'V2' },
      { id: 'a', kind: 'audio', name: 'A1' },
    ],
  });
  const res = store.getState().removeEmptyTrack('v');
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'has-clips');
  assert.equal(store.getState().tracks.some((t) => t.id === 'v'), true);
  assert.equal(store.getState().clips.length, 1);
});

test('automatic edge creation reuses one empty placeholder across repeated requests', () => {
  setup([clip('take', 'audio', 0, 100)], { relink: false });
  const edge = store.getState().createStackedTrack('audio');
  for (let i = 0; i < 500; i++) assert.equal(store.getState().createStackedTrack('audio'), edge);
  assert.equal(store.getState().tracks.filter(t => t.kind === 'audio').length, 2);
});

test('automatic edge reuse protects nested clips and configured empty channels', () => {
  for (const extra of [
    { customName: true }, { locked: true }, { muted: true }, { hidden: true },
  ]) {
    setup([clip('take', 'audio', 0, 100)], { tracks: [...audioTracks().slice(0, 2),
      { id: 'edge', name: 'A2', kind: 'audio', ...extra }] });
    assert.notEqual(store.getState().createStackedTrack('audio'), 'edge');
  }
  setup([clip('take', 'audio', 0, 100)], { activeSequenceId: 'sequence-root', tracks: audioTracks(), sequences: [
    { id: 'child', role: 'section', parentSequenceId: 'sequence-root', clips: [clip('nested', 'audio', 0, 100, { trackId: 'a2' })] },
  ] });
  assert.notEqual(store.getState().createStackedTrack('audio'), 'a2');
});
test('deletes an empty extra track and bulk-deletes only empty extras', () => {
  setup([clip('keep', 'video', 0, 100, { trackId: 'v' })], {
    tracks: [
      { id: 'v', kind: 'video', name: 'V1' },
      { id: 'v2', kind: 'video', name: 'V2' },
      { id: 'v3', kind: 'video', name: 'V3' },
      { id: 'a', kind: 'audio', name: 'A1' },
      { id: 'a2', kind: 'audio', name: 'A2' },
    ],
  });
  const one = store.getState().removeEmptyTrack('v2');
  assert.equal(one.ok, true);
  assert.equal(store.getState().tracks.some((t) => t.id === 'v2'), false);
  const bulk = store.getState().removeEmptyTracks();
  assert.equal(bulk.removed, 2);
  assert.deepEqual(store.getState().tracks.map((t) => t.id).sort(), ['a', 'v']);
  assert.equal(store.getState().clips.length, 1);
});
test('does not delete a track whose only clips live in a nested section', () => {
  setup([clip('holder', 'compound', 0, 120, { trackId: 'v', sequenceId: 'sec' })], {
    tracks: [
      { id: 'v', kind: 'video', name: 'V1' },
      { id: 'v2', kind: 'video', name: 'V2' },
      { id: 'a', kind: 'audio', name: 'A1' },
    ],
    sequences: [
      { id: 'sequence-root', name: 'Timeline 1', role: 'timeline', tracks: [], clips: [], transitions: [] },
      {
        id: 'sec',
        name: 'Section',
        role: 'section',
        parentSequenceId: 'sequence-root',
        tracks: [],
        clips: [clip('inner', 'video', 0, 120, { trackId: 'v2' })],
        transitions: [],
      },
    ],
  });
  const res = store.getState().removeEmptyTrack('v2');
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'has-clips');
  assert.equal(store.getState().tracks.some((t) => t.id === 'v2'), true);
});
test('text and stills still stretch without a source cap', () => {
  setup(
    [clip('t', 'text', 0, 40, { trackId: 'v' }), clip('im', 'image', 0, 40, { assetId: 'still' })],
    {
      assets: [{ id: 'still', name: 'x.png', kind: 'image', path: 'x', url: 'file://x', durationFrames: 1, thumbColor: '#000' }],
    },
  );
  store.getState().resizeClip('t', 400);
  store.getState().resizeClip('im', 400);
  assert.equal(get('t').durationFrames, 400);
  assert.equal(get('im').durationFrames, 400);
});

test('audio from the bin always lands on the playhead, even if a drop frame of 0 is passed', () => {
  setup([], {
    playhead: 240,
    magnet: false,
    assets: [
      {
        id: 'wav',
        name: 'vo.wav',
        kind: 'audio',
        path: 'vo.wav',
        url: 'file://vo.wav',
        durationFrames: 90,
        hasAudio: true,
        probed: true,
        thumbColor: '#c084fc',
      },
    ],
  });
  const clip = store.getState().addClipFromAsset('wav', 0);
  assert.ok(clip);
  assert.equal(clip.startFrame, 240);
});

test('video from a drop still uses the drop frame, not only the playhead', () => {
  setup([], {
    playhead: 240,
    magnet: false,
    assets: [
      {
        id: 'vid',
        name: 'shot.mp4',
        kind: 'video',
        path: 'shot.mp4',
        url: 'file://shot.mp4',
        durationFrames: 60,
        hasAudio: true,
        probed: true,
        thumbColor: '#38bdf8',
      },
    ],
  });
  const clip = store.getState().addClipFromAsset('vid', 100);
  assert.ok(clip);
  assert.equal(clip.startFrame, 100);
});

function audioTracks() {
  return [
    { id: 'v', kind: 'video', name: 'V1', locked: false, muted: false },
    { id: 'a', kind: 'audio', name: 'A1', locked: false, muted: false },
    { id: 'a2', kind: 'audio', name: 'A2', locked: false, muted: false },
  ];
}

function videoStack() {
  return [
    { id: 'v2', kind: 'video', name: 'V2', locked: false, muted: false },
    { id: 'v', kind: 'video', name: 'V1', locked: false, muted: false },
    { id: 'a', kind: 'audio', name: 'A1', locked: false, muted: false },
  ];
}

test('multi-select audio all follow the dragged clip onto another channel', () => {
  setup(
    [
      clip('a1', 'audio', 0, 10, { trackId: 'a' }),
      clip('a2', 'audio', 20, 10, { trackId: 'a' }),
      clip('a3', 'audio', 40, 10, { trackId: 'a' }),
    ],
    {
      magnet: false,
      relink: false,
      tracks: audioTracks(),
      selectedClipIds: ['a1', 'a2', 'a3'],
      selectedClipId: 'a1',
    },
  );
  store.getState().beginClipMoveDrag();
  store.getState().moveClip('a1', 8, 'a2');
  assert.equal(get('a1').trackId, 'a2');
  assert.equal(get('a2').trackId, 'a2');
  assert.equal(get('a3').trackId, 'a2');
  assert.equal(get('a1').startFrame, 8);
  assert.equal(get('a2').startFrame, 28);
  assert.equal(get('a3').startFrame, 48);
  store.getState().finishClipMove('a1', 0);
  assert.equal(get('a1').trackId, 'a2');
  assert.equal(get('a2').trackId, 'a2');
  assert.equal(get('a3').trackId, 'a2');
});

test('multi-select audio does not split channels on a same-track drag', () => {
  setup(
    [
      clip('a1', 'audio', 0, 10, { trackId: 'a' }),
      clip('a2', 'audio', 20, 10, { trackId: 'a' }),
    ],
    {
      magnet: false,
      relink: false,
      tracks: audioTracks(),
      selectedClipIds: ['a1', 'a2'],
      selectedClipId: 'a1',
    },
  );
  store.getState().beginClipMoveDrag();
  store.getState().moveClip('a1', 6, 'a');
  assert.equal(get('a1').trackId, 'a');
  assert.equal(get('a2').trackId, 'a');
  store.getState().finishClipMove('a1', 0);
  assert.equal(get('a1').trackId, 'a');
  assert.equal(get('a2').trackId, 'a');
});

test('dragging picture to another video lane leaves linked audio on audio', () => {
  setup(
    [
      clip('v1', 'video', 0, 30, { trackId: 'v', linkId: 'av' }),
      clip('snd', 'audio', 0, 30, { trackId: 'a', linkId: 'av' }),
    ],
    {
      magnet: false,
      relink: true,
      tracks: [
        { id: 'v2', kind: 'video', name: 'V2', locked: false, muted: false },
        { id: 'v', kind: 'video', name: 'V1', locked: false, muted: false },
        { id: 'a', kind: 'audio', name: 'A1', locked: false, muted: false },
      ],
      selectedClipIds: ['v1'],
      selectedClipId: 'v1',
    },
  );
  store.getState().beginClipMoveDrag();
  store.getState().moveClip('v1', 10, 'v2');
  assert.equal(get('v1').trackId, 'v2');
  assert.equal(get('snd').trackId, 'a');
  store.getState().finishClipMove('v1', 0);
  assert.equal(get('snd').trackId, 'a');
});

test('overlapping selected audio splits channels during the drag', () => {
  setup(
    [
      clip('a1', 'audio', 0, 20, { trackId: 'a' }),
      clip('a2', 'audio', 10, 20, { trackId: 'a' }),
    ],
    {
      magnet: false,
      relink: false,
      tracks: audioTracks(),
      selectedClipIds: ['a1', 'a2'],
      selectedClipId: 'a1',
    },
  );
  store.getState().beginClipMoveDrag();
  store.getState().moveClip('a1', 0, 'a');
  assert.equal(get('a1').trackId, 'a');
  assert.notEqual(get('a2').trackId, 'a');
  store.getState().finishClipMove('a1', 0);
  assert.notEqual(get('a1').trackId, get('a2').trackId);
});

test('magnet delete of the last section does not move previous sections', () => {
  setup(
    [
      clip('base', 'video', 50, 100, { trackId: 'v' }),
      clip('s1', 'compound', 100, 80, { trackId: 'v2', sequenceId: 'sec1' }),
      clip('s2', 'compound', 180, 80, { trackId: 'v2', sequenceId: 'sec2' }),
      clip('s3', 'compound', 260, 80, { trackId: 'v2', sequenceId: 'sec3' }),
    ],
    {
      magnet: true,
      relink: false,
      selectedClipId: 's3',
      selectedClipIds: ['s3'],
      tracks: [
        { id: 'v', kind: 'video' },
        { id: 'v2', kind: 'video' },
        { id: 'a', kind: 'audio' },
      ],
    },
  );
  store.getState().deleteSelected();
  assert.equal(get('s3'), undefined);
  assert.equal(get('s1').startFrame, 100, 'earlier section keeps its start');
  assert.equal(get('s2').startFrame, 180, 'middle section keeps its start');
  assert.equal(get('base').startFrame, 50, 'other video channel is untouched');
});

test('magnet on speed change closes the following A-roll hole', () => {
  setup(
    [
      clip('v1', 'video', 0, 100),
      clip('v2', 'video', 200, 100),
    ],
    { magnet: true, relink: false },
  );
  store.getState().setClipSpeed('v1', 2);
  assert.equal(get('v1').durationFrames, 50);
  assert.equal(get('v2').startFrame, 50, 'later A-roll clip packs to the new out-point');
});

test('magnet delete of the last video does not pack earlier clips to frame 0', () => {
  setup(
    [
      clip('v1', 'video', 100, 100),
      clip('v2', 'video', 200, 100),
      clip('v3', 'video', 300, 100),
    ],
    { magnet: true, relink: false, selectedClipId: 'v3', selectedClipIds: ['v3'] },
  );
  store.getState().deleteSelected();
  assert.equal(get('v3'), undefined);
  assert.equal(get('v1').startFrame, 100);
  assert.equal(get('v2').startFrame, 200);
});

test('magnet delete of a later clip keeps earlier gaps', () => {
  setup(
    [
      clip('v1', 'video', 0, 50),
      clip('v2', 'video', 200, 50),
      clip('v3', 'video', 400, 50),
    ],
    { magnet: true, relink: false, selectedClipId: 'v3', selectedClipIds: ['v3'] },
  );
  store.getState().deleteSelected();
  assert.equal(get('v1').startFrame, 0);
  assert.equal(get('v2').startFrame, 200, 'gap before the last clip is not collapsed');
});

test('magnet delete of a middle clip ripples only later clips', () => {
  setup(
    [
      clip('v1', 'video', 100, 100),
      clip('v2', 'video', 200, 100),
      clip('v3', 'video', 300, 100),
      clip('a3', 'audio', 300, 80),
    ],
    { magnet: true, relink: true, selectedClipId: 'v2', selectedClipIds: ['v2'] },
  );
  store.getState().deleteSelected();
  assert.equal(get('v2'), undefined);
  assert.equal(get('v1').startFrame, 100, 'previous clip stays put');
  assert.equal(get('v3').startFrame, 200, 'later clip closes the hole');
  assert.equal(get('a3').startFrame, 200, 'relink follows the later picture');
});

test('deleting later audio does not drop earlier clips onto another channel', () => {
  setup(
    [
      clip('left-a1', 'audio', 0, 80, { trackId: 'a' }),
      clip('left-a2', 'audio', 10, 80, { trackId: 'a2' }),
      clip('left-overlap', 'audio', 70, 40, { trackId: 'a' }),
      clip('far1', 'audio', 800, 40, { trackId: 'a' }),
      clip('far2', 'audio', 850, 40, { trackId: 'a2' }),
    ],
    {
      magnet: true,
      relink: true,
      selectedClipIds: ['far1', 'far2'],
      selectedClipId: 'far1',
      tracks: audioTracks(),
    },
  );
  store.getState().deleteSelected();
  assert.equal(get('far1'), undefined);
  assert.equal(get('far2'), undefined);
  assert.equal(get('left-a1').trackId, 'a');
  assert.equal(get('left-a2').trackId, 'a2');
  assert.equal(get('left-overlap').trackId, 'a', 'earlier same-track overlap is not spilled');
  assert.equal(get('left-a1').startFrame, 0);
  assert.equal(get('left-a2').startFrame, 10);
  assert.equal(get('left-overlap').startFrame, 70);
});

test('deleting a later video does not reassign earlier stacked audio', () => {
  setup(
    [
      clip('left-a1', 'audio', 0, 80, { trackId: 'a' }),
      clip('left-a2', 'audio', 20, 80, { trackId: 'a2' }),
      clip('v1', 'video', 0, 100),
      clip('v-far', 'video', 800, 100),
    ],
    {
      magnet: true,
      relink: true,
      selectedClipId: 'v-far',
      selectedClipIds: ['v-far'],
      tracks: audioTracks(),
    },
  );
  store.getState().deleteSelected();
  assert.equal(get('v-far'), undefined);
  assert.equal(get('left-a1').trackId, 'a');
  assert.equal(get('left-a2').trackId, 'a2');
  assert.equal(get('left-a1').startFrame, 0);
  assert.equal(get('left-a2').startFrame, 20);
});

test('deleting a middle overlay on V2 does not pack that channel to frame 0', () => {
  setup(
    [
      clip('wg', 'video', 0, 800, { trackId: 'v' }),
      clip('o1', 'video', 200, 80, { trackId: 'v2' }),
      clip('o2', 'video', 400, 80, { trackId: 'v2' }),
      clip('o3', 'video', 600, 80, { trackId: 'v2' }),
    ],
    {
      magnet: true,
      relink: true,
      selectedClipId: 'o2',
      selectedClipIds: ['o2'],
      tracks: videoStack(),
    },
  );
  store.getState().deleteSelected();
  assert.equal(get('o2'), undefined);
  assert.equal(get('wg').startFrame, 0, 'V1 worldgen stays put');
  assert.equal(get('o1').startFrame, 200, 'earlier overlay keeps its start');
  assert.equal(get('o3').startFrame, 520, 'later overlay ripples by the deleted length');
  assert.equal(get('o1').trackId, 'v2');
  assert.equal(get('o3').trackId, 'v2');
});

for (const kind of ['audio', 'video', 'image', 'compound']) {
  for (const magnet of kind === 'audio' ? [false, true] : [false]) {
    test(`ripple delete moves only the connected ${kind} chain (magnet ${magnet})`, () => {
      setup([
        clip('before', kind, 100, 100),
        clip('gone', kind, 200, 80),
        clip('next', kind, 280, 40),
        clip('tail', kind, 320, 50),
        clip('island', kind, 371, 60),
        clip('other-row', kind, 280, 40, { trackId: 'other' }),
      ], { magnet, relink: false, selectedClipIds: ['gone'] });
      store.getState().deleteSelected(true);
      assert.equal(get('gone'), undefined);
      assert.equal(get('before').startFrame, 100);
      assert.equal(get('next').startFrame, 200);
      assert.equal(get('tail').startFrame, 240);
      assert.equal(get('island').startFrame, 371);
      assert.equal(get('other-row').startFrame, 280);
      store.getState().undo();
      assert.equal(get('gone').startFrame, 200);
      assert.equal(get('next').startFrame, 280);
      store.getState().redo();
      assert.equal(get('gone'), undefined);
      assert.equal(get('tail').startFrame, 240);
    });
  }
}

test('ripple delete does not pull a disconnected immediate successor', () => {
  setup([clip('gone', 'audio', 0, 50), clip('island', 'audio', 51, 40)], { selectedClipIds: ['gone'] });
  store.getState().deleteSelected(true);
  assert.equal(get('island').startFrame, 51);
});

test('ripple delete combines several removed spans in a connected chain', () => {
  setup([
    clip('before', 'audio', 0, 50), clip('gone1', 'audio', 50, 40),
    clip('middle', 'audio', 90, 30), clip('gone2', 'audio', 120, 20),
    clip('tail', 'audio', 140, 40), clip('island', 'audio', 200, 30),
  ], { selectedClipIds: ['gone1', 'gone2'] });
  store.getState().deleteSelected(true);
  assert.equal(get('middle').startFrame, 50);
  assert.equal(get('tail').startFrame, 80);
  assert.equal(get('island').startFrame, 200);
});

test('ripple delete stops at a divider', () => {
  setup([clip('gone', 'audio', 100, 50), clip('next', 'audio', 150, 50), clip('pinned', 'audio', 200, 40)],
    { selectedClipIds: ['gone'], dividers: [{ id: 'pin', trackId: 'a', frame: 200 }] });
  store.getState().deleteSelected(true);
  assert.equal(get('next').startFrame, 100);
  assert.equal(get('pinned').startFrame, 200);
});

for (const magnet of [true, false]) {
  test(`ripple delete obeys the video row magnet override (global ${magnet})`, () => {
    setup([
      clip('before', 'video', 100, 100), clip('gone', 'video', 200, 80),
      clip('next', 'video', 280, 40), clip('island', 'video', 400, 60),
    ], { magnet, relink: false, selectedClipIds: ['gone'], tracks: [{ id: 'v', kind: 'video', magnet: !magnet }] });
    store.getState().deleteSelected(true);
    assert.equal(get('before').startFrame, 100);
    assert.equal(get('next').startFrame, 200);
    assert.equal(get('island').startFrame, magnet ? 400 : 240);
  });
}

test('magnet ripple delete packs disconnected video and moves linked sound once', () => {
  setup([
    clip('before', 'video', 100, 100), clip('gone', 'video', 200, 80, { linkId: 'gone-av' }),
    clip('gone-a', 'audio', 200, 80, { linkId: 'gone-av' }),
    clip('next', 'video', 280, 40, { linkId: 'next-av' }), clip('next-a', 'audio', 280, 40, { linkId: 'next-av' }),
    clip('island', 'video', 400, 60, { linkId: 'island-av' }), clip('island-a', 'audio', 400, 60, { linkId: 'island-av' }),
  ], { magnet: true, relink: true, selectedClipIds: ['gone'] });
  store.getState().deleteSelected(true);
  assert.equal(get('before').startFrame, 100);
  assert.equal(get('next').startFrame, 200);
  assert.equal(get('next-a').startFrame, 200);
  assert.equal(get('island').startFrame, 240);
  assert.equal(get('island-a').startFrame, 240);
});

test('magnet off delete on V2 leaves a hole', () => {
  setup(
    [
      clip('o1', 'video', 200, 80, { trackId: 'v2' }),
      clip('o2', 'video', 400, 80, { trackId: 'v2' }),
      clip('o3', 'video', 600, 80, { trackId: 'v2' }),
    ],
    {
      magnet: false,
      relink: false,
      selectedClipId: 'o2',
      selectedClipIds: ['o2'],
      tracks: videoStack(),
    },
  );
  store.getState().deleteSelected();
  assert.equal(get('o1').startFrame, 200);
  assert.equal(get('o3').startFrame, 600);
});

test('trimming a middle V2 overlay packs that video row and keeps V1 in place', () => {
  setup(
    [
      clip('wg', 'video', 0, 800, { trackId: 'v' }),
      clip('o1', 'video', 200, 100, { trackId: 'v2' }),
      clip('o2', 'video', 400, 100, { trackId: 'v2' }),
      clip('o3', 'video', 600, 100, { trackId: 'v2' }),
    ],
    { magnet: true, relink: false, selectedClipId: 'o2', tracks: videoStack() },
  );
  store.getState().resizeClip('o2', 40);
  store.getState().finishClipResize('o2', 'end');
  assert.equal(get('o1').startFrame, 200);
  assert.equal(get('o2').startFrame, 300);
  assert.equal(get('o2').durationFrames, 40);
  assert.equal(get('o3').startFrame, 340);
  assert.equal(get('wg').startFrame, 0);
});

test('turning magnet on packs WorldGen but preserves an opted-out overlay row', () => {
  setup(
    [
      clip('wg1', 'video', 0, 100, { trackId: 'wg-video' }),
      clip('wg2', 'video', 200, 100, { trackId: 'wg-video' }),
      clip('o1', 'video', 200, 80, { trackId: 'v2' }),
      clip('o2', 'video', 500, 80, { trackId: 'v2' }),
    ],
    {
      magnet: false,
      relink: false,
      tracks: [
        { id: 'v2', kind: 'video', name: 'V2', locked: false, muted: false, magnet: false },
        { id: 'wg-video', kind: 'video', name: 'WorldGen footage', locked: false, muted: false },
        { id: 'a', kind: 'audio', name: 'A1', locked: false, muted: false },
      ],
    },
  );
  store.getState().setMagnet(true);
  assert.equal(get('wg1').startFrame, 0);
  assert.equal(get('wg2').startFrame, 100, 'A-roll hole closes');
  assert.equal(get('o1').startFrame, 200);
  assert.equal(get('o2').startFrame, 500, 'overlay spacing stays');
});

test('turning magnet on packs V2 gaps while preserving its first clip anchor', () => {
  setup(
    [
      clip('wg', 'video', 0, 800, { trackId: 'v' }),
      clip('o1', 'video', 200, 80, { trackId: 'v2' }),
      clip('o2', 'video', 500, 80, { trackId: 'v2' }),
    ],
    { magnet: false, relink: true, tracks: videoStack() },
  );
  store.getState().setMagnet(true);
  assert.equal(get('wg').startFrame, 0);
  assert.equal(get('o1').startFrame, 200);
  assert.equal(get('o2').startFrame, 280);
});
