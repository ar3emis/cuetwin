import { createContext, useContext, useEffect } from 'react';
import { Internals } from 'remotion';
import { registerAudioContext } from './audioOutput';
import { registerPlaybackAudioGraph, isSeekGateOpen, isPreviewAudioMuted } from './playbackHold';
import { isMediaHeld } from './releaseProjectMedia';

const EmptyCtx = createContext(null);

/**
 * Keep the Remotion / timeline AudioContext registered for output routing.
 * Do NOT pause playback when currentTime stalls - that falsely blames a working
 * Windows speaker whenever preview hitches, a sink switch lags, or the tab
 * briefly freezes. Resume the context if it suspends; leave playhead alone.
 */
export function usePlaybackAudioRecovery() {
  const shared = useContext(Internals.SharedAudioContext ?? EmptyCtx);
  const buffering = useContext(Internals.BufferingContextReact);
  const [playing] = Internals.Timeline.usePlayingState();
  useEffect(() => {
    const context = shared?.audioContext;
    if (!context) return;
    const untrack = registerPlaybackAudioGraph(context, shared.gainNode ?? null);
    const unregister = registerAudioContext(context);

    const kick = () => {
      // A suspended graph is intentional while paused, seeking or buffering.
      // Waking it here lets narration run ahead of the frozen picture.
      if (!playing || buffering?.buffering.current || isSeekGateOpen() || isMediaHeld() || isPreviewAudioMuted()) return;
      if (context.state === 'suspended') {
        void context.resume().catch(() => undefined);
      }
      void shared?.resume?.();
    };

    const onVis = () => {
      if (document.visibilityState === 'visible') kick();
    };
    document.addEventListener('visibilitychange', onVis);

    const timer = window.setInterval(() => {
      // Soft recovery only - never setPlaying(false) from a clock stall.
      if (context.state === 'suspended') kick();
    }, 1500);

    return () => {
      untrack();
      unregister();
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVis);
    };
  }, [shared, playing, buffering]);
}
