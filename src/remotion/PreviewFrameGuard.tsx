import React, { createContext, useCallback, useContext, useLayoutEffect, useRef } from 'react';
import { AbsoluteFill, Freeze, Html5Video, useCurrentFrame, useRemotionEnvironment, useVideoConfig } from 'remotion';
import type { TimelineClip } from '../types';
import { decodedFrameMatches, heldFrameMatches } from '../media/decodedFrameTiming';
import { drawVideoCover } from '../media/coverDraw';
import { setPreviewActiveClip, setPreviewClipReady, shouldClearHoldFrame } from '../media/previewPresenting';
import { useProjectStore } from '../store/projectStore';

type PublishFrame = (video: HTMLVideoElement) => void;
const LastFrame = createContext<PublishFrame>(() => {});

function setNodeRef<T>(ref: React.ForwardedRef<T> | undefined, node: T | null) {
  if (typeof ref === 'function') ref(node);
  else if (ref) ref.current = node;
}

/** Keep the last decoded picture underneath an incoming native video tag. */
export const PreviewFrameProvider: React.FC<React.PropsWithChildren<{ clips: TimelineClip[] }>> = ({ children, clips }) => {
  const canvas = useRef<HTMLCanvasElement>(null);
  const { width, height } = useVideoConfig();
  const { isRendering } = useRemotionEnvironment();
  const frame = useCurrentFrame();
  const active = useRef<string | undefined>();
  const prevClipIds = useRef<string[]>([]);
  const clipsRef = useRef(clips);
  clipsRef.current = clips;
  const clipSig = clips.map((c) => c.id).join('|');
  const activeId = clips.filter(c => c.kind === 'video' && frame >= c.startFrame && frame < c.startFrame + c.durationFrames).at(-1)?.id;
  active.current = activeId;
  useLayoutEffect(() => {
    const nextIds = clipsRef.current.map((c) => c.id);
    const clearHold = shouldClearHoldFrame({
      prevClipIds: prevClipIds.current,
      nextClipIds: nextIds,
    });
    prevClipIds.current = nextIds;
    setPreviewActiveClip(activeId);
    if (!isRendering && clearHold) {
      const ctx = canvas.current?.getContext('2d');
      if (ctx) ctx.clearRect(0, 0, width, height);
    }
  }, [activeId, clipSig, isRendering, width, height]);
  const publish = useCallback<PublishFrame>((video) => {
    // Accept the active shot, or a last stamp from the outgoing tag when the
    // playhead already moved on - that keeps the canvas from going empty.
    const id = video.dataset.timelineClip;
    if (id && active.current && id !== active.current && video.dataset.frameAccepted !== 'true') {
      return;
    }
    const ctx = canvas.current?.getContext('2d');
    if (!ctx || !video.videoWidth || !video.videoHeight) return;
    // Do not fill black first - that is the blank flash. Cover-draw so this
    // hold frame matches Html5Video object-fit:cover (contain pillarboxes).
    drawVideoCover(ctx, video, width, height);
  }, [width, height]);
  return <LastFrame.Provider value={publish}>
    {!isRendering && (
      <AbsoluteFill style={{ pointerEvents: 'none' }}>
        <canvas ref={canvas} width={width} height={height} style={{ width: '100%', height: '100%' }} />
      </AbsoluteFill>
    )}
    {children}
  </LastFrame.Provider>;
};

type Props = React.ComponentProps<typeof Html5Video> & { sourceStart: number; sourceEnd: number };
export const GuardedPreviewVideo = React.forwardRef<HTMLVideoElement, Props>(({ sourceStart, sourceEnd, style, onVideoFrame, trimBefore, playbackRate, ...props }, ref) => {
  const publish = useContext(LastFrame);
  const { isRendering } = useRemotionEnvironment();
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const clipId = (props as { 'data-timeline-clip'?: string })['data-timeline-clip'];
  const nodeRef = useRef<HTMLVideoElement | null>(null);
  const rate = typeof playbackRate === 'number' && playbackRate > 0 ? playbackRate : 1;
  // Chromium rejects native rates outside this range. Seek through source
  // frames for those speeds, preserving the clip's actual timeline duration.
  const stepFrames = !isRendering && (rate < 0.0625 || rate > 16);
  // Media time for THIS composition frame from sourceStart (playhead), never a
  // bare in-point poster. `frame` is Sequence-local (0 at clip start).
  const expectedMediaTime = sourceStart + (frame * rate) / Math.max(1, fps);
  const expectedSlack = Math.max(0.6, (2.5 * rate) / Math.max(1, fps));
  const expectedRef = useRef(expectedMediaTime);
  expectedRef.current = expectedMediaTime;

  /**
   * Hide only until the first playhead-matched frame after mount/src change.
   * Putting opacity 1 on mount revealed the #t= in-point poster on every cut.
   *
   * After that first reveal the tag is never hidden again. Chromium keeps the
   * last painted picture on screen for the whole of a seek, so leaving it up
   * costs at worst a frame of staleness - against proxies that seek in a few
   * milliseconds, one frame. Hiding it instead was what produced the black
   * monitor: it uncovered whatever the hold-canvas happened to hold, which on
   * a cold clip is nothing at all.
   *
   * `revealDeadline` is the escape hatch. The reveal below insists the first
   * frame match the playhead; a decoder that can never land one (a clip
   * trimmed to a moment past the last decodable picture) would otherwise stay
   * hidden for good. Once the deadline passes, any in-range frame reveals it.
   */
  const revealDeadline = useRef(0);
  useLayoutEffect(() => {
    setPreviewClipReady(clipId, false);
    revealDeadline.current = performance.now() + 600;
    const video = nodeRef.current;
    if (!isRendering && video) {
      video.dataset.frameAccepted = 'false';
      video.style.opacity = '0';
      video.style.visibility = 'visible';
    }
  }, [clipId, props.src, isRendering]);

  // Start paused/scrub decoding in this commit, before the browser paints the
  // new timer. Html5Video's normal sync runs in a passive effect after paint.
  useLayoutEffect(() => {
    if (isRendering) return;
    const state = useProjectStore.getState();
    if (state.isPlaying && !state.scrubbing) return;
    const video = nodeRef.current;
    if (!video) return;
    const target = Math.max(0, Number.isFinite(video.duration)
      ? Math.min(video.duration, expectedMediaTime) : expectedMediaTime);
    if (Math.abs(video.currentTime - target) <= 0.001) return;
    try { video.currentTime = target; } catch { /* Html5Video retries after metadata. */ }
  }, [expectedMediaTime, props.src, isRendering]);

  const video = (
    <Html5Video
      {...props}
      trimBefore={trimBefore}
      playbackRate={stepFrames ? 1 : playbackRate}
      ref={(node) => {
        nodeRef.current = node;
        setNodeRef(ref, node);
      }}
      style={style}
      onSeeking={(event) => {
        if (isRendering) return;
        const video = event.currentTarget;
        // Already showing this clip: stamp the hold-canvas underneath so a cut
        // away from here has something to land on, and otherwise leave the tag
        // exactly as it is. It keeps painting its last frame while the decoder
        // moves, which is the whole reason the monitor stays live during a drag.
        if (video.dataset.frameAccepted === 'true') {
          if (video.videoWidth && video.videoHeight) publish(video);
          return;
        }
        setPreviewClipReady(video.dataset.timelineClip, false);
      }}
      onSeeked={(event) => {
        if (isRendering) return;
        const video = event.currentTarget;
        if (video.dataset.frameAccepted === 'true') return;
        // A paused tag produces no further frames, so a picture that was turned
        // away above is never offered again. If the seek has landed on the
        // playhead and the tag has data, show it: hiding it is what left the
        // monitor black until the playhead moved.
        window.setTimeout(() => {
          if (!video.isConnected || video.dataset.frameAccepted === 'true') return;
          if (video.seeking || video.readyState < 2 || !video.videoWidth || !video.videoHeight) return;
          if (Math.abs(video.currentTime - expectedRef.current) > 0.05) return;
          publish(video);
          video.style.opacity = '1';
          video.style.visibility = 'visible';
          video.dataset.frameAccepted = 'true';
          setPreviewClipReady(video.dataset.timelineClip, true);
        }, 120);
      }}
      onVideoFrame={(video, now, metadata) => {
        onVideoFrame?.(video, now, metadata);
        if (isRendering || !metadata || !(video instanceof HTMLVideoElement)) return;
        const time = metadata.mediaTime;
        video.dataset.decodedTime = String(time);
        const strict = decodedFrameMatches(time, video.currentTime, sourceStart, sourceEnd, video.seeking, 0.75);
        // A variable-frame-rate capture holds its last frame across a gap, so the
        // right picture can be older than the in-point or far behind the clock.
        // Once the seek has settled on the playhead that held frame is correct.
        const held = !strict
          && heldFrameMatches(time, video.currentTime, expectedRef.current, sourceEnd, video.seeking, video.readyState);
        if (!strict && !held) return;
        const already = video.dataset.frameAccepted === 'true';
        // First reveal: must match playhead so we never flash the #t= poster.
        // After that: any in-range frame is fine (continuous playback).
        if (!already && !held && performance.now() < revealDeadline.current) {
          // Reject the #t= in-point / file-start poster when the playhead is elsewhere.
          if (Math.abs(time - expectedMediaTime) > expectedSlack) return;
          if (time < sourceStart - expectedSlack) return;
        }
        // Restamp the hold-canvas often enough that a cut lands on a recent
        // frame of the outgoing shot rather than a quarter-second old one.
        // A drawImage of one decoded frame is a GPU blit; ten a second is free.
        const lastPub = Number(video.dataset.lastPub || 0);
        if (!already || (typeof now === 'number' && now - lastPub > 100)) {
          publish(video);
          if (typeof now === 'number') video.dataset.lastPub = String(now);
        }
        video.style.opacity = '1';
        video.style.visibility = 'visible';
        video.dataset.frameAccepted = 'true';
        setPreviewClipReady(video.dataset.timelineClip, true);
      }}
    />
  );
  return stepFrames ? <Freeze frame={Math.round(frame * rate)}>{video}</Freeze> : video;
});
GuardedPreviewVideo.displayName = 'GuardedPreviewVideo';
