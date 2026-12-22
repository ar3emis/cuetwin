import { useEffect, useRef } from 'react';
import type { PlayerRef } from '@remotion/player';
import { toast } from '../ui/toast';
import { audioOutputAdvancing, rescueAudioOutput, routedAudioContexts } from './audioOutput';
import { isPreviewAudioMuted } from './playbackHold';

/** No new frame for this long, while the player says it is playing, is a stall. */
export const STALL_MS = 1200;
const TICK_MS = 250;
/** While muted for a dead device, how often to look for it coming back. */
export const RECOVERY_CHECK_MS = 3000;

export type StallStage = 'ok' | 'rerouted' | 'recreated' | 'muted';

/**
 * The player muted because its speaker's clock stopped. Anything that would
 * normally unmute the preview on Play must leave it muted while this is set,
 * or Remotion goes straight back to waiting on the dead clock.
 */
let stallMuted = false;
export function isStallMuted() {
  return stallMuted;
}

/**
 * The decision, kept apart from the timers so it can be checked on its own:
 * given how long the frame has stood still and what has been tried, what next?
 * A stall after the player was already muted means something unmuted it while
 * the device is still dead (a Play that resets the volume), so mute again.
 */
export function nextStallStep(stage: StallStage, stalledMs: number): 'wait' | 'reroute' | 'mute' {
  if (stalledMs < STALL_MS) return 'wait';
  if (stage === 'ok') return 'reroute';
  return 'mute';
}

/**
 * Keep the playhead moving when the audio device will not.
 *
 * Remotion's player will not advance a frame until the shared AudioContext's
 * output clock is seen moving, and it waits for that with no timeout. A
 * sleeping headset or a virtual speaker nobody drains reports "running" while
 * that clock stands still - so Play did nothing to the playhead, while the
 * video that had already been told to play ran on past its out-point.
 *
 * First the output is reopened on the system default, which wakes most parked
 * devices. If that fails, replace the failed audio graph once. If the fresh
 * context also fails, the preview plays muted - Remotion does not wait for the
 * audio clock when muted - and says why. The device is checked every few
 * seconds while playing and on every Play; the sound comes back as soon as its
 * clock keeps real time again.
 */
export function usePlaybackStallRescue(
  player: PlayerRef | null,
  wantsPlayback: () => boolean,
  recreatePlayer?: () => void,
) {
  // Read through a ref: the caller's function changes every render, and the
  // stall bookkeeping below must survive those renders.
  const wants = useRef(wantsPlayback);
  wants.current = wantsPlayback;
  const recreate = useRef(recreatePlayer);
  recreate.current = recreatePlayer;
  // Keep the retry budget across the replacement player's mount.
  const recreated = useRef(false);
  useEffect(() => {
    if (!player) return;
    let lastFrame = Number.NaN;
    let still = 0;
    let stage: StallStage = recreated.current ? 'recreated' : 'ok';
    let mutedForStall = false;
    let wasPlaying = false;
    let lastRecoveryCheck = 0;
    let checking = false;
    let disposed = false;
    let buffering = false;
    let probing = false;
    /** The audio clock was found dead during this stall; later stages need no second probe. */
    let deadConfirmed = false;
    const onWaiting = () => { buffering = true; };
    const onResume = () => { buffering = false; still = performance.now(); };
    player.addEventListener('waiting', onWaiting);
    player.addEventListener('resume', onResume);

    const setMutedForStall = (muted: boolean) => {
      mutedForStall = muted;
      stallMuted = muted;
    };

    /** Unmute only once the device's clock keeps up with real time again. */
    const tryRecover = () => {
      if (checking || !mutedForStall) return;
      const context = routedAudioContexts()[0];
      if (!context) return;
      checking = true;
      lastRecoveryCheck = performance.now();
      // A muted player never resumes the context itself, so wake it first -
      // otherwise a healthy device would look dead forever.
      void context.resume().catch(() => undefined)
        .then(() => audioOutputAdvancing(context))
        .then((alive) => {
          checking = false;
          if (disposed || !alive || !mutedForStall) return;
          setMutedForStall(false);
          stage = 'ok';
          still = performance.now();
          if (!isPreviewAudioMuted()) {
            try { player.unmute(); } catch { /* player gone */ }
          }
        }, () => { checking = false; });
    };

    const tick = () => {
      let playing = false;
      try {
        playing = wants.current() && player.isPlaying() && !buffering;
      } catch {
        playing = false;
      }

      // A fresh Play: if we muted to get past a dead device, and it is alive
      // again, the user gets their sound back.
      if (playing && !wasPlaying) tryRecover();
      wasPlaying = playing;

      if (!playing) {
        if (!wants.current()) recreated.current = false;
        lastFrame = Number.NaN;
        still = 0;
        deadConfirmed = false;
        if (!mutedForStall) stage = 'ok';
        return;
      }

      // Chromium closes the context on a device/renderer failure even when
      // Remotion's picture clock keeps advancing. Recover the sound too.
      if (!recreated.current && recreate.current
        && routedAudioContexts(true).some((context) => context.state === 'closed')) {
        recreated.current = true;
        stage = 'recreated';
        recreate.current();
        return;
      }

      let frame = Number.NaN;
      try {
        frame = player.getCurrentFrame();
      } catch {
        return;
      }
      if (frame !== lastFrame) {
        lastFrame = frame;
        still = performance.now();
        deadConfirmed = false;
        if (mutedForStall && performance.now() - lastRecoveryCheck >= RECOVERY_CHECK_MS) tryRecover();
        return;
      }

      const step = nextStallStep(stage, performance.now() - still);
      if (step !== 'wait') {
        // A frozen picture is not proof of a dead speaker: a heavy frame, a
        // seek or a decode hiccup stalls it too. Rerouting, rebuilding the
        // player and muting on a healthy device is what restarted playback and
        // raised the false "speaker not playing audio" warning. Only escalate
        // when the audio clock itself is not keeping real time.
        if (deadConfirmed) { escalate(step); return; }
        if (probing) return;
        const context = routedAudioContexts()[0];
        if (!context) { still = performance.now(); return; }
        probing = true;
        void context.resume().catch(() => undefined)
          .then(() => audioOutputAdvancing(context, 200))
          .then((alive) => alive, () => false)
          .then((alive) => {
            probing = false;
            if (disposed) return;
            if (alive) { still = performance.now(); return; }
            deadConfirmed = true;
            let stillPlaying = false;
            try { stillPlaying = wants.current() && player.isPlaying(); } catch { /* player gone */ }
            if (stillPlaying) escalate(step);
          });
        return;
      }
    };

    const escalate = (step: 'reroute' | 'mute') => {
      if (step === 'reroute') {
        stage = 'rerouted';
        still = performance.now();
        void rescueAudioOutput();
        return;
      }
      if (step === 'mute') {
        still = performance.now();
        if (stage === 'muted') {
          // Already handled once: something unmuted the player while the
          // device is still dead. Mute again, quietly.
          setMutedForStall(true);
          try { player.mute(); } catch { /* player gone */ }
          return;
        }
        // A device error can permanently close the context. Resuming or
        // selecting its existing sink cannot repair it; create a fresh player
        // and audio graph, retaining the store's transport and playhead.
        if (!recreated.current && recreate.current) {
          recreated.current = true;
          stage = 'recreated';
          recreate.current();
          return;
        }
        stage = 'muted';
        setMutedForStall(true);
        lastRecoveryCheck = performance.now();
        try { player.mute(); } catch { /* player gone */ }
        toast(
          'Your speaker is not playing audio, so the preview is playing without sound. '
            + 'Reconnect or wake your headphones, or pick another output in Settings.',
          'info',
        );
      }
    };

    const id = window.setInterval(tick, TICK_MS);
    return () => {
      disposed = true;
      player.removeEventListener('waiting', onWaiting);
      player.removeEventListener('resume', onResume);
      window.clearInterval(id);
      if (mutedForStall) stallMuted = false;
    };
  }, [player]);
}
