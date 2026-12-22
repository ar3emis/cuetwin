const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const { createThumbnailQueue } = require('../electron/thumbnailQueue.cjs');
const tick = () => new Promise(resolve => setImmediate(resolve));

test('a requested frame goes ahead of queued background tiles', async () => {
  const queue = createThumbnailQueue(2);
  const started = [], releases = [];
  const work = name => () => new Promise(resolve => { started.push(name); releases.push(resolve); });
  const first = queue(work('first')), second = queue(work('second'));
  const background = queue(work('background')), frame = queue(work('frame'), true);
  await tick();
  assert.deepEqual(started, ['first', 'second']);
  releases.shift()(); await tick();
  assert.deepEqual(started, ['first', 'second', 'frame']);
  releases.shift()(); await tick();
  assert.deepEqual(started, ['first', 'second', 'frame', 'background']);
  releases.splice(0).forEach(release => release());
  await Promise.all([first, second, background, frame]);
});

test('a failed thumbnail releases its worker slot', async () => {
  const queue = createThumbnailQueue(1);
  const failed = queue(() => { throw new Error('decode failed'); });
  const next = queue(() => 'decoded');
  await assert.rejects(failed, /decode failed/);
  assert.equal(await next, 'decoded');
});

test('concurrent strip requests share the decoder limit and reuse cached frames', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cuetwin-thumbnail-test-'));
  const file = path.resolve(__dirname, '../electron/media.cjs');
  const compiled = new Module(file, module);
  compiled.filename = file;
  const realRequire = Module.createRequire(file);
  let active = 0, maxActive = 0;
  const commands = [];
  const spawnTracked = (bin, args) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.kill = () => {};
    if (/ffprobe/i.test(bin)) {
      setImmediate(() => {
        child.stdout.emit('data', JSON.stringify({format:{duration:'10'},
          streams:[{codec_type:'video',width:320,height:180,r_frame_rate:'30/1',duration:'10'}]}));
        child.emit('close', 0);
      });
    } else {
      commands.push(args); active++; maxActive = Math.max(maxActive, active);
      setTimeout(() => {
        fs.writeFileSync(args.at(-1), 'cached frame');
        active--; child.emit('close', 0);
      }, 5);
    }
    return child;
  };
  compiled.require = id => {
    if (id === './childJobs.cjs') return {spawnTracked};
    if (id === 'child_process') return {execFile: (_bin, args, _options, done) => done(null, args[0])};
    if (id === './dataRoot.cjs') return {getDataRoot:()=>dir,previewCacheDir:()=>path.join(dir,'cache')};
    return realRequire(id);
  };
  compiled._compile(fs.readFileSync(file, 'utf8'), file);
  const input = path.join(dir, 'video.mp4'); fs.writeFileSync(input, 'test source');
  const options = {baseDir:dir,startSeconds:0,endSeconds:2,step:.5,concurrency:4};
  const strips = await Promise.all([72,100,120].map(height => compiled.exports.thumbnailStrip(input,{...options,height})));
  assert.ok(strips.every(s=>s.ok && s.thumbs.length===5));
  assert.equal(maxActive, 2, 'All requests must share two thumbnail workers');
  for (const args of commands) {
    const inputAt = args.indexOf('-i');
    assert.deepEqual(args.slice(args.indexOf('-threads'), args.indexOf('-threads')+2), ['-threads','1']);
    assert.ok(args.indexOf('-threads') < inputAt, 'Limit decoder threads before input');
    assert.deepEqual(args.slice(args.lastIndexOf('-threads'), args.lastIndexOf('-threads')+2), ['-threads','1']);
    assert.ok(args.lastIndexOf('-threads') > inputAt, 'Limit encoder threads after input');
    assert.equal(args[args.indexOf('-filter_threads')+1], '1');
  }
  const count=commands.length;
  const cached=await compiled.exports.thumbnailStrip(input,{...options,height:72});
  assert.ok(cached.ok);
  assert.equal(commands.length,count,'Cached frames must not start decoders');
});
