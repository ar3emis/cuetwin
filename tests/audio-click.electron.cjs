/**
 * Why a generated take sometimes popped, measured in a real audio engine.
 *
 * Every clip is scheduled with an 8ms fade at each end. Changing a clip's
 * volume - which the app does whenever the store updates, and it updates
 * constantly while a take is being generated - used to cancel that schedule
 * and jam the gain to its new value. The clip then ended at full level
 * instead of fading, and the buffer stopping mid-waveform is the pop.
 *
 * This renders both wirings offline and measures the step at the cut.
 */
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cuetwin-click-test-'));
app.setPath('userData', path.join(dir, 'profile'));
const root = path.resolve(__dirname, '..');
const resultPath = path.join(root, 'scratch-click-test.result.json');

const page = `
<div id="root"></div>
<script>
const RATE = 48000;
const LEN = 0.5;          // clip length in seconds
const EDGE = 0.008;       // the engine's edge fade

function tone(context) {
  const buf = context.createBuffer(1, Math.round(RATE * LEN), RATE);
  const data = buf.getChannelData(0);
  for (let i = 0; i < data.length; i++) data[i] = Math.sin((2 * Math.PI * 317.7 * i) / RATE) * 0.8;
  return buf;
}

/** Largest single-sample step in the rendered result - a click is a big one. */
function biggestStep(rendered) {
  const d = rendered.getChannelData(0);
  let max = 0;
  let at = 0;
  for (let i = 1; i < d.length; i++) {
    const step = Math.abs(d[i] - d[i - 1]);
    if (step > max) { max = step; at = i / RATE; }
  }
  return { max, at };
}

/** The old wiring: one gain carries both the fades and the clip volume. */
async function oldWay() {
  const context = new OfflineAudioContext(1, Math.round(RATE * (LEN + 0.1)), RATE);
  const src = context.createBufferSource();
  src.buffer = tone(context);
  const gain = context.createGain();
  src.connect(gain); gain.connect(context.destination);
  gain.gain.setValueAtTime(0, 0);
  gain.gain.linearRampToValueAtTime(1, EDGE);
  gain.gain.setValueAtTime(1, LEN - EDGE);
  gain.gain.linearRampToValueAtTime(0, LEN);
  src.start(0, 0, LEN);
  // A store update lands mid-clip and re-applies the volume.
  gain.gain.cancelScheduledValues(LEN / 2);
  gain.gain.setValueAtTime(1, LEN / 2);
  return biggestStep(await context.startRendering());
}

/** The new wiring: the envelope and the volume are separate gains. */
async function newWay() {
  const context = new OfflineAudioContext(1, Math.round(RATE * (LEN + 0.1)), RATE);
  const src = context.createBufferSource();
  src.buffer = tone(context);
  const gain = context.createGain();
  const trim = context.createGain();
  src.connect(gain); gain.connect(trim); trim.connect(context.destination);
  gain.gain.setValueAtTime(0, 0);
  gain.gain.linearRampToValueAtTime(1, EDGE);
  gain.gain.setValueAtTime(1, LEN - EDGE);
  gain.gain.linearRampToValueAtTime(0, LEN);
  trim.gain.value = 1;
  src.start(0, 0, LEN);
  // The same store update, applied to the trim only.
  trim.gain.cancelScheduledValues(LEN / 2);
  trim.gain.setValueAtTime(trim.gain.value, LEN / 2);
  trim.gain.linearRampToValueAtTime(1, LEN / 2 + 0.01);
  return biggestStep(await context.startRendering());
}

/** Tearing a playing clip down: instant silence versus a 6ms fade. */
async function teardown(fade) {
  const context = new OfflineAudioContext(1, Math.round(RATE * 0.4), RATE);
  const src = context.createBufferSource();
  src.buffer = tone(context);
  const gain = context.createGain();
  src.connect(gain); gain.connect(context.destination);
  gain.gain.setValueAtTime(0, 0);
  gain.gain.linearRampToValueAtTime(1, EDGE);
  src.start(0, 0, LEN);
  const now = 0.2;
  if (fade) {
    gain.gain.cancelScheduledValues(now);
    gain.gain.setValueAtTime(gain.gain.value || 1, now);
    gain.gain.linearRampToValueAtTime(0, now + 0.006);
    src.stop(now + 0.006);
  } else {
    gain.gain.cancelScheduledValues(now);
    gain.gain.setValueAtTime(0, now);
    src.stop(now);
  }
  return biggestStep(await context.startRendering());
}

window.measure = async () => ({
  oldVolume: await oldWay(),
  newVolume: await newWay(),
  oldStop: await teardown(false),
  newStop: await teardown(true),
});
</script>
`;

fs.writeFileSync(path.join(dir, 'test.html'), page);

function finish(ok, detail) {
  try { fs.writeFileSync(resultPath, JSON.stringify({ ok, detail, at: new Date().toISOString() }, null, 1)); }
  finally { app.exit(ok ? 0 : 1); }
}
process.on('uncaughtException', (error) => finish(false, error.stack || String(error)));
setTimeout(() => finish(false, 'click test timed out'), 30000).unref();

app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, webPreferences: { backgroundThrottling: false, offscreen: true } });
  try {
    await win.loadFile(path.join(dir, 'test.html'));
    const m = await win.webContents.executeJavaScript('window.measure()');
    // The tone's own slope is 0.033 per sample, so anything near that is
    // continuous audio. A step several times larger is the pop.
    const ok = m.oldVolume.max > 0.1 && m.newVolume.max < 0.05
      && m.oldStop.max > 0.1 && m.newStop.max < 0.05;
    finish(ok, {
      volumeChangeMidClip: { before: m.oldVolume, after: m.newVolume },
      stoppingAPlayingClip: { before: m.oldStop, after: m.newStop },
    });
  } catch (err) {
    finish(false, err.stack || String(err));
  }
});
