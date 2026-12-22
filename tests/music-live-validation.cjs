// Manual local-engine integration check. Generates only in scratch, never the timeline.
const fs = require('fs');
const path = require('path');
const { createSmartMusic, normalizePlan } = require('../electron/smartMusic.cjs');
const media = require('../electron/media.cjs');
const root = path.resolve(__dirname, '..');
const service = createSmartMusic({ userData: path.join(process.env.APPDATA, 'CueTwin'), media });
const timeline = { fps: 30, startFrame: 0, endFrame: 300, clips: [{ kind: 'video', path: 'validation-only.mp4', startFrame: 0, durationFrames: 300 }] };
const plan = normalizePlan({ title: 'Local validation', prompt: 'Gentle warm piano melody, acoustic guitar, moving chords, soft bass, instrumental.', bpm: 90, keyScale: 'C Major', cues: [{ startSeconds: 0, prompt: 'Clear warm opening phrase', mood: 'calm', energy: 0.4 }] }, timeline);
(async () => {
  await service.start(console.log);
  console.log('ACE-Step started');
  const result = await service.generate({ jobId: 'live-local-offload', provider: 'local', timeline, plan, projectPath: path.join(root, 'scratch', 'music-validation', 'test.json'), duckNarration: false }, console.log);
  const probe = await media.probe(result.path);
  if (!probe.ok || !probe.hasAudio || Math.abs(probe.durationSeconds - 10) > 1 / 30) throw Error('Generated music failed its duration check');
  fs.writeFileSync(path.join(root, 'scratch', 'local-music-validation.json'), JSON.stringify({ path: result.path, probe }, null, 2));
  console.log('LOCAL PASS', JSON.stringify({ path: result.path, probe }));
})().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => service.stop());
