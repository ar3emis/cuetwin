/**
 * New takes land at the level of the voice already in the project.
 *
 * Before this, every take made in the app was levelled to the Audio tab's
 * global Voice level (-20 LUFS), so in a project narrated at -16 each new line
 * came out 4 dB under its neighbours. Files here are 1 kHz tones (about -3
 * LUFS at full scale), so -13 dB lands near -16 LUFS.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const media = require('../electron/media.cjs');
const { projectVoiceLevel, resolveTakeMix } = require('../electron/projectVoiceLevel.cjs');
const { processAudioFile } = require('../electron/voiceEnhance.cjs');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cuetwin-voice-level-'));
const FPS = 30;

function tone(rel, db, seconds = 3) {
  const file = path.join(dir, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  execFileSync('ffmpeg', ['-hide_banner', '-y', '-f', 'lavfi', '-i', 'sine=frequency=1000:sample_rate=48000',
    // lavfi's sine is 1/8 of full scale (-18 dBFS); lift it back first.
    '-t', String(seconds), '-af', `volume=${db + 18}dB`, '-c:a', 'pcm_s16le', file], { stdio: 'pipe' });
  return file;
}

const files = {
  base: tone('voiceover/base.wav', -13),
  loud: tone('narration/loud.wav', -7),
  bed: tone('music/bed.wav', -1),
  hot: tone('voiceover/hot.wav', -1),
  take: tone('voiceover/new-take.wav', -17),
};
const asset = (id, file) => ({ id, name: path.basename(file), kind: 'audio', path: file, durationFrames: 90 });
const clip = (id, assetId, trackId, startFrame, extra = {}) => ({
  id, assetId, kind: 'audio', trackId, name: assetId, startFrame, durationFrames: 90, trimBefore: 0, volume: 1, ...extra,
});
const tracks = [
  { id: 'a1', kind: 'audio', muted: false },
  { id: 'a2', kind: 'audio', muted: false },
  { id: 'mute', kind: 'audio', muted: true },
];
const project = {
  settings: { fps: FPS },
  activeSequenceId: 'seq-a',
  assets: [asset('base', files.base), asset('loud', files.loud), asset('bed', files.bed), asset('hot', files.hot)],
  tracks,
  clips: [
    clip('c-base', 'base', 'a1', 0),
    clip('c-half', 'base', 'a1', 100, { volume: 0.5 }),       // plays 6 dB under the file
    clip('c-loud', 'loud', 'a1', 200),
    clip('c-bed-1', 'bed', 'a2', 0),                         // music: not voice
    clip('c-bed-2', 'bed', 'a2', 100),
    clip('c-muted', 'hot', 'mute', 300),                     // muted track
    clip('c-short', 'hot', 'a1', 400, { durationFrames: 10 }), // too short to measure
  ],
  sequences: [
    { id: 'seq-a', clips: [], tracks: [] },                  // stale copy of the open sequence
    { id: 'seq-b', clips: [clip('b-only', 'loud', 'a1', 0)], tracks },
  ],
};
const projectPath = path.join(dir, 'Test.cuetwin.json');
fs.writeFileSync(projectPath, JSON.stringify(project));

let L0;
test.before(async () => {
  L0 = (await media.analyzeLoudness(files.base)).lufs;
  assert.ok(L0 > -18 && L0 < -14, `base tone measured ${L0}`);
});

test('median of the voice clips as they play; music, muted and short clips are ignored', async () => {
  const level = await projectVoiceLevel({ projectPath, sequenceId: 'seq-a' });
  assert.equal(level.ok, true);
  assert.equal(level.scope, 'sequence');
  assert.equal(level.clips, 3);
  // base (L0), half volume (L0 - 6), loud (L0 + 6): median is L0.
  assert.ok(Math.abs(level.lufs - L0) < 0.2, `got ${level.lufs}, want ${L0}`);
  assert.ok(level.truePeakDb <= -1 && level.truePeakDb >= -6);
});

test('the clips being replaced or normalized are left out of the reference', async () => {
  const level = await projectVoiceLevel({ projectPath, sequenceId: 'seq-a', excludeClipIds: ['c-loud'] });
  // base and half volume only: (L0 + L0 - 6) / 2.
  assert.ok(Math.abs(level.lufs - (L0 - 3)) < 0.3, `got ${level.lufs}, want ${L0 - 3}`);
});

test('a sequence with too little voice falls back to the whole project', async () => {
  const level = await projectVoiceLevel({ projectPath, sequenceId: 'seq-b' });
  assert.equal(level.scope, 'project');
  assert.equal(level.clips, 4);
});

test('no saved project or no voice keeps the Audio tab settings', async () => {
  const mix = { targetLufs: -20, truePeakDb: -3 };
  assert.deepEqual((await resolveTakeMix(mix)).mix, mix);
  assert.deepEqual((await resolveTakeMix({ ...mix, projectPath, matchProject: false })).mix.targetLufs, -20);
  const empty = path.join(dir, 'Empty.cuetwin.json');
  fs.writeFileSync(empty, JSON.stringify({ ...project, clips: [], sequences: [] }));
  const none = await resolveTakeMix({ ...mix, projectPath: empty });
  assert.equal(none.matched, null);
  assert.equal(none.mix.targetLufs, -20);
});

test('a new take generated quiet lands at the project level, not at -20', async () => {
  const before = (await media.analyzeLoudness(files.take)).lufs;
  assert.ok(before < L0 - 3, `take starts at ${before}`);
  const res = await processAudioFile(files.take, {
    targetLufs: -20, truePeakDb: -3, evenDynamics: true, enhanceWithAi: false,
    projectPath, sequenceId: 'seq-a', nearFrame: 120,
  });
  assert.equal(res.ok, true, res.error);
  assert.ok(res.matchedProject && Math.abs(res.matchedProject.lufs - L0) < 0.2);
  assert.ok(Math.abs(res.targetLufs - L0) < 0.2);
  const after = (await media.analyzeLoudness(res.path)).lufs;
  assert.ok(Math.abs(after - L0) <= 0.6, `levelled take ${after}, project ${L0}`);
});

test('with matching off the take still goes to the Audio tab target', async () => {
  const res = await processAudioFile(files.take, {
    targetLufs: -20, truePeakDb: -3, evenDynamics: true, enhanceWithAi: false,
    projectPath, sequenceId: 'seq-a', matchProject: false,
  });
  assert.equal(res.ok, true, res.error);
  assert.equal(res.matchedProject, null);
  const after = (await media.analyzeLoudness(res.path)).lufs;
  assert.ok(Math.abs(after + 20) <= 0.6, `levelled take ${after}`);
});

test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
