const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const source = fs.readFileSync('electron/voiceJobs.cjs', 'utf8');
const helpers = source.slice(source.indexOf('function ensureAudioTrack('), source.indexOf('function isGeneratedVoice('));
const placement = source.slice(source.indexOf('function applyTakeToTimeline('), source.indexOf('async function saveChunkWav('));
const applyTakeToTimeline = vm.runInNewContext(`${helpers}\n${placement}\napplyTakeToTimeline`, {
  crypto,
  fileUrl: path => `file:///${path}`,
  buildVoiceGeneration: job => ({ script: job.text }),
  Date,
  Number,
  Math,
  Error,
});

const clip = (id, trackId) => ({ id, kind: 'audio', trackId, startFrame: 100, durationFrames: 100 });
const track = (id, locked = false) => ({ id, name: id.toUpperCase(), kind: 'audio', locked, muted: false });
const job = { fps: 30, startFrame: 120, trackId: 'a1', sequenceId: 'root', text: 'Exact spoken words.' };

test('background speech reuses an existing free channel when preferred channel is locked', () => {
  const data = { settings: { fps: 30 }, activeSequenceId: 'root', assets: [],
    tracks: [track('a1', true), track('a2'), track('a3')], clips: [clip('bed', 'a2')],
    sequences: [{ id: 'root', tracks: [], clips: [] }] };
  const result = applyTakeToTimeline(data, job, 'take.wav', 2);
  assert.equal(result.clip.trackId, 'a3');
  assert.equal(result.clip.startFrame, 120);
  assert.equal(result.clip.voiceGeneration.script, job.text);
  assert.equal(data.clips.find(c => c.id === 'bed').trackId, 'a2');
});

test('background speech creates a channel when all existing channels are occupied', () => {
  const data = { settings: { fps: 30 }, activeSequenceId: 'root', assets: [],
    tracks: [track('a1'), track('a2')], clips: [clip('first', 'a1'), clip('second', 'a2')],
    sequences: [{ id: 'root', tracks: [], clips: [] }] };
  const result = applyTakeToTimeline(data, job, 'take.wav', 2);
  assert.notEqual(result.clip.trackId, 'a1');
  assert.notEqual(result.clip.trackId, 'a2');
  assert.ok(data.tracks.some(t => t.id === result.clip.trackId));
  assert.equal(result.clip.startFrame, 120);
});

test('background speech never falls back to another section after the target is removed', () => {
  const data = { settings: { fps: 30 }, activeSequenceId: 'other', assets: [],
    tracks: [track('a1')], clips: [], sequences: [{ id: 'other', tracks: [], clips: [] }] };
  assert.throws(() => applyTakeToTimeline(data, job, 'take.wav', 2), /original speech timeline/);
  assert.equal(data.clips.length, 0);
});
