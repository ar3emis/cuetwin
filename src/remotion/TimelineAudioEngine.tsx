import React, { useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Internals, useBufferState, useCurrentFrame, useVideoConfig } from 'remotion';
import { audioSrcCandidates, planClipAudioStart } from '../media/timelineAudioClock';
import { fadeOutAudioSource, scheduleAudioEnvelope } from '../media/audioEnvelope';
import { applyAudioOutput } from '../media/audioOutput';
import { isPreviewAudioMuted, isSeekGateOpen, keepPlaybackGain, restorePlaybackGain, subscribePlaybackHalt, subscribePreviewAudioMute } from '../media/playbackHold';
import { isMediaHeld, subscribeMediaHold } from '../media/releaseProjectMedia';
import { useProjectStore } from '../store/projectStore';
import type { TimelineClip, Transition } from '../types';
import { VOLUME_LINEAR_MAX } from '../media/volumeDb';
import { duckGainAt, duckSpansFor, timelineHasDucking } from '../edit/ducking';
import { clipEnvelopeGain, envelopeBreakpoints, gainKeys, hasAudioEnvelope } from '../edit/clipGain';

const EmptyCtx = React.createContext(null);
const PRELOAD_AHEAD_SEC = 20;
const START_AHEAD_SEC = 1.25;
const LOOKAHEAD_SEC = 0.012;
/** Beyond this the clocks disagree for another reason; follow the picture. */
const MAX_RESUME_WAIT_SEC = 2;

type SharedAudio = {
  audioContext: AudioContext | null;
  gainNode: GainNode | null;
  audioSyncAnchor?: { value: number };
  resume?: () => Promise<void> | void;
  suspend?: () => Promise<void> | void;
  getIsResumingAudioContext?: () => Promise<void> | null;
};

/** `gain` is the clip's envelope; `trim` is its volume. Kept apart so a
 *  volume change cannot cancel a fade that is still running. */
type LiveBuffer = { kind: 'buffer'; id: string; source: AudioBufferSourceNode; gain: GainNode; trim: GainNode; startTime: number; endTime: number; offset: number; rate: number };
type LiveHtml = { kind: 'html'; id: string; el: HTMLAudioElement; timers: number[] };
type LiveNode = LiveBuffer | LiveHtml;

type AudioPlanReport = {
  id: string;
  name: string;
  offset: number;
  duration: number;
  when: number;
  queuedAt: number;
  heardFrom: number;
  clipStart: number;
  trim: number;
  fromStart: boolean;
};

type TimelineAudioDebug = {
  engine: 'timeline-clock';
  playing: boolean;
  compositionTimeSec: number;
  decodedReady: number;
  decodedPending: number;
  live: number;
  plans: AudioPlanReport[];
  decodeFailures: string[];
};

const buffers = new Map<string, AudioBuffer | Promise<AudioBuffer>>();
const failedSrcs = new Set<string>();
const recentPlans: AudioPlanReport[] = [];
const firstQueued = new Map<string, number>();
const decodeFailures: string[] = [];

function rememberDecodeFailure(src: string, err: unknown) {
  failedSrcs.add(src);
  const message = err instanceof Error ? err.message : String(err || 'decode failed');
  const label = `${src.split('/').pop() || src}: ${message}`.slice(0, 180);
  if (!decodeFailures.includes(label)) decodeFailures.push(label);
  if (decodeFailures.length > 8) decodeFailures.splice(0, decodeFailures.length - 8);
}

function createTimelineSource(context: AudioContext) {
  // Play() also halts leftover preview buffers. That halt must not kill the
  // take we just scheduled, or the opening is chopped and restarted as noise.
  return AudioContext.prototype.createBufferSource.call(context);
}

function publishAudioDebug(partial: Omit<TimelineAudioDebug, 'engine' | 'plans' | 'decodedReady' | 'decodedPending' | 'decodeFailures'>) {
  let decodedReady = 0;
  let decodedPending = 0;
  for (const value of buffers.values()) {
    if (value instanceof Promise) decodedPending += 1;
    else decodedReady += 1;
  }
  const report: TimelineAudioDebug = {
    engine: 'timeline-clock',
    ...partial,
    decodedReady,
    decodedPending,
    plans: recentPlans.slice(-24),
    decodeFailures: decodeFailures.slice(-8),
  };
  (window as Window & { __cuetwinTimelineAudio?: TimelineAudioDebug }).__cuetwinTimelineAudio = report;
}

function decodeSrc(context: AudioContext, src: string): Promise<AudioBuffer> {
  const hit = buffers.get(src);
  if (hit instanceof Promise) return hit;
  if (hit) return Promise.resolve(hit);
  if (failedSrcs.has(src)) return Promise.reject(new Error('audio missing'));
  const pending = fetch(src)
    .then((res) => {
      if (!res.ok) throw new Error(`audio ${res.status}`);
      return res.arrayBuffer();
    })
    .then((bytes) => context.decodeAudioData(bytes.slice(0)))
    .then((buf) => {
      buffers.set(src, buf);
      return buf;
    })
    .catch((err) => {
      buffers.delete(src);
      rememberDecodeFailure(src, err);
      throw err;
    });
  buffers.set(src, pending);
  return pending;
}

function originalSrcFor(
  clip: TimelineClip,
  originals?: Map<string, string>,
): string | undefined {
  if (!clip.assetId || !originals) return undefined;
  return originals.get(clip.assetId);
}

async function decodeClipSrc(
  context: AudioContext,
  clip: TimelineClip,
  originals?: Map<string, string>,
): Promise<AudioBuffer | { htmlSrc: string }> {
  const srcs = audioSrcCandidates(clip.src, originalSrcFor(clip, originals));
  if (!srcs.length) throw new Error('no audio src');
  for (const src of srcs) {
    try {
      return await decodeSrc(context, src);
    } catch {
      /* try the original file next */
    }
  }
  const htmlSrc =
    srcs.find((src) => !/cuetwin-cache|doppelcut-cache|luminacut-cache/i.test(src)) ||
    srcs[srcs.length - 1];
  return { htmlSrc };
}

/** Source seconds this node has already sent to the speaker (fade included). */
function heardOffset(node: LiveNode, context: AudioContext): number | null {
  if (node.kind === 'html') {
    return node.el.paused && node.el.currentTime === 0 ? null : node.el.currentTime;
  }
  const until = Math.min(node.endTime, context.currentTime + 0.006);
  if (until <= node.startTime) return null;
  return node.offset + (until - node.startTime) * node.rate;
}

function stopNode(node: LiveNode, context: AudioContext) {
  if (node.kind === 'html') {
    for (const timer of node.timers) window.clearTimeout(timer);
    const el = node.el;
    try {
      el.pause();
      el.removeAttribute('src');
      el.load();
    } catch {
      /* already stopped */
    }
    try {
      el.remove();
    } catch {
      /* not attached */
    }
    return;
  }
  const now = context.currentTime;
  let stopAt = now;
  try {
    stopAt = fadeOutAudioSource(node.source, node.gain.gain, now, node.endTime, node.startTime);
  } catch {
    try { node.source.stop(); } catch { /* already stopped */ }
  }
  // Disconnect only once the fade has actually played out.
  window.setTimeout(() => {
    try {
      node.source.disconnect();
      node.gain.disconnect();
      node.trim.disconnect();
    } catch {
      /* already disconnected */
    }
  }, Math.ceil((stopAt - now) * 1000) + 20);
}

function clipKey(clip: TimelineClip) {
  return [
    clip.id,
    clip.src || '',
    clip.startFrame,
    clip.durationFrames,
    clip.trimBefore,
    // A duck changes the gain curve of every clip it overlaps, so the whole
    // schedule has to be rebuilt when one is added, moved or re-timed.
    clip.duck ?? 0,
    clip.playbackRate || 1,
    clip.freeze ? 1 : 0,
    clip.fadeIn || 0,
    clip.fadeOut || 0,
    ...gainKeys(clip).map((key) => `${key.at},${key.gain},${key.ease || ''}`),
  ].join(':');
}

/**
 * Preview-only: keep decoded takes on the shared AudioContext and start them
 * on the composition clock so the first words of a clip are actually heard.
 */
function easeAudio(t: number) {
  return t * t * (3 - 2 * t);
}

function joinGainAt(
  localSec: number,
  durationSec: number,
  join: { inFrames: number; outFrames: number; inKind?: string; outKind?: string } | undefined,
  fps: number,
  base: number,
): number {
  if (base <= 0) return 0;
  if (!join) return base;
  let g = base;
  const inSec = (join.inFrames || 0) / fps;
  const outSec = (join.outFrames || 0) / fps;
  if (inSec > 0 && localSec < inSec) {
    const p = Math.max(0, Math.min(1, localSec / inSec));
    const ee = easeAudio(p);
    g *= join.inKind === 'fade' ? Math.max(0, ee * 2 - 1) : ee;
  }
  if (outSec > 0 && localSec > durationSec - outSec) {
    const p = Math.max(0, Math.min(1, (localSec - (durationSec - outSec)) / outSec));
    const ee = easeAudio(p);
    g *= join.outKind === 'fade' ? Math.max(0, 1 - ee * 2) : 1 - ee;
  }
  return g;
}

export function TimelineAudioEngine({
  clips,
  originalSrcByAssetId,
  transitions = [],
}: {
  clips: TimelineClip[];
  originalSrcByAssetId?: Map<string, string>;
  transitions?: Transition[];
}) {
  const { fps } = useVideoConfig();
  const shared = useContext((Internals.SharedAudioContext ?? EmptyCtx) as React.Context<SharedAudio | null>);
  const buffering = useContext(Internals.BufferingContextReact);
  const { delayPlayback } = useBufferState();
  const [playerPlaying] = Internals.Timeline.usePlayingState();
  const wantsPlayback = useProjectStore((s) => s.isPlaying && !s.scrubbing && !s.selectedAssetId);
  const playing = playerPlaying && wantsPlayback;
  // Use the composition frame, not a second React render of the UI playhead.
  const playhead = useCurrentFrame();
  const held = useSyncExternalStore(subscribeMediaHold, isMediaHeld, () => false);
  const previewMuted = useSyncExternalStore(subscribePreviewAudioMute, isPreviewAudioMuted, () => false);
  const nodesRef = useRef<LiveNode[]>([]);
  // How far each take has been heard in this play. Kept outside the schedule
  // effect: that effect re-runs whenever the transport context changes identity
  // (a buffering hiccup, a re-render of the player), and a rebuild that forgot
  // what was already heard restarted every live take from the lagging picture
  // frame - the same words played again, heard as an echo.
  const heardRef = useRef(new Map<string, number>());
  const heardEpochRef = useRef(0);
  const clipsRef = useRef(clips);
  const frameRef = useRef(playhead);
  const lastFrameRef = useRef(playhead);
  const [seekEpoch, setSeekEpoch] = useState(0);
  const originalsRef = useRef(originalSrcByAssetId);
  originalsRef.current = originalSrcByAssetId;
  const joinsByClip = useMemo(() => {
    const map = new Map<string, { inFrames: number; outFrames: number; inKind?: string; outKind?: string }>();
    for (const t of transitions) {
      const out = map.get(t.fromClipId) || { inFrames: 0, outFrames: 0 };
      out.outKind = t.kind;
      out.outFrames = t.durationFrames;
      map.set(t.fromClipId, out);
      const inc = map.get(t.toClipId) || { inFrames: 0, outFrames: 0 };
      inc.inKind = t.kind;
      inc.inFrames = t.durationFrames;
      map.set(t.toClipId, inc);
    }
    return map;
  }, [transitions]);
  const joinsRef = useRef(joinsByClip);
  joinsRef.current = joinsByClip;
  const sharedRef = useRef(shared);
  sharedRef.current = shared;
  const planKeys = useMemo(() => {
    const audioClips = clips.filter((clip) => clip.kind === 'audio');
    const duckKey = timelineHasDucking(audioClips)
      ? audioClips.filter((clip) => (clip.duck || 0) > 0)
        .map((clip) => `${clip.id}:${clip.startFrame}:${clip.durationFrames}:${clip.duck}`).join('|')
      : '';
    return new Map(audioClips.map((clip) => {
      const join = joinsByClip.get(clip.id);
      return [clip.id, `${clipKey(clip)}:${originalSrcFor(clip, originalSrcByAssetId) || ''}:${join?.inFrames || 0}:${join?.outFrames || 0}:${join?.inKind || ''}:${join?.outKind || ''}:${duckKey}`];
    }));
  }, [clips, originalSrcByAssetId, joinsByClip]);
  const planKeysRef = useRef(planKeys);
  planKeysRef.current = planKeys;
  const layoutKey = useMemo(() => [...planKeys.values()].join('|'), [planKeys]);

  clipsRef.current = clips;

  // Live volume: apply clip.volume to already-playing nodes so the Properties
  // dB slider is audible immediately (schedule used to bake gain once).
  useEffect(() => {
    const context = shared?.audioContext;
    const now = context && context.state !== 'closed' ? context.currentTime : 0;
    for (const node of nodesRef.current) {
      const clip = clips.find((c) => c.id === node.id);
      if (!clip) continue;
      const volume = Math.max(0, Math.min(VOLUME_LINEAR_MAX, clip.volume ?? 1));
      if (node.kind === 'buffer') {
        // Only the trim moves. The envelope on `gain` - edge fades, the
        // transition curve, the duck - is left running, so a store update
        // while a take is playing no longer cancels its fade-out.
        try {
          if (Math.abs(node.trim.gain.value - volume) > 0.0005) {
            node.trim.gain.cancelScheduledValues(now);
            node.trim.gain.setValueAtTime(node.trim.gain.value, now);
            node.trim.gain.linearRampToValueAtTime(volume, now + 0.01);
          }
        } catch {
          /* closed */
        }
      } else {
        node.el.volume = Math.min(1, volume * duckGainAt(clip, clips, frameRef.current)
          * (hasAudioEnvelope(clip) ? clipEnvelopeGain(clip, frameRef.current - clip.startFrame) : 1));
      }
    }
  }, [clips, shared?.audioContext]);

  frameRef.current = playhead;

  // Media elements carry a plain volume, not a scheduled curve, so their duck
  // is followed here as the playhead moves. Buffer nodes already have the
  // whole envelope scheduled and are left alone.
  useEffect(() => {
    if (!timelineHasDucking(clipsRef.current) && !clipsRef.current.some(hasAudioEnvelope)) return;
    for (const node of nodesRef.current) {
      if (node.kind === 'buffer') continue;
      const clip = clipsRef.current.find((c) => c.id === node.id);
      if (!clip) continue;
      const volume = Math.max(0, Math.min(VOLUME_LINEAR_MAX, clip.volume ?? 1))
        * duckGainAt(clip, clipsRef.current, playhead)
        * (hasAudioEnvelope(clip) ? clipEnvelopeGain(clip, playhead - clip.startFrame) : 1);
      node.el.volume = Math.min(1, volume);
    }
  }, [playhead]);

  useEffect(() => {
    const delta = Math.abs(playhead - lastFrameRef.current);
    lastFrameRef.current = playhead;
    // Dropped visual frames are not a seek. Rebuilding audio on a slow frame
    // stops a healthy source mid-word and can sound like a random pop.
    if (playing ? isSeekGateOpen() : delta > Math.max(2, fps / 4)) setSeekEpoch((n: number) => n + 1);
  }, [playhead, fps, playing]);

  const audioContext = shared?.audioContext ?? null;
  const gainNode = shared?.gainNode ?? null;

  useEffect(() => {
    if (!audioContext) return;
    for (const clip of clipsRef.current) {
      // Decoding an entire long project at once competes with video playback.
      const at = frameRef.current / fps;
      if (clip.kind === 'audio' && (clip.startFrame + clip.durationFrames) / fps > at
        && clip.startFrame / fps <= at + PRELOAD_AHEAD_SEC) {
        void decodeClipSrc(audioContext, clip, originalsRef.current).catch(() => undefined);
      }
    }
  }, [layoutKey, audioContext, fps]);

  useEffect(() => {
    const context = audioContext;
    const dest = gainNode || context?.destination;
    if (!context || !dest) return;

    const stopAll = () => {
      for (const node of nodesRef.current) stopNode(node, context);
      nodesRef.current = [];
    };

    if (!playing || held || previewMuted) {
      heardRef.current.clear();
      stopAll();
      firstQueued.clear();
      publishAudioDebug({
        playing: false,
        compositionTimeSec: frameRef.current / fps,
        live: 0,
      });
      return;
    }

    let cancelled = false;
    let gen = 0;
    let waitingForOutput: Promise<void> | null = null;
    const scheduled = new Set<string>();
    const finished = new Set<string>();
    const plannedKeys = new Map<string, string>();
    // How far each take has already been heard during this play. A rebuild
    // after a hold continues from here; restarting from the picture frame
    // replayed words the speaker had already played (an echo).
    // A real seek (the epoch moved) forgets it; a rebuild in the same play keeps it.
    if (heardEpochRef.current !== seekEpoch) {
      heardEpochRef.current = seekEpoch;
      heardRef.current.clear();
    }
    const heardUpTo = heardRef.current;
    const decodeHolds = new Set<{ unblock: () => void }>();
    if (!buffering?.buffering.current) void sharedRef.current?.resume?.();
    restorePlaybackGain();

    const resetSchedule = () => {
      gen += 1;
      for (const node of nodesRef.current) {
        const heard = heardOffset(node, context);
        if (heard !== null) heardUpTo.set(node.id, Math.max(heard, heardUpTo.get(node.id) ?? 0));
      }
      stopAll();
      scheduled.clear();
      finished.clear();
      plannedKeys.clear();
      firstQueued.clear();
    };

    // Continue a take from what was already heard. A voice that ran ahead of
    // the held picture waits for it instead of repeating itself.
    const resumeAfterHeard = (id: string, offset: number, rate: number) => {
      const heard = heardUpTo.get(id);
      if (heard === undefined || heard <= offset + 0.01) return { offset, delay: 0 };
      const delay = (heard - offset) / rate;
      return { offset: heard, delay: Math.min(delay, MAX_RESUME_WAIT_SEC) };
    };

    const startClip = (clip: TimelineClip, queuedAt: number, buffer: AudioBuffer, key: string) => {
      if (cancelled || !playing || buffering?.buffering.current) return;
      const sourceGen = gen;
      if (nodesRef.current.some((n: LiveNode) => n.id === clip.id)) return;
      const playbackRate = clip.playbackRate && clip.playbackRate > 0 ? clip.playbackRate : 1;
      const joinEarly = joinsRef.current.get(clip.id);
      const headFrames = Math.floor((joinEarly?.inFrames || 0) / 2);
      const tailFrames = Math.floor((joinEarly?.outFrames || 0) / 2);
      const seqFromFrame = Math.max(0, clip.startFrame - headFrames);
      const clippedHead = clip.startFrame - seqFromFrame;
      const lengthFrames = clip.durationFrames + clippedHead + tailFrames;
      const trimFrames = Math.max(0, clip.trimBefore - Math.round(clippedHead * playbackRate));
      const clipStartSec = seqFromFrame / fps;
      const nowComp = frameRef.current / fps;
      // Only start from sample 0 when the playhead is actually at the in-point.
      // A stale first-queue time made every take start over after it finished.
      const nearInPoint = nowComp <= clipStartSec;
      const heardFrom = nearInPoint ? Math.min(nowComp, clipStartSec) : nowComp;
      const plan = planClipAudioStart({
        clipStartSec,
        clipDurationSec: lengthFrames / fps,
        trimSec: trimFrames / fps,
        sourceDurationSec: buffer.duration,
        compositionTimeSec: heardFrom,
        contextTimeSec: context.currentTime,
        audioAnchorSec: sharedRef.current?.audioSyncAnchor?.value,
        playbackRate,
        lookaheadSec: LOOKAHEAD_SEC,
      });
      if (!plan || plan.duration <= 0 || plan.offset >= buffer.duration - 0.005) {
        scheduled.delete(clip.id);
        return;
      }
      let when = Math.max(context.currentTime + LOOKAHEAD_SEC, plan.when);
      // A future take must stay in the future. Clamping a stale `when` to now
      // is what stacked every voice into noise.
      if (heardFrom < clipStartSec - 0.01 && when <= context.currentTime + 0.002) {
        scheduled.delete(clip.id);
        return;
      }
      const late = Math.max(0, when - plan.when);
      let offset = Math.min(buffer.duration - 0.005, plan.offset + (nearInPoint ? 0 : late * playbackRate));
      const resume = resumeAfterHeard(clip.id, offset, playbackRate);
      when += resume.delay;
      offset = Math.min(buffer.duration - 0.005, resume.offset);
      const duration = Math.max(0, Math.min(plan.duration - (offset - plan.offset), buffer.duration - offset));
      if (duration <= 0.01) {
        scheduled.delete(clip.id);
        if (heardUpTo.has(clip.id)) finished.add(clip.id);
        return;
      }
      const trimSec = clip.trimBefore / fps;
      recentPlans.push({
        id: clip.id,
        name: clip.name || clip.id,
        offset,
        duration,
        when,
        queuedAt,
        heardFrom,
        clipStart: clipStartSec,
        trim: trimSec,
        fromStart: Math.abs(offset - trimSec) < 0.02,
      });
      if (recentPlans.length > 48) recentPlans.splice(0, recentPlans.length - 24);
      const source = createTimelineSource(context);
      // Two gains, on purpose: `gain` carries the clip's shape (edge fades,
      // transition curve, ducking) and `trim` carries its volume. Changing the
      // volume used to cancel the scheduled envelope, which cut the clip's
      // fade-out and ended it at full level - a pop at the end of the take.
      const gain = context.createGain();
      const trim = context.createGain();
      source.buffer = buffer;
      source.playbackRate.value = playbackRate;
      source.connect(gain);
      gain.connect(trim);
      trim.connect(dest);
      const join = joinsRef.current.get(clip.id);
      const volume = Math.max(0, Math.min(VOLUME_LINEAR_MAX, clip.volume ?? 1));
      trim.gain.value = volume;
      const audibleDuration = duration / playbackRate;
      const localStart = (offset - trimFrames / fps) / playbackRate;
      // Ducking is part of the clip's gain curve, so the preview dips exactly
      // where the export will: one envelope, scheduled with the fades.
      const ducked = duckSpansFor(clip, clipsRef.current).length > 0;
      const duckAt = (t: number) =>
        duckGainAt(clip, clipsRef.current, seqFromFrame + (localStart + t) * fps);
      // The clip's own fades and volume keys, on its own frames (the
      // transition head sits in front of frame 0).
      const shaped = hasAudioEnvelope(clip);
      const envOpts = { skipIn: (join?.inFrames || 0) > 0, skipOut: (join?.outFrames || 0) > 0 };
      const envAt = (t: number) => (shaped ? clipEnvelopeGain(clip, (localStart + t) * fps - clippedHead, envOpts) : 1);
      try {
        // Edge fades always apply, even when only one end has a transition.
        // After a seek, continue that transition at the current clip time.
        scheduleAudioEnvelope(gain.gain, when, audibleDuration, join || ducked || shaped
          ? (t) => joinGainAt(localStart + t, lengthFrames / fps, join, fps, 1) * duckAt(t) * envAt(t)
          : undefined,
        shaped ? envelopeBreakpoints(clip, fps).map((s) => s + clippedHead / fps - localStart) : undefined);
        source.start(when, offset, duration);
      } catch {
        scheduled.delete(clip.id);
        try {
          source.disconnect();
          gain.disconnect();
          trim.disconnect();
        } catch {
          /* closed */
        }
        return;
      }
      const live: LiveBuffer = { kind: 'buffer', id: clip.id, source, gain, trim, startTime: when, endTime: when + audibleDuration, offset, rate: playbackRate };
      nodesRef.current.push(live);
      publishAudioDebug({
        playing: true,
        compositionTimeSec: frameRef.current / fps,
        live: nodesRef.current.length,
      });
      source.addEventListener(
        'ended',
        () => {
          try {
            source.disconnect();
            gain.disconnect();
            trim.disconnect();
          } catch {
            /* stopped */
          }
          nodesRef.current = nodesRef.current.filter((n: LiveNode) => n.kind !== 'buffer' || n.source !== source);
          if (gen === sourceGen && plannedKeys.get(clip.id) === key) {
            scheduled.delete(clip.id);
            firstQueued.delete(clip.id);
            heardUpTo.set(clip.id, Math.max(offset + duration, heardUpTo.get(clip.id) ?? 0));
            if (!cancelled) finished.add(clip.id);
          }
        },
        { once: true },
      );
    };

    const startHtmlClip = (clip: TimelineClip, queuedAt: number, htmlSrc: string, key: string) => {
      if (cancelled || !playing || buffering?.buffering.current) return;
      const sourceGen = gen;
      if (nodesRef.current.some((n: LiveNode) => n.id === clip.id)) return;
      const playbackRate = clip.playbackRate && clip.playbackRate > 0 ? clip.playbackRate : 1;
      const clipStartSec = clip.startFrame / fps;
      const nowComp = frameRef.current / fps;
      const nearInPoint = nowComp <= clipStartSec;
      const heardFrom = nearInPoint ? Math.min(nowComp, clipStartSec) : nowComp;
      const plan = planClipAudioStart({
        clipStartSec,
        clipDurationSec: clip.durationFrames / fps,
        trimSec: clip.trimBefore / fps,
        compositionTimeSec: heardFrom,
        contextTimeSec: context.currentTime,
        audioAnchorSec: sharedRef.current?.audioSyncAnchor?.value,
        playbackRate,
        lookaheadSec: LOOKAHEAD_SEC,
      });
      if (!plan || plan.duration <= 0) {
        scheduled.delete(clip.id);
        return;
      }
      let when = Math.max(context.currentTime + LOOKAHEAD_SEC, plan.when);
      if (heardFrom < clipStartSec - 0.01 && when <= context.currentTime + 0.002) {
        scheduled.delete(clip.id);
        return;
      }
      const late = Math.max(0, when - plan.when);
      const resume = resumeAfterHeard(clip.id, plan.offset + (nearInPoint ? 0 : late * playbackRate), playbackRate);
      when += resume.delay;
      const offset = resume.offset;
      const duration = plan.duration - (offset - plan.offset);
      if (duration <= 0.01) {
        scheduled.delete(clip.id);
        if (heardUpTo.has(clip.id)) finished.add(clip.id);
        return;
      }
      const trimSec = clip.trimBefore / fps;
      recentPlans.push({
        id: clip.id,
        name: clip.name || clip.id,
        offset,
        duration,
        when,
        queuedAt,
        heardFrom,
        clipStart: clipStartSec,
        trim: trimSec,
        fromStart: Math.abs(offset - trimSec) < 0.02,
      });
      if (recentPlans.length > 48) recentPlans.splice(0, recentPlans.length - 24);
      const el = document.createElement('audio');
      el.preload = 'auto';
      el.src = htmlSrc;
      el.playbackRate = playbackRate;
      const volume = Math.max(0, Math.min(VOLUME_LINEAR_MAX, clip.volume ?? 1));
      el.volume = Math.min(1, volume);
      el.style.display = 'none';
      document.body.appendChild(el);
      applyAudioOutput(el);
      const wallMs = Math.max(0, (when - context.currentTime) * 1000);
      const playMs = (duration / playbackRate) * 1000;
      const startTimer = window.setTimeout(() => {
        const run = () => {
          if (cancelled || sourceGen !== gen || buffering?.buffering.current) return;
          try {
            el.currentTime = offset;
          } catch {
            /* decoder not ready */
          }
          void el.play().catch(() => {
            scheduled.delete(clip.id);
          });
        };
        if (el.readyState >= 2) run();
        else el.addEventListener('canplay', run, { once: true });
      }, wallMs);
      const stopTimer = window.setTimeout(() => {
        try {
          el.pause();
        } catch {
          /* ended */
        }
        nodesRef.current = nodesRef.current.filter((n: LiveNode) => n.kind !== 'html' || n.el !== el);
        if (gen === sourceGen && plannedKeys.get(clip.id) === key) {
          scheduled.delete(clip.id);
          firstQueued.delete(clip.id);
          heardUpTo.set(clip.id, Math.max(offset + duration, heardUpTo.get(clip.id) ?? 0));
          if (!cancelled) finished.add(clip.id);
        }
        try {
          el.remove();
        } catch {
          /* already gone */
        }
      }, wallMs + playMs);
      el.addEventListener(
        'ended',
        () => {
          window.clearTimeout(stopTimer);
          nodesRef.current = nodesRef.current.filter((n: LiveNode) => n.kind !== 'html' || n.el !== el);
          if (gen === sourceGen && plannedKeys.get(clip.id) === key) {
            scheduled.delete(clip.id);
            firstQueued.delete(clip.id);
            heardUpTo.set(clip.id, Math.max(offset + duration, heardUpTo.get(clip.id) ?? 0));
            if (!cancelled) finished.add(clip.id);
          }
          try {
            el.remove();
          } catch {
            /* already gone */
          }
        },
        { once: true },
      );
      nodesRef.current.push({ kind: 'html', id: clip.id, el, timers: [startTimer, stopTimer] });
      publishAudioDebug({
        playing: true,
        compositionTimeSec: frameRef.current / fps,
        live: nodesRef.current.length,
      });
    };

    const pump = () => {
      if (cancelled || buffering?.buffering.current || isSeekGateOpen()) return;
      // Native resume resolves before the speaker clock is ready. The player
      // holds its frame until this second promise settles; starting speech
      // earlier plays the same opening again when that frame re-anchors.
      const resuming = sharedRef.current?.getIsResumingAudioContext?.();
      if (resuming) {
        if (waitingForOutput !== resuming) {
          waitingForOutput = resuming;
          void resuming.then(() => {
            if (waitingForOutput === resuming) waitingForOutput = null;
            if (!cancelled) pump();
          });
        }
        return;
      }
      const compositionTimeSec = frameRef.current / fps;
      const currentKeys = planKeysRef.current;
      for (const [id, key] of plannedKeys) {
        if (currentKeys.get(id) === key) continue;
        for (const node of nodesRef.current.filter((node) => node.id === id)) stopNode(node, context);
        nodesRef.current = nodesRef.current.filter((node) => node.id !== id);
        plannedKeys.delete(id);
        scheduled.delete(id);
        finished.delete(id);
        firstQueued.delete(id);
        heardUpTo.delete(id);
      }
      for (const clip of clipsRef.current) {
        if (clip.kind !== 'audio' || clip.freeze) continue;
        if (!audioSrcCandidates(clip.src, originalSrcFor(clip, originalsRef.current)).length) continue;
        if ((clip.volume ?? 1) <= 0) continue;
        const startSec = clip.startFrame / fps;
        const endSec = (clip.startFrame + clip.durationFrames) / fps;
        if (endSec <= compositionTimeSec) continue;
        if (startSec > compositionTimeSec + PRELOAD_AHEAD_SEC) continue;
        void decodeClipSrc(context, clip, originalsRef.current).catch(() => undefined);
        if (startSec > compositionTimeSec + START_AHEAD_SEC) continue;
        if (finished.has(clip.id)) continue;
        if (scheduled.has(clip.id)) continue;
        const candidates = audioSrcCandidates(clip.src, originalSrcFor(clip, originalsRef.current));
        const decoded = candidates.some(src => { const hit = buffers.get(src); return hit && !(hit instanceof Promise); });
        if (startSec <= compositionTimeSec && !decoded && !candidates.every(src => failedSrcs.has(src))) {
          // Hold the transport at an undecoded take, so cold audio neither
          // skips its opening nor starts hundreds of milliseconds late.
          const hold = delayPlayback();
          decodeHolds.add(hold);
          void decodeClipSrc(context, clip, originalsRef.current).catch(() => undefined).finally(() => {
            decodeHolds.delete(hold);
            hold.unblock();
          });
          return;
        }
        scheduled.add(clip.id);
        const key = currentKeys.get(clip.id)!;
        plannedKeys.set(clip.id, key);
        const queuedAt = firstQueued.get(clip.id) ?? compositionTimeSec;
        if (!firstQueued.has(clip.id)) firstQueued.set(clip.id, queuedAt);
        const myGen = gen;
        void (async () => {
          let loaded: AudioBuffer | { htmlSrc: string };
          try {
            loaded = await decodeClipSrc(context, clip, originalsRef.current);
          } catch {
            if (myGen === gen) {
              scheduled.delete(clip.id);
              firstQueued.delete(clip.id);
            }
            return;
          }
          if (cancelled || myGen !== gen || plannedKeys.get(clip.id) !== key) return;
          if ('htmlSrc' in loaded) startHtmlClip(clip, queuedAt, loaded.htmlSrc, key);
          else startClip(clip, queuedAt, loaded, key);
        })();
      }
    };

    const offBuffer = buffering?.listenForBuffering(() => {
      // Stop this schedule while the transport holds. Rebuild only when the
      // speaker and picture clocks are both ready, not on native resume alone.
      void sharedRef.current?.suspend?.();
      resetSchedule();
      publishAudioDebug({ playing: false, compositionTimeSec: frameRef.current / fps, live: 0 });
    });
    const offResume = buffering?.listenForResume(() => {
      // Resume the shared output before scheduling from its new anchor.
      void Promise.resolve(sharedRef.current?.resume?.()).then(() => { if (!cancelled) pump(); });
    });
    // No rebuild on the player's anchor events: they fire whenever a slow
    // render lets the picture lag the speaker for a moment, and restarting
    // the take from that lagging frame repeated the words just heard.
    pump();
    const offHalt = subscribePlaybackHalt(() => {
      if (cancelled) return;
      const state = useProjectStore.getState();
      if (state.isPlaying && !state.scrubbing) {
        // Halt ducks the shared gain. These takes ignore the stop so the
        // opening is not chopped - gain still has to come back or they play silent.
        restorePlaybackGain();
        return;
      }
      resetSchedule();
    });
    const timer = window.setInterval(() => {
      pump();
      if (!buffering?.buffering.current && !isSeekGateOpen()) keepPlaybackGain();
      publishAudioDebug({
        playing: !buffering?.buffering.current,
        compositionTimeSec: frameRef.current / fps,
        live: nodesRef.current.length,
      });
    }, 80);
    return () => {
      cancelled = true;
      offBuffer?.remove();
      offResume?.remove();
      for (const hold of decodeHolds) hold.unblock();
      offHalt();
      window.clearInterval(timer);
      // Remember what was heard before the nodes go, so the next build of this
      // play continues from it instead of starting the takes over.
      for (const node of nodesRef.current) {
        const heard = heardOffset(node, context);
        if (heard !== null) heardUpTo.set(node.id, Math.max(heard, heardUpTo.get(node.id) ?? 0));
      }
      stopAll();
    };
  }, [fps, held, playing, previewMuted, seekEpoch, audioContext, gainNode, buffering, delayPlayback]);

  return null;
}
