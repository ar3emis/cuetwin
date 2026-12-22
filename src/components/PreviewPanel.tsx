import { framingCss } from '../edit/framingCss';
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Player, PlayerRef } from '@remotion/player';
import { MainComposition } from '../remotion/Composition';
import { applyTrackFlags, flattenCompounds, useProjectStore, sortClipsForPaint } from '../store/projectStore';
import { clipLocalFrame, sampleTransformAt } from '../edit/transformKeyframes';
import { previewTransitionsForRender } from '../edit/exportTransitions';
import { useScrubStill, useScrubWarmer, warmAround, stillFor, useSectionGpuCacheProgress, useSectionSegments, isGpuCacheEnabled, setGpuCacheEnabled, holdScrubWarming, releaseScrubWarming, sourceMomentAt } from '../media/scrubCache';
import { fileUrlFromPath } from '../media/timelineAudioClock';
import { PreviewOverlay } from './PreviewOverlay';
import { MaskOverlay } from './MaskOverlay';
import { LookLayer } from '../effects/LookLayer';
import { draggedEffect, draggedTextLook, endLookDrag } from '../effects/effectDrag';
import { effectSpec, takesEffects } from '../effects/catalog';
import { toast } from '../ui/toast';
import { usePreviewCacheJob, requestPreviewCache, cancelPreviewCache } from '../media/previewCacheControl';
import {subscribeRecorder,type RecorderState} from '../media/recorderController';
import { formatElapsed } from '../media/screenCapture';
import { silenceContextMedia, haltPlaybackAudio, restorePlaybackGain, setSeekGateOpen, isSeekGateOpen, isPreviewAudioMuted, subscribePreviewAudioMute } from '../media/playbackHold';
import { isMediaHeld, subscribeMediaHold } from '../media/releaseProjectMedia';
import { resetPreviewPictureReady, usePreviewPictureReady, usePreviewHasPainted } from '../media/previewPresenting';
import { stopAllAuditionExcept } from '../media/previewAudio';
import { fitPreviewFrame } from '../media/fitPreviewFrame';
import {
  PREVIEW_RESOLUTION_MODES,
  getPreviewResolutionMode,
  previewResolutionLabel,
  previewResolutionSize,
  setPreviewResolutionMode,
  subscribePreviewResolution,
  type PreviewResolutionMode,
} from '../media/previewResolution';
import { TimelineFpsHint } from './TimelineFpsControls';
import { lastContentFrame, playheadPaintFrame } from '../media/clipFrameRange';
import { isStallMuted, usePlaybackStallRescue } from '../media/playbackStallRescue';
import type { MediaAsset, TimelineClip } from '../types';

const PreviewPlayer = React.memo(Player) as typeof Player;

/** Hours:minutes:seconds:frames - minutes used to run on past 59 ("193:03:24"). */
function formatTimecode(frame: number, fps: number) {
  const totalSec = Math.floor(Math.max(0, frame) / fps);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  const two = (n: number) => String(n).padStart(2, '0');
  return `${two(h)}:${two(m)}:${two(s)}`;
}

function silencePlayerIfMuted(player: PlayerRef) {
  if (!isPreviewAudioMuted()) return;
  player.mute();
  player.setVolume(0);
}

/**
 * Match Composition `framingStyle` exactly.
 *
 * Transform must sit on a WRAPPER around the still (not the <img>), the same
 * way Composition puts it on an AbsoluteFill around Html5Video. Applying
 * scale/translate on the replaced <img> itself was unreliable during scrub:
 * the still flashed at source fill (original size) until Remotion took over
 * on pointer-up. Marker: __scrub_framing_wrapper__.
 */
const SCRUB_FRAMING_MARK = '__scrub_framing_wrapper__';

function scrubFramingStyle(
  clip: (TimelineClip & { scale?: number; posX?: number; posY?: number }) | null,
  playhead: number,
): React.CSSProperties | undefined {
  if (!clip) return undefined;
  return framingCss(sampleTransformAt(clip, clipLocalFrame(clip, playhead)));
}

function GpuCacheBar({
  clips,
  assets,
  fps,
}: {
  clips: TimelineClip[];
  assets: MediaAsset[];
  fps: number;
}) {
  const [gpuEnabled, setGpuEnabled] = useState(() => isGpuCacheEnabled());
  const gpuCacheProgress = useSectionGpuCacheProgress(clips, assets, fps);
  const cacheJob = usePreviewCacheJob();
  const segments = useSectionSegments(clips, assets, fps);
  const notReady = segments.filter((s) => !s.ready).length;
  // While a build runs the bar reports THAT, because it is the thing the user
  // just asked for and is waiting on; the readiness ratio only catches up as
  // each proxy lands.
  const ratio = cacheJob.running && cacheJob.total
    ? cacheJob.done / cacheJob.total
    : gpuCacheProgress.ratio;
  // Ready means every span is ready, not an average: one red stretch is still
  // a stretch that will stutter.
  const ready = notReady === 0;
  return (
    <div
      className="gpu-cache-bar"
      data-state={cacheJob.running ? 'working' : gpuEnabled ? gpuCacheProgress.state : 'off'}
      title={
        gpuEnabled
          ? (notReady
              ? `${notReady} of ${segments.length} stretches are not cached (red). Editing one turns that stretch red again - only it is rebuilt, not the whole section. `
              : 'Every stretch of this section is cached. ')
            + `Playback proxies ${gpuCacheProgress.proxyDone}/${gpuCacheProgress.proxyTotal} sources`
            + `${gpuCacheProgress.limiting === 'proxy' ? ' (a source without one decodes the original and stutters at every cut)' : ''}. `
            + `Scrub stills ${gpuCacheProgress.done}/${gpuCacheProgress.total} windows. `
            + 'Press Cache to build them now, or leave it and they fill while the timeline is idle. Right-click to toggle.'
          : 'Preview cache off - right-click to enable'
      }
      onContextMenu={(e) => {
        e.preventDefault();
        const next = !gpuEnabled;
        setGpuCacheEnabled(next);
        setGpuEnabled(next);
      }}
    >
      {/* One slice per span of timeline rather than a single left-to-right
          fill, so an edit can turn its own stretch red and leave the rest
          green - which is the only way the bar can answer "is the bit I just
          changed ready?". Falls back to the plain fill before the section has
          been measured. */}
      {gpuEnabled && segments.length ? (
        <div className="gpu-cache-bar-segments">
          {segments.map((seg) => (
            <div
              key={seg.startFrame}
              className="gpu-cache-bar-seg"
              data-ready={seg.empty ? 'empty' : seg.ready ? 'yes' : 'no'}
              style={{ flexGrow: Math.max(1, seg.endFrame - seg.startFrame) }}
            />
          ))}
        </div>
      ) : (
        <div
          className="gpu-cache-bar-fill"
          style={{ width: `${Math.round((gpuEnabled ? ratio : 0) * 100)}%` }}
        />
      )}
      <span className="gpu-cache-bar-label">
        {/* Name the limiting half. A bar that just said "Cache 100%" while
            playback still decoded 4K originals is what made a green bar and a
            stuttering preview look like a contradiction. */}
        {!gpuEnabled
          ? 'Cache off'
          : cacheJob.running
            ? `Caching ${cacheJob.done}/${cacheJob.total}${cacheJob.current ? ` - ${cacheJob.current}` : ''}`
            : notReady
              ? `${notReady} to cache`
              : 'Cached'}
      </span>
      {gpuEnabled && (
        <button
          type="button"
          className="gpu-cache-bar-action"
          // Stop the click reaching the bar's own handlers.
          onClick={(e) => {
            e.stopPropagation();
            if (cacheJob.running) cancelPreviewCache();
            else void requestPreviewCache();
          }}
          disabled={!cacheJob.running && ready}
          title={
            cacheJob.running
              ? 'Stop caching. Proxies already built are kept.'
              : ready
                ? 'This section is cached - playback reads the small proxies, not the originals.'
                : 'Build the playback proxies for this section now instead of waiting for idle. Playback is only smooth once this is done.'
          }
        >
          {cacheJob.running ? 'Stop' : ready ? 'Cached' : 'Cache'}
        </button>
      )}
    </div>
  );
}

function PreviewErrorFallback({
  error,
  onError,
}: {
  error: Error;
  onError: (message: string) => void;
}) {
  useEffect(() => {
    const msg = error?.message || String(error);
    const w = window as Window & { __cuetwinPlayerError?: string; __cuetwinPlayerErrorStack?: string };
    w.__cuetwinPlayerError = msg;
    w.__cuetwinPlayerErrorStack = error?.stack;
    onError(msg);
  }, [error, onError]);
  return null;
}

const MemoizedGpuCacheBar = React.memo(GpuCacheBar);

export const PreviewPanel: React.FC = React.memo(() => {
  const [player, setPlayer] = useState<PlayerRef | null>(null);
  const [audioRecoveryKey, setAudioRecoveryKey] = useState(0);
  const recreateAudioPlayer = useCallback(() => {
    haltPlaybackAudio();
    setAudioRecoveryKey((key) => key + 1);
  }, []);
  const [playerError, setPlayerError] = useState<string | null>(null);
  const assetVideoRef = useRef<HTMLVideoElement>(null);
  const assetAudioRef = useRef<HTMLAudioElement>(null);
  /** Local scrub position while previewing a media-bin asset (frames). */
  const [assetPreviewFrame, setAssetPreviewFrame] = useState(0);
  const settings = useProjectStore((s) => s.settings);
  const clips = useProjectStore((s) => s.clips);
  const tracks = useProjectStore((s) => s.tracks);
  const assets = useProjectStore((s) => s.assets);
  const selectedAssetId = useProjectStore((s) => s.selectedAssetId);
  const selectedAsset = selectedAssetId
    ? assets.find((a) => a.id === selectedAssetId) || null
    : null;
  const playhead = useProjectStore((s) => s.playhead);
  const isPlaying = useProjectStore((s) => s.isPlaying);
  const maskEditing = useProjectStore((s) => s.maskEditing);
  // A text style, filter or effect is being dragged over the picture.
  const [lookDropOver, setLookDropOver] = useState(false);
  const scrubbing = useProjectStore((s) => s.scrubbing);
  const movingClip = useProjectStore((s) => s.clipMovePreview !== null);
  const setPlaying = useProjectStore((s) => s.setPlaying);
  const setPlayhead = useProjectStore((s) => s.setPlayhead);
  const setScrubbing = useProjectStore((s) => s.setScrubbing);
  const transitions = useProjectStore((s) => s.transitions);
  const sequences = useProjectStore((s) => s.sequences);
  const activeSequenceId = useProjectStore((s) => s.activeSequenceId);
  const previewMuted = useSyncExternalStore(subscribePreviewAudioMute, isPreviewAudioMuted, () => false);

  const durationInFrames = useMemo(
    () => clips.reduce((end, clip) => Math.max(end, clip.startFrame + clip.durationFrames), settings.fps * 5),
    [clips, settings.fps],
  );
  const durationRef = useRef(durationInFrames);
  durationRef.current = durationInFrames;

  useEffect(() => {
    setAssetPreviewFrame(0);
    const v = assetVideoRef.current;
    const a = assetAudioRef.current;
    if (v) {
      try { v.currentTime = 0; } catch { /* ignore */ }
    }
    if (a) {
      try { a.currentTime = 0; } catch { /* ignore */ }
    }
  }, [selectedAssetId]);

  // When previewing a bin asset, play/pause drives that element instead of
  // (only) the Remotion composition underneath.
  useEffect(() => {
    if (!selectedAsset) return;
    const el =
      selectedAsset.kind === 'video'
        ? assetVideoRef.current
        : selectedAsset.kind === 'audio'
          ? assetAudioRef.current
          : null;
    if (!el) return;
    el.muted = previewMuted;
    if (isPlaying && !scrubbing) {
      stopAllAuditionExcept('media');
      if (el.ended || (el.duration && el.currentTime >= el.duration - 0.05)) {
        try { el.currentTime = 0; } catch { /* ignore */ }
      }
      void el.play().catch(() => setPlaying(false));
    } else el.pause();
  }, [isPlaying, selectedAsset, scrubbing, setPlaying, previewMuted]);

  useEffect(() => {
    if (!player) return;
    if (previewMuted) {
      player.mute();
      player.setVolume(0);
      return;
    }
    player.setVolume(1);
    // The stall rescue muted a player whose speaker clock is dead. Unmuting it
    // here on every Play put Remotion back to waiting on that clock, and the
    // playhead froze for good. The rescue unmutes once the device is alive.
    if (isStallMuted()) return;
    player.unmute();
  }, [player, previewMuted, isPlaying]);

  /**
   * The live capture, shown on this canvas while a recording runs.
   *
   * It goes here rather than in the recording settings because this is the
   * screen you are already looking at: a preview you can only see by keeping a
   * dialog open is a preview you cannot use while you work.
   */
  const [rec, setRec] = useState<RecorderState>({
    phase: 'idle', elapsed: 0, bytes: 0, sourceName: '', error: null, notice: null, level: 0, previewStill: null,
  });
  useEffect(() => subscribeRecorder(setRec), []);
  const recording = rec.phase === 'recording' || rec.phase === 'paused';
  useEffect(() => {
    if (!recording) return;
    // Timeline playback under a take wastes decode budget the encoder needs.
    useProjectStore.getState().setPlaying(false);
  }, [recording]);
  const stageRef = useRef<HTMLDivElement>(null);
  // React attaches onWheel as a passive listener, so preventDefault there only
  // logs "Unable to preventDefault inside passive event listener" on every notch.
  // The picture and the time slider must not scroll or step on wheel, so do it natively.
  const wheelGuardRef = useRef<HTMLElement>(null);
  useEffect(() => {
    const root = wheelGuardRef.current;
    if (!root) return;
    const onWheel = (e: WheelEvent) => {
      const target = e.target as Element | null;
      if (target?.closest?.('.player-frame, .preview-scrubber-range')) e.preventDefault();
    };
    root.addEventListener('wheel', onWheel, { passive: false });
    return () => root.removeEventListener('wheel', onWheel);
  }, []);
  const [frameBox, setFrameBox] = useState({ width: 640, height: 360 });

  // The live player only vouches for a frame once its own decoder has painted
  // the current shot; until then the cached still covers it.
  const pictureReady = usePreviewPictureReady();
  /**
   * Has the player painted anything at all on this sequence yet?
   *
   * Only the cold open needs a cover. Once the player owns the picture it keeps
   * it: swapping back to a 0.25s-grid JPEG whenever an incoming clip was a
   * frame late is what made the monitor look like it was showing a different
   * moment than the timeline said.
   */
  const hasPainted = usePreviewHasPainted();


  // Scrub stills. `visibleClips` is what the composition actually paints, so
  // the still and the player agree about which clip is on top. Compounds are
  // expanded here too - a still landing mid-compound needs its child clip's
  // own asset, not the compound's (nonexistent) one.
  // Flags after flatten so section children keep their own track mute/hide
  // (compounds rewrite trackId onto the holder otherwise).
  const visibleClips = useMemo(
    () => sortClipsForPaint(applyTrackFlags(flattenCompounds(clips, sequences, 0, tracks), tracks), tracks),
    [clips, tracks, sequences],
  );
  const visibleTransitions = useMemo(
    () => previewTransitionsForRender(clips, transitions, sequences, visibleClips),
    [clips, transitions, sequences, visibleClips],
  );
  const still = useScrubStill(playhead, visibleClips, assets, settings.fps);
  const moment = useMemo(
    () => sourceMomentAt(playhead, visibleClips, assets, settings.fps),
    [playhead, visibleClips, assets, settings.fps],
  );
  useLayoutEffect(() => {
    resetPreviewPictureReady();
  }, [activeSequenceId]);
  /**
   * Cached JPEG for the moment under the playhead, used only to cover a cold
   * open (see `showCover`).
   *
   * This used to carry a sticky-by-path cache and a last-cover-at-all fallback,
   * because a drag ran with the player hidden and the JPEG was the only picture
   * there was. The player is no longer hidden, so a stale JPEG has nothing left
   * to rescue and every reason to go: those two fallbacks are precisely how a
   * frame from up to half a second away ended up on the monitor.
   */
  const coverStill = still || stillFor(moment);
  // Topmost picture at the playhead - same pick as scrubCache.sourceMomentAt /
  // Composition paint order - so the still applies that clip's framing.
  const scrubClip = useMemo(() => {
    const paint = playheadPaintFrame(playhead, visibleClips);
    let found: (typeof visibleClips)[number] | null = null;
    for (const clip of visibleClips) {
      if (clip.kind !== 'video' && clip.kind !== 'image') continue;
      if (paint < clip.startFrame) continue;
      if (paint >= clip.startFrame + clip.durationFrames) continue;
      found = clip;
    }
    return found;
  }, [visibleClips, playhead]);
  const scrubFrameStyle = scrubFramingStyle(scrubClip, playhead);
  /*
   * There used to be a second <video> here that seek-chased the playhead on its
   * own while the Player sat hidden underneath, because the Player could not
   * keep up: against a 2-second-GOP proxy a seek costs ~60-77ms, so the chase
   * ran on a 90ms throttle with a 700ms escape hatch for a seek still in
   * flight. Two decoders on the same file, each with its own idea of which
   * frame was current, is where the stale and duplicated frames came from.
   *
   * Preview proxies are now written with an 8-frame GOP, which puts a seek at
   * 3-5ms - fast enough that the Player's own decoder can follow the pointer.
   * So there is one decoder again, and the drag simply seeks it (see the
   * scrub branch of `flushSeek`).
   */

  // Background JPEG extraction shares the CPU with the live decoder. Fill
  // the cache while idle, then leave playback and pointer gestures the CPU.
  const mediaHeld = useSyncExternalStore(subscribeMediaHold, isMediaHeld, () => false);
  const warmingBusy = mediaHeld || isPlaying || scrubbing || movingClip;
  useScrubWarmer(visibleClips, assets, settings.fps, playhead, !warmingBusy, isPlaying);
  useEffect(() => {
    if (warmingBusy) holdScrubWarming('editor-interaction');
    else releaseScrubWarming('editor-interaction');
    return () => releaseScrubWarming('editor-interaction');
  }, [warmingBusy]);
  useEffect(() => {
    if (warmingBusy) return;
    warmAround(sourceMomentAt(playhead, visibleClips, assets, settings.fps), 2);
  }, [warmingBusy, scrubClip?.id, playhead, visibleClips, assets, settings.fps]);

  /**
   * When a cached JPEG covers the monitor.
   *
   * Only two cases are left, and neither of them is a drag:
   *  - the cold open, before the player has painted anything on this sequence
   *    and the hold-canvas underneath is still empty;
   *  - a player that has thrown, where there is no live picture at all.
   *
   * Everything else belongs to the player. Covering it during a drag - which is
   * what this used to do - meant the monitor showed a JPEG off a 0.25s grid
   * while the timeline said otherwise, and then popped when the cover lifted.
   * Cuts do not need a cover either: the in-composition hold-canvas keeps the
   * outgoing frame up until the incoming clip decodes.
   */
  const showCover =
    Boolean(playerError) || (!hasPainted && !pictureReady && Boolean(coverStill));
  const showScrubHost = showCover && Boolean(coverStill);
  // Track headers have to be resolved onto the clips here. Feeding the player the
  // raw clip list ignored every hide/mute toggle, so the buttons moved state that
  // nothing ever read. `tracks` must stay in the dependency list - without it the
  // memo never recomputes and toggling mute changes nothing on screen.
  const inputProps = useMemo(
    () => ({
      clips: visibleClips,
      assets,
      background: settings.background,
      transitions: visibleTransitions,
      tracks,
      canvasWidth: settings.width,
    }),
    [visibleClips, assets, settings.background, visibleTransitions, tracks, settings.width],
  );
  // Preview-only render size (Auto ~720p by default). The export keeps
  // settings.width/height; titles and effects scale by width/canvasWidth, so
  // they look the same at any composition size.
  const previewResMode = useSyncExternalStore(
    subscribePreviewResolution,
    getPreviewResolutionMode,
    () => 'auto' as PreviewResolutionMode,
  );
  const previewSize = useMemo(
    () => previewResolutionSize(settings.width, settings.height, previewResMode),
    [settings.width, settings.height, previewResMode],
  );
  const previewResLabel = previewResolutionLabel(previewSize, settings, previewResMode);

  const previewRef = useRef({ clips: visibleClips, assets, fps: settings.fps });
  previewRef.current = { clips: visibleClips, assets, fps: settings.fps };

  // Subscribe only after the Player ref is ready. Player reports are published
  // synchronously, so a delayed React render cannot turn an echo into a seek.
  useEffect(() => {
    if (!player) return;
    let publishing = false;
    let pending: number | null = null;
    let resumeTimer: number | null = null;
    let lastSeekAt = 0;
    let raf = 0;
    let ignoreSeekPause = false;
    /** Playhead when the current scrub/hold began; skip seekTo if it never moved. */
    let scrubFromFrame: number | null = null;
    /**
     * User-requested frame the Remotion clock must adopt before publishFrame may
     * drive the store again. Without this, frameupdate/poll can republish the
     * pre-seek frame after scrub-while-playing and snap the playhead back.
     */
    let userSeekTarget: number | null = null;
    let userSeekDeadline = 0;
    let adoptRaf = 0;

    const cancelAdoptWait = () => {
      if (adoptRaf) {
        cancelAnimationFrame(adoptRaf);
        adoptRaf = 0;
      }
    };

    const markUserSeek = (frame: number) => {
      userSeekTarget = frame;
      userSeekDeadline = performance.now() + 600;
      setSeekGateOpen(true);
    };

    const releaseSeekGate = () => {
      cancelAdoptWait();
      userSeekTarget = null;
      setSeekGateOpen(false);
    };

    /** Keep the gate up until getCurrentFrame matches the user seek (or timeout). */
    const waitUntilSeekAdopted = (target: number) => {
      cancelAdoptWait();
      markUserSeek(target);
      const tick = () => {
        adoptRaf = 0;
        let landed = target;
        try {
          landed = player.getCurrentFrame();
        } catch {
          releaseSeekGate();
          return;
        }
        if (Math.abs(landed - target) <= 1 || performance.now() >= userSeekDeadline) {
          userSeekTarget = null;
          setSeekGateOpen(false);
          return;
        }
        adoptRaf = requestAnimationFrame(tick);
      };
      adoptRaf = requestAnimationFrame(tick);
    };

    const cancelSeek = () => {
      pending = null;
    };
    const flushSeek = () => {
      const target = pending;
      if (target === null) return;
      const current = player.getCurrentFrame();
      if (current === target) {
        pending = null;
        const st = useProjectStore.getState();
        // Scrub-while-playing usually lands here: the drag already seekTo'd, so
        // current === target. A bare play() from the transport subscriber then
        // resumes Remotion from the pre-scrub clock and frameupdate snaps the
        // playhead back. Re-assert the seek and defer play through the gate.
        if (st.isPlaying && !st.scrubbing && !st.selectedAssetId && !recording) {
          markUserSeek(target);
          ignoreSeekPause = true;
          if (resumeTimer !== null) {
            window.clearTimeout(resumeTimer);
            resumeTimer = null;
          }
          try {
            try {
              player.pause();
            } catch {
              /* ignore */
            }
            player.seekTo(target);
          } finally {
            ignoreSeekPause = false;
          }
          resumeTimer = window.setTimeout(() => {
            resumeTimer = null;
            try {
              const landed = player.getCurrentFrame();
              if (Math.abs(landed - target) > 1) player.seekTo(target);
            } catch {
              /* ignore */
            }
            const next = useProjectStore.getState();
            if (
              next.isPlaying &&
              !next.scrubbing &&
              !next.selectedAssetId && !recording
            ) {
              try {
                restorePlaybackGain();
                player.play();
                silencePlayerIfMuted(player);
              } catch {
                /* ignore */
              }
            }
            waitUntilSeekAdopted(target);
          }, 40);
        } else {
          // Scrub-end always pins the gate (markUserSeek) before flushSeek. When
          // we are already on target and not resuming play, nothing else would
          // clear it - publishFrame bails while the gate is open - so Pause then
          // Play stayed frozen until the next scrub. Drop the latch now.
          releaseSeekGate();
        }
        return;
      }

      // Dragging: move the picture and nothing else. The audio was silenced
      // once when the gesture started and is restored once when it ends, so
      // running the pause / silence / 40ms-resume dance sixty times a second
      // here would only churn the audio graph - and it is that churn, not the
      // seek, that used to make a drag stutter.
      if (useProjectStore.getState().scrubbing) {
        lastSeekAt = performance.now();
        // Keep pending set until seekTo returns so a sync frameupdate cannot
        // publish the old clock over the handle position.
        try {
          player.seekTo(target);
        } catch {
          /* ignore */
        }
        pending = null;
        return;
      }

      lastSeekAt = performance.now();
      // Open the gate before clearing pending - otherwise publishFrame has a
      // hole where the pre-seek frame snaps the store playhead back.
      markUserSeek(target);
      // Remotion pauses synchronously during seekTo; ignore that for store.isPlaying.
      ignoreSeekPause = true;
      if (resumeTimer !== null) {
        window.clearTimeout(resumeTimer);
        resumeTimer = null;
      }
      try {
        const jumped = Math.abs(current - target) > Math.max(2, settings.fps / 4);
        silenceContextMedia({ stopBuffers: jumped });
        try {
          player.pause();
        } catch {
          /* ignore */
        }
        // Large jumps leave the previous MediaAudio buffers playing at the old
        // time (echo). A 1-frame nudge is still inside that buffer - stopping
        // those nodes would drop the take until the iterator notices.
        player.seekTo(target);
      } finally {
        ignoreSeekPause = false;
        pending = null;
      }
      // Defer play so Remotion can tear down the old buffer first - seeking
      // while the previous Html5Audio source is live is what causes the echo.
      resumeTimer = window.setTimeout(() => {
        resumeTimer = null;
        try {
          const landed = player.getCurrentFrame();
          if (Math.abs(landed - target) > 1) player.seekTo(target);
        } catch {
          /* ignore */
        }
        const next = useProjectStore.getState();
        if (
          next.isPlaying &&
          !next.scrubbing &&
          !next.selectedAssetId && !recording
        ) {
          try {
            restorePlaybackGain();
            player.play();
            silencePlayerIfMuted(player);
          } catch {
            /* ignore */
          }
        }
        // Playback clock must adopt the user seek before frameupdate may write
        // the store again - closing the gate on a fixed 40ms was the snap-back.
        waitUntilSeekAdopted(target);
      }, 40);
    };
    const seek = (frame: number) => {
      const state = useProjectStore.getState();
      if (state.selectedAssetId) {
        cancelSeek();
        return;
      }
      // Timeline pointer moves are already coalesced per paint. Forward that
      // frame now; a second rAF makes the video trail the visible timer.
      // Remotion batches repeated seekTo state updates before decoding.
      pending = Math.min(durationRef.current - 1, Math.max(0, frame));
      flushSeek();
    };
    const publishFrame = () => {
      const state = useProjectStore.getState();
      if (state.scrubbing || state.selectedAssetId || pending !== null || isSeekGateOpen()) return;
      const frame = player.getCurrentFrame();
      if (!Number.isFinite(frame)) return;
      // Outstanding user seek: never publish an older Remotion frame over it.
      if (userSeekTarget !== null) {
        if (Math.abs(frame - userSeekTarget) <= 1) {
          userSeekTarget = null;
        } else if (performance.now() < userSeekDeadline) {
          return;
        } else {
          userSeekTarget = null;
        }
      }
      // Stop on the last real picture. The next Play restarts the section.
      const lastPainted = lastContentFrame(state.clips);
      if (state.isPlaying && state.clips.length && frame >= lastPainted) {
        publishing = true;
        try {
          if (state.playhead !== lastPainted) setPlayhead(lastPainted);
          state.setPlaying(false);
        } finally {
          publishing = false;
        }
        return;
      }
      publishing = true;
      try {
        if (state.playhead !== frame) setPlayhead(frame);
      } finally {
        publishing = false;
      }
    };
    const onPlay = () => {
      stopAllAuditionExcept('timeline');
      if (isSeekGateOpen()) return;
      const state = useProjectStore.getState();
      if (!state.selectedAssetId && !state.scrubbing) state.setPlaying(true);
    };
    const onPause = () => {
      if (ignoreSeekPause || isSeekGateOpen()) return;
      // Remotion may emit pause while a media tag buffers; that is not a user stop.
      try {
        const _ib = (player as { isBuffering?: () => boolean }).isBuffering;
        if (_ib && _ib()) return;
      } catch {
        /* older player builds */
      }
      const state = useProjectStore.getState();
      if (!state.selectedAssetId && !state.scrubbing) state.setPlaying(false);
    };
    const unsubscribe = useProjectStore.subscribe((state, previous) => {
      if (publishing) return;
      if (state.selectedAssetId !== previous.selectedAssetId) {
        cancelSeek();
        if (!state.selectedAssetId) seek(state.playhead);
      } else if (!previous.scrubbing && state.scrubbing) {
        scrubFromFrame = previous.playhead;
        try {
          player.pause();
        } catch {
          /* ignore */
        }
        silenceContextMedia({ stopBuffers: false });
      } else if (previous.scrubbing && !state.scrubbing) {
        const from = scrubFromFrame;
        scrubFromFrame = null;
        // Pin the release frame before flushSeek so a sync frameupdate cannot
        // republish the pre-scrub clock while we re-assert seek + deferred play.
        markUserSeek(state.playhead);
        // Settle on the frame the handle was released on, and restore the audio
        // path the scrub branch of flushSeek deliberately left alone.
        seek(state.playhead);
        void from;
      } else if (state.playhead !== previous.playhead) {
        seek(state.playhead);
      }
      // Transport input must reach the player in the same event, before a
      // large timeline render. The resume timer applies the latest intent.
      if (state.isPlaying !== previous.isPlaying || state.scrubbing !== previous.scrubbing || state.selectedAssetId !== previous.selectedAssetId) {
        const next = useProjectStore.getState();
        const playing = next.isPlaying && !next.scrubbing && !next.selectedAssetId && !recording;
        if (!playing) {
          player.pause();
          haltPlaybackAudio();
        } else {
          // A seek gate left open with no in-flight resume/adopt (e.g. scrub
          // while paused) must not block Pause→Play forever.
          if (
            isSeekGateOpen() &&
            resumeTimer === null &&
            adoptRaf === 0 &&
            pending === null
          ) {
            releaseSeekGate();
          }
          if (!isSeekGateOpen() && !player.isPlaying()) {
            stopAllAuditionExcept('timeline');
            haltPlaybackAudio();
            restorePlaybackGain();
            player.play();
            silencePlayerIfMuted(player);
          }
        }
      }
    });
    const poll = () => {
      const state = useProjectStore.getState();
      if (state.isPlaying && !state.scrubbing && !isSeekGateOpen()) {
        if (state.selectedAssetId) {
          const media = assetVideoRef.current || assetAudioRef.current;
          if (media) setAssetPreviewFrame(Math.round(media.currentTime * settings.fps));
        } else publishFrame();
      }
      raf = requestAnimationFrame(poll);
    };
    const onEnded = () => {
      const state = useProjectStore.getState();
      if (state.selectedAssetId || state.scrubbing) return;
      const last = lastContentFrame(state.clips);
      if (state.playhead !== last) setPlayhead(last);
      state.setPlaying(false);
    };
    player.addEventListener('frameupdate', publishFrame);
    player.addEventListener('play', onPlay);
    player.addEventListener('pause', onPause);
    player.addEventListener('ended', onEnded);
    seek(useProjectStore.getState().playhead);
    raf = requestAnimationFrame(poll);
    return () => {
      unsubscribe();
      player.removeEventListener('frameupdate', publishFrame);
      player.removeEventListener('play', onPlay);
      player.removeEventListener('pause', onPause);
      player.removeEventListener('ended', onEnded);
      cancelAnimationFrame(raf);
      cancelSeek();
      if (resumeTimer !== null) window.clearTimeout(resumeTimer);
      releaseSeekGate();
    };
  }, [player, settings.fps, setPlayhead, recording]);

  // A stalled audio device must never freeze the playhead - see the hook.
  usePlaybackStallRescue(player, () => {
    const s = useProjectStore.getState();
    return s.isPlaying && !s.scrubbing && !s.selectedAssetId && !recording && !isSeekGateOpen();
  }, recreateAudioPlayer);

  useEffect(() => {
    if (!player) return;
    // Never race a seek: play() while the previous buffer is still live echoes.
    if (isSeekGateOpen()) return;
    if (isPlaying && !selectedAssetId && !scrubbing && !recording) {
      setPlayerError(null);
      try {
        if (typeof player.isPlaying === 'function' && player.isPlaying()) return;
      } catch {
        /* ignore */
      }
      stopAllAuditionExcept('timeline');
      haltPlaybackAudio();
      restorePlaybackGain();
      player.play();
      silencePlayerIfMuted(player);
    } else {
      player.pause();
      haltPlaybackAudio();
    }
  }, [player, isPlaying, selectedAssetId, scrubbing, recording]);

  const aspect = settings.width / settings.height;
  useLayoutEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const fit = (availW: number, availH: number) => {
      if (availW < 8 || availH < 8) return;
      // Composition width/height stay fixed. Growing this CSS box only scales
      // the already-mounted player, so playback can keep the full pane.
      const next = fitPreviewFrame(availW, availH, aspect);
      setFrameBox((prev) => {
        if (Math.abs(prev.width - next.width) < 3 && Math.abs(prev.height - next.height) < 3) {
          return prev;
        }
        return next;
      });
    };
    const measure = () => {
      const ro = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      const padX = (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0);
      const padY = (parseFloat(style.paddingTop) || 0) + (parseFloat(style.paddingBottom) || 0);
      fit(ro.width - padX, ro.height - padY);
    };
    measure();
    const observer = new ResizeObserver((entries) => {
      const box = entries[0]?.contentRect;
      if (box) fit(box.width, box.height);
      else measure();
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [aspect, isPlaying]);

  const reportPlayerError = useCallback((message: string) => {
    setPlayerError((prev) => (prev === message ? prev : message));
  }, []);
  const playerErrorFallback = useCallback(
    ({ error }: { error: Error }) => <PreviewErrorFallback error={error} onError={reportPlayerError} />,
    [reportPlayerError],
  );
  const playerFillStyle = useMemo(() => ({ width: '100%', height: '100%' }), []);
  const playerFrameStyle = useMemo(
    () => ({ width: frameBox.width, height: frameBox.height }),
    [frameBox.width, frameBox.height],
  );

  const assetDurationFrames = selectedAsset
    ? Math.max(1, selectedAsset.durationFrames || settings.fps * 5)
    : durationInFrames;
  const scrubMax = selectedAsset
    ? Math.max(0, assetDurationFrames - 1)
    : lastContentFrame(visibleClips);
  const scrubValue = selectedAsset ? Math.min(assetPreviewFrame, scrubMax) : Math.min(playhead, scrubMax);

  const seekPreview = (frame: number) => {
    const clamped = Math.max(0, Math.min(scrubMax, Math.round(frame)));
    if (selectedAsset) {
      setAssetPreviewFrame(clamped);
      const t = clamped / settings.fps;
      const v = assetVideoRef.current;
      const a = assetAudioRef.current;
      if (v) {
        try { v.currentTime = t; } catch { /* ignore */ }
      }
      if (a) {
        try { a.currentTime = t; } catch { /* ignore */ }
      }
    } else {
      setPlayhead(clamped);
    }
  };

  return (
    <section className="preview-wrap" ref={wheelGuardRef} style={{ ['--preview-aspect' as string]: String(aspect) }}>
      <MemoizedGpuCacheBar clips={visibleClips} assets={assets} fps={settings.fps} />
      <div className="preview-stage" ref={stageRef}>
        <div
          className={`player-frame${lookDropOver ? ' is-look-drop' : ''}`}
          style={playerFrameStyle}
          onDragOver={(e) => {
            if (draggedTextLook(e) === null && draggedEffect(e) === null) return;
            e.preventDefault();
            e.dataTransfer.dropEffect = 'copy';
            if (!lookDropOver) setLookDropOver(true);
          }}
          onDragLeave={(e) => {
            const related = e.relatedTarget as Node | null;
            if (related && e.currentTarget.contains(related)) return;
            setLookDropOver(false);
          }}
          onDrop={(e) => {
            const textId = draggedTextLook(e);
            const effectId = draggedEffect(e);
            if (textId === null && effectId === null) return;
            e.preventDefault();
            setLookDropOver(false);
            endLookDrag();
            const rect = e.currentTarget.getBoundingClientRect();
            const px = (e.clientX - rect.left) / Math.max(1, rect.width);
            const py = (e.clientY - rect.top) / Math.max(1, rect.height);
            const store = useProjectStore.getState();
            if (textId) {
              // The words land centred where they were dropped.
              store.addTextFromLook(textId, {
                posX: Math.max(-0.5, Math.min(0.5, px - 0.5)),
                posY: Math.max(-0.5, Math.min(0.5, py - 0.5)),
              });
              return;
            }
            // A filter or effect goes on the picture under the pointer: the
            // topmost clip at the playhead whose framed box holds the drop point.
            // A section's flattened child stands for the section itself.
            const storeId = (id: string) =>
              store.clips.some((c) => c.id === id) ? id : id.includes(':') ? id.split(':')[0] : null;
            const candidates = visibleClips.filter(
              (c) =>
                takesEffects(c) &&
                store.playhead >= c.startFrame &&
                store.playhead < c.startFrame + c.durationFrames &&
                storeId(c.id),
            );
            const holds = (c: TimelineClip) => {
              const t = sampleTransformAt(c, clipLocalFrame(c, store.playhead));
              return Math.abs(px - (0.5 + t.posX)) <= t.scale / 2 && Math.abs(py - (0.5 + t.posY)) <= t.scale / 2;
            };
            const target = [...candidates].reverse().find(holds) || candidates[candidates.length - 1];
            const targetId = target ? storeId(target.id) : null;
            if (!targetId) {
              toast('Park the playhead over a video or image clip, then drop it on the picture.', 'info');
              return;
            }
            const n = store.applyEffect([targetId], effectId!);
            const name = store.clips.find((c) => c.id === targetId)?.name || 'the clip';
            if (n) toast(`${effectSpec(effectId!)?.label || 'Effect'} on ${name}.`, 'success');
          }}
        >
          {/* Unmount Remotion while capturing: decoding the timeline under a
              live take doubles GPU load for a picture nobody can see. */}
          {!recording && (
          <div
            className="player-live"
            data-scrubbing={showCover ? '1' : '0'}
            style={showCover ? { opacity: 0, pointerEvents: 'none' } : undefined}
            aria-hidden={showCover}
          >
            <PreviewPlayer
              key={audioRecoveryKey}
              ref={setPlayer}
              component={MainComposition}
              inputProps={inputProps}
              durationInFrames={durationInFrames}
              compositionWidth={previewSize.width}
              compositionHeight={previewSize.height}
              fps={settings.fps}
              sampleRate={48000}
              style={playerFillStyle}
              controls={false}
              spaceKeyToPlayOrPause={false}
              loop={false}
              numberOfSharedAudioTags={16}
              errorFallback={playerErrorFallback}
              acknowledgeRemotionLicense
            />
          </div>
          )}
          {/* Cold open only: a cached JPEG so the first thing on the monitor is
              the footage rather than black. It is gone the moment the player
              paints, and never comes back over a live picture. */}
          {showScrubHost && (
            <div className="scrub-still-host" aria-hidden data-scrub-framing={SCRUB_FRAMING_MARK}>
              {/* Same stacking as Composition video clips: black backdrop stays
                  pinned; transform lives on an inner layer (__scrub_framing_wrapper__). */}
              <div className="scrub-still-frame" style={scrubFrameStyle}>
                {/* Same look as the live picture, so a scrub never flashes the
                    clip without its filter, effects or mask. */}
                <LookLayer clip={scrubClip || {}} width={frameBox.width} height={frameBox.height}>
                  <img
                    key={`${scrubClip?.id || ''}:${coverStill}`}
                    className={`scrub-still${scrubClip?.kind === 'image' ? ' scrub-still-contain' : ''}`}
                    src={coverStill!}
                    alt=""
                    draggable={false}
                  />
                </LookLayer>
              </div>
            </div>
          )}
          {/* Clicking a media-bin thumbnail previews that asset on the canvas.
              Timeline pointer/scrub/clip selection clears selectedAssetId and
              restores the composition player underneath. */}
          {selectedAsset && !recording && !mediaHeld && (
            <div className="media-asset-preview" aria-label={`Preview ${selectedAsset.name}`}>
              {selectedAsset.kind === 'image' ? (
                <img
                  src={
                    (selectedAsset.path && fileUrlFromPath(selectedAsset.path)) ||
                    selectedAsset.url
                  }
                  alt={selectedAsset.name}
                  draggable={false}
                  onError={(e) => {
                    const el = e.currentTarget;
                    if (selectedAsset.url && el.src !== selectedAsset.url) {
                      el.src = selectedAsset.url;
                    }
                  }}
                />
              ) : selectedAsset.kind === 'video' ? (
                <video
                  ref={assetVideoRef}
                  src={selectedAsset.url}
                  playsInline
                  muted={previewMuted}
                  controls={false}
                  onTimeUpdate={(e) => {
                    if (scrubbing) return;
                    const frame = Math.round(e.currentTarget.currentTime * settings.fps);
                    setAssetPreviewFrame(frame);
                  }}
                  onEnded={() => setPlaying(false)}
                />
              ) : (
                <div className="media-asset-preview-audio">
                  <div className="media-asset-preview-audio-name">{selectedAsset.name}</div>
                  <div className="media-asset-preview-audio-kind">Audio</div>
                  <audio
                    ref={assetAudioRef}
                    src={selectedAsset.url}
                    muted={previewMuted}
                    preload="metadata"
                    onTimeUpdate={(e) => {
                      if (scrubbing) return;
                      const frame = Math.round(e.currentTarget.currentTime * settings.fps);
                      setAssetPreviewFrame(frame);
                    }}
                    onEnded={() => setPlaying(false)}
                  />
                </div>
              )}
            </div>
          )}
          {/* Above the still as well, so the selection box stays grabbable
              while a scrub is settling. Hidden during playback: drag handles
              over moving video are a misclick waiting to happen. */}
          {!isPlaying && !recording && (maskEditing
            ? <MaskOverlay visibleClips={visibleClips} />
            : <PreviewOverlay visibleClips={visibleClips} />)}
          {/* The capture covers the whole stage while it runs: what is being
              recorded is the only thing worth looking at, and the timeline
              underneath is not what the file will contain. */}
          {/* Rendered preview size. Display only: pointer-events none so it
              never eats a click meant for the canvas or its handles. */}
          {!recording && !(selectedAsset && !mediaHeld) && (
            <div
              className="preview-res-badge"
              aria-hidden
              title={`Preview renders at ${previewSize.width}x${previewSize.height}; export stays ${settings.width}x${settings.height}`}
            >
              {previewResLabel}
            </div>
          )}
          {recording && (
            <div className="preview-live">
              {/* Stills, not a live <video> of the capture stream: mirroring
                  the encode target (especially the monitor CueTwin sits on)
                  was pegging the GPU. */}
              {rec.previewStill ? (
                <img src={rec.previewStill} alt="" draggable={false} />
              ) : null}
              <div className="preview-live-badge">
                <span className={`capture-dot${rec.phase === 'recording' ? ' on' : ''}`} />
                {rec.phase === 'paused' ? 'Paused' : 'Recording'} {formatElapsed(rec.elapsed)}
              </div>
            </div>
          )}
        </div>
      </div>
      <div className="preview-scrubber">
        <input
          type="range"
          className="preview-scrubber-range"
          min={0}
          max={scrubMax}
          step={1}
          value={scrubValue}
          style={{ ['--progress' as string]: `${(scrubValue / scrubMax) * 100}%` }}
          aria-label="Preview time"
          onPointerDown={(e) => {
            e.currentTarget.setPointerCapture(e.pointerId);
            setScrubbing(true);
          }}
          onPointerUp={() => setScrubbing(false)}
          onPointerCancel={() => setScrubbing(false)}
          onLostPointerCapture={() => setScrubbing(false)}
          onChange={(e) => seekPreview(Number(e.target.value))}
        />
        <div className="preview-scrubber-times">
          <span>{formatTimecode(scrubValue, settings.fps)}</span>
          <span>{formatTimecode(scrubMax, settings.fps)}</span>
        </div>
      </div>
            <div className="transport">
        <button className="btn" onClick={() => seekPreview(0)} title="Go to start (Home)" aria-label="Go to start">
          {'|<'}
        </button>
        <button
          className="btn"
          onClick={() => seekPreview(scrubValue - 1)}
          title="Previous frame (Left arrow)"
          aria-label="Previous frame"
        >
          {'<'}
        </button>
        <button
            className="btn primary"
            onClick={() => {
              const ae = document.activeElement as HTMLElement | null;
              if (ae && ae.matches('input, textarea, select, [contenteditable="true"]')) ae.blur();
              // Keep media-bin selection: Play toggles source preview when an asset is selected.
              setPlaying(!isPlaying);
            }}
          >
          {isPlaying ? 'Pause' : 'Play'}
        </button>
        <button
          className="btn"
          onClick={() => seekPreview(scrubValue + 1)}
          title="Next frame (Right arrow)"
          aria-label="Next frame"
        >
          {'>'}
        </button>
        <button
          className="btn"
          onClick={() => seekPreview(scrubMax)}
          title="Go to end (End)"
          aria-label="Go to end"
        >
          {'>|'}
        </button>
        <div className="timecode" title="hours : minutes : seconds">
          {formatTimecode(scrubValue, settings.fps)} / {formatTimecode(scrubMax, settings.fps)}
        </div>
        <div style={{ color: 'var(--muted)', fontSize: 12 }} title="Project (export) size and timeline frame rate">
          {settings.width}x{settings.height} - {settings.fps}fps
        </div>
        <TimelineFpsHint />
        <label className="preview-res-select" title="Viewport render resolution (preview only - export is unaffected)">
          <span>Preview</span>
          <select
            className="btn"
            value={previewResMode}
            onChange={(e) => setPreviewResolutionMode(e.target.value as PreviewResolutionMode)}
          >
            {PREVIEW_RESOLUTION_MODES.map((m) => (
              <option key={m.id} value={m.id} title={m.title}>
                {m.label}
              </option>
            ))}
          </select>
        </label>
      </div>
    </section>
  );
});
