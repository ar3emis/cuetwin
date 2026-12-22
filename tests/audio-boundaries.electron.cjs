/** Render the production fades with Chromium Web Audio; measure discontinuities. */
const { app, BrowserWindow } = require('electron');
const { buildSync } = require('esbuild');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const root = path.resolve(__dirname, '..');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cuetwin-audio-boundaries-'));
app.setPath('userData', path.join(dir, 'profile'));
const bundle = buildSync({ entryPoints: [path.join(root, 'src/media/audioEnvelope.ts')],
  bundle: true, write: false, format: 'iife', globalName: 'envelopes' }).outputFiles[0].text;
const planner = buildSync({ entryPoints: [path.join(root, 'src/media/timelineAudioClock.ts')],
  bundle: true, write: false, format: 'iife', globalName: 'clock' }).outputFiles[0].text;
const resultPath = path.join(root, 'scratch', 'voice-pop-20260923', 'audio-boundaries.result.json');
function finish(ok, detail) {
  fs.mkdirSync(path.dirname(resultPath), { recursive: true });
  fs.writeFileSync(resultPath, JSON.stringify({ ok, detail }, null, 2));
  console.log(JSON.stringify({ ok, detail }));app.exit(ok ? 0 : 1);
}
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, webPreferences: { offscreen: true, backgroundThrottling: false } });
  await win.loadURL('data:text/html,<html><body></body></html>');
  const result = await win.webContents.executeJavaScript(`(async () => {
    ${bundle}
    ${planner}
    const results = [], sr = 48000;
    const check = (condition, message) => { if (!condition) throw Error(message); };
    for (const rate of [.5, 1, 2]) {
      for (const curved of [false, true]) {
        const ctx = new OfflineAudioContext(1, sr * .6, sr);
        const source = ctx.createBufferSource(), gain = ctx.createGain();
        const buffer = ctx.createBuffer(1, sr * .6, sr);
        buffer.getChannelData(0).fill(.8);source.buffer = buffer;source.playbackRate.value = rate;
        source.connect(gain);gain.connect(ctx.destination);
        const p = clock.planClipAudioStart({ clipStartSec: .05, clipDurationSec: .2, trimSec: .05,
          sourceDurationSec: buffer.duration, compositionTimeSec: 0, contextTimeSec: 0, playbackRate: rate });
        envelopes.scheduleAudioEnvelope(gain.gain, p.when, p.duration / rate, curved ? t => .7 + t : undefined);
        source.start(p.when, p.offset, p.duration);
        const x = (await ctx.startRendering()).getChannelData(0);
        let step = 0;for (let i = 1; i < x.length; i++) step = Math.max(step, Math.abs(x[i] - x[i - 1]));
        check(step < .003, 'Clip edge clicked at ' + rate + 'x: ' + step);
        check(Math.abs(x[Math.round(.15 * sr)]) > .5, 'Speech body was faded or shifted');
        check(Math.abs(x[Math.round(.251 * sr)]) < 1e-6, 'Clip ran past its timeline end');
        results.push({ rate, curved, step });
      }
    }
    for (const at of [.002, .194, .198]) {
      const ctx = new OfflineAudioContext(1, sr * .4, sr), source = ctx.createBufferSource(), gain = ctx.createGain();
      const buffer = ctx.createBuffer(1, sr * .3, sr);buffer.getChannelData(0).fill(.8);
      source.buffer = buffer;source.connect(gain);gain.connect(ctx.destination);
      envelopes.scheduleAudioEnvelope(gain.gain, 0, .2);source.start(0, 0, .2);
      const suspended = ctx.suspend(at), rendering = ctx.startRendering();await suspended;
      const stopAt = envelopes.fadeOutAudioSource(source, gain.gain, ctx.currentTime, .2);
      check(stopAt <= Math.max(.2, ctx.currentTime), 'Stop fade extends past source end');
      await ctx.resume();const x = (await rendering).getChannelData(0);
      let step = 0;for (let i = 1; i < x.length; i++) step = Math.max(step, Math.abs(x[i] - x[i - 1]));
      check(step < .003, 'Stop during edge fade clicked: ' + step);
      results.push({ stopAt, requestedStop: at, step });
    }
    {
      const ctx = new OfflineAudioContext(1, sr * .4, sr), source = ctx.createBufferSource(), gain = ctx.createGain();
      const buffer = ctx.createBuffer(1, sr * .3, sr);buffer.getChannelData(0).fill(.8);
      source.buffer = buffer;source.connect(gain);gain.connect(ctx.destination);
      envelopes.scheduleAudioEnvelope(gain.gain, .05, .2);source.start(.05, 0, .2);
      const suspended = ctx.suspend(.048), rendering = ctx.startRendering();await suspended;
      envelopes.fadeOutAudioSource(source, gain.gain, ctx.currentTime, .25, .05);
      await ctx.resume();const x = (await rendering).getChannelData(0);
      const peak = x.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
      check(peak === 0, 'Cancelled queued take leaked a burst at its start');
      results.push({ cancelledBeforeStart: true, peak });
    }
    return results;
  })()`);
  finish(true, result);
}).catch(error => finish(false, error.stack || String(error)));
setTimeout(() => finish(false, 'Audio boundary test timed out'), 30000).unref();
