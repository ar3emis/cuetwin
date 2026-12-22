/**
 * Play must move the playhead even when the speaker will not play.
 *
 * Remotion's player waits for the shared AudioContext's output clock to be
 * seen moving before it advances a frame, and waits with no timeout. A device
 * whose clock stands still - a sleeping headset, a virtual speaker nobody is
 * draining - froze the playhead while already-started video ran on past its
 * out-point. That is simulated here the same way the device presents it:
 * getOutputTimestamp() never moves.
 */
const { app, BrowserWindow } = require('electron');
const { buildSync } = require('esbuild');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cuetwin-stall-test-'));
app.setPath('userData', path.join(dir, 'profile'));
const root = path.resolve(__dirname, '..');
const resultPath = path.join(root, 'scratch-stall-test.result.json');

const source = `
import React, {useContext, useEffect, useRef, useState} from 'react';
import {createRoot} from 'react-dom/client';
import {Player} from '@remotion/player';
import {AbsoluteFill, Internals} from 'remotion';
import {usePlaybackStallRescue, isStallMuted, RECOVERY_CHECK_MS} from './src/media/playbackStallRescue';
import {audioOutputAdvancing} from './src/media/audioOutput';
import {usePlaybackAudioRecovery} from './src/media/usePlaybackAudioRecovery';

// A device whose output clock never moves, which is what Remotion polls.
let deviceAlive = false;
const realTimestamp = AudioContext.prototype.getOutputTimestamp;
AudioContext.prototype.getOutputTimestamp = function () {
  return deviceAlive ? realTimestamp.call(this) : { contextTime: 0, performanceTime: 0 };
};

const graphs = {};
const rebuilds = {};
const Comp = ({name}) => {
  // Registers the shared context for routing, as the app's composition does.
  usePlaybackAudioRecovery();
  const shared = useContext(Internals.SharedAudioContext);
  useEffect(() => {
    const context = shared.audioContext;
    const analyser = context.createAnalyser();
    shared.gainNode.connect(analyser);
    const tone = context.createOscillator();
    tone.connect(shared.gainNode);
    tone.start();
    graphs[name] = {context, analyser};
    return () => { tone.stop(); tone.disconnect(); analyser.disconnect(); void context.close(); };
  }, [shared.audioContext]);
  return <AbsoluteFill style={{background: '#123'}} />;
};

const players = {};
function Preview({name, rescue, rebuild}) {
  const ref = useRef(null);
  const [player, setPlayer] = useState(null);
  const [key, setKey] = useState(0);
  const restartFrame = useRef(0);
  useEffect(() => {
    setPlayer(ref.current); players[name] = ref.current;
    if (key) ref.current.play();
  }, [key]);
  return (
    <div>
      <Player key={key} ref={ref} component={Comp} inputProps={{name}} durationInFrames={3000} fps={30}
        initialFrame={restartFrame.current}
        compositionWidth={320} compositionHeight={180} style={{width: 320, height: 180}} />
      {rescue ? <Rescue player={player} rebuild={rebuild ? () => {
        restartFrame.current = ref.current.getCurrentFrame();
        rebuilds[name] = (rebuilds[name] || 0) + 1; setKey(k => k + 1);
      } : undefined} /> : null}
    </div>
  );
}
function Rescue({player, rebuild}) {
  usePlaybackStallRescue(player, () => true, rebuild);
  return null;
}

createRoot(document.getElementById('root')).render(
  <>
    <Preview name="plain" rescue={false} />
    <Preview name="rescued" rescue={true} />
    <Preview name="rebuilt" rescue={true} rebuild={true} />
  </>,
);

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
// The recovery checks need this machine's real default output to run: a
// device that is itself stalled can never be seen coming back.
const realOutputWorks = async () => {
  const context = new AudioContext();
  try {
    await context.resume();
    const t0 = context.currentTime, w0 = performance.now();
    await wait(400);
    return context.currentTime - t0 >= ((performance.now() - w0) / 1000) * 0.5;
  } finally {
    void context.close();
  }
};

window.runStall = async () => {
  const deviceWorks = await realOutputWorks();
  for (let i = 0; i < 50 && !(players.plain && players.rescued); i++) await wait(50);
  const p = players.plain, r = players.rescued;
  p.play(); r.play();
  await wait(900);
  const early = { plain: p.getCurrentFrame(), rescued: r.getCurrentFrame() };
  await wait(3200);
  const late = { plain: p.getCurrentFrame(), rescued: r.getCurrentFrame(), rescuedMuted: r.isMuted() };

  // Play again while the device is still dead, the way the preview panel does
  // it: volume back up, unmute only if the rescue has not muted for the stall.
  r.pause();
  await wait(300);
  r.setVolume(1);
  if (!isStallMuted()) r.unmute();
  r.play();
  await wait(400);
  const replayFrom = r.getCurrentFrame();
  await wait(1500);
  const replay = { muted: r.isMuted(), stallMuted: isStallMuted(), advanced: r.getCurrentFrame() - replayFrom };

  // Something unmutes it anyway (what the preview panel used to do on every
  // Play): the rescue must mute again instead of waiting forever.
  r.unmute();
  await wait(300);
  const forcedFrom = r.getCurrentFrame();
  await wait(2700);
  const forced = { muted: r.isMuted(), advanced: r.getCurrentFrame() - forcedFrom };

  // A clock that crawls (the stalled fifine ran at under 1% of real time) is
  // not a live device; one that keeps real time is.
  const fake = (rate) => {
    const t0 = performance.now();
    return {
      state: 'running',
      get currentTime() { return ((performance.now() - t0) / 1000) * rate; },
      getOutputTimestamp() { return { contextTime: this.currentTime, performanceTime: performance.now() }; },
    };
  };
  const clocks = { crawling: await audioOutputAdvancing(fake(0.008)), realTime: await audioOutputAdvancing(fake(1)) };

  // The device comes back mid-play: the sound returns without a new Play.
  deviceAlive = true;
  await wait(RECOVERY_CHECK_MS + 1500);
  const midFrom = r.getCurrentFrame();
  await wait(800);
  const midPlay = { muted: r.isMuted(), stallMuted: isStallMuted(), advanced: r.getCurrentFrame() - midFrom };

  // The next Play keeps its sound.
  r.pause();
  await wait(400);
  r.play();
  await wait(1500);
  const recovered = { muted: r.isMuted(), frame: r.getCurrentFrame() };
  p.pause(); r.pause();
  const b = players.rebuilt;
  b.seekTo(120); b.play();
  await wait(500);
  await graphs.rebuilt.context.close();
  await wait(4300);
  const samples = new Float32Array(graphs.rebuilt.analyser.fftSize);
  graphs.rebuilt.analyser.getFloatTimeDomainData(samples);
  const rebuilt = { count: rebuilds.rebuilt, muted: players.rebuilt.isMuted(),
    frame: players.rebuilt.getCurrentFrame(), state: graphs.rebuilt.context.state,
    rms: Math.sqrt(samples.reduce((sum, value) => sum + value * value, 0) / samples.length) };
  players.rebuilt.pause();
  const blockedMedia = [...document.querySelectorAll('audio')].filter(el => el.error).length;
  return { deviceWorks, early, late, replay, forced, clocks, midPlay, recovered, rebuilt, blockedMedia };
};
`;

fs.writeFileSync(
  path.join(dir, 'test.js'),
  buildSync({
    stdin: { contents: source, resolveDir: root, loader: 'tsx' },
    bundle: true, write: false, platform: 'browser', format: 'iife',
    define: { 'process.env.NODE_ENV': '"development"' },
  }).outputFiles[0].text,
);
const csp = fs.readFileSync(path.join(root, 'index.html'), 'utf8').match(/<meta http-equiv="Content-Security-Policy"[^>]+>/)[0];
fs.writeFileSync(path.join(dir, 'test.html'), csp + '<div id="root"></div><script src="test.js"></script>');

function finish(ok, detail) {
  try { fs.writeFileSync(resultPath, JSON.stringify({ ok, detail, at: new Date().toISOString() }, null, 1)); }
  finally { app.exit(ok ? 0 : 1); }
}
process.on('uncaughtException', (error) => finish(false, error.stack || String(error)));
setTimeout(() => finish(false, 'stall test timed out'), 75000).unref();

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    show: false,
    webPreferences: { backgroundThrottling: false, offscreen: true, autoplayPolicy: 'no-user-gesture-required' },
  });
  win.webContents.setFrameRate(60);
  try {
    await win.loadFile(path.join(dir, 'test.html'));
    const m = await win.webContents.executeJavaScript('window.runStall()');
    const reproduced = m.late.plain <= 1;            // without the rescue it never moves
    const rescued = m.late.rescued > 30;             // with it, the picture plays
    const soundBack = m.recovered.muted === false;   // and sound returns once the device runs
    const freshAudio = m.rebuilt.count === 1 && !m.rebuilt.muted && m.rebuilt.frame > 150
      && m.rebuilt.state === 'running' && m.rebuilt.rms > 0.1;
    // Play again on a dead device keeps moving and stays muted.
    const replayed = m.replay.muted && m.replay.stallMuted && m.replay.advanced > 20;
    // An unmute behind the rescue's back is undone instead of freezing.
    const remuted = m.forced.muted && m.forced.advanced > 15;
    const crawlIsDead = m.clocks.crawling === false && m.clocks.realTime === true;
    const backMidPlay = m.midPlay.muted === false && !m.midPlay.stallMuted && m.midPlay.advanced > 10;
    // Without a working output on this machine the device can never be seen
    // coming back, so the recovery checks are reported as skipped, not passed.
    const recovery = m.deviceWorks ? backMidPlay && soundBack && freshAudio : true;
    finish(reproduced && rescued && replayed && remuted && crawlIsDead && recovery && m.blockedMedia === 0,
      { ...m, reproduced, rescued, replayed, remuted, crawlIsDead, backMidPlay, soundBack, freshAudio,
        recoveryChecks: m.deviceWorks ? 'run' : 'SKIPPED - default audio output is not running on this machine' });
  } catch (err) {
    finish(false, err.stack || String(err));
  }
});
