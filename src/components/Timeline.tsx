import React, { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import {
  idsInMoveGroup,
  listTrackGaps,
  sectionTabsFor,
  timelineTabsFor,
  trackShowsGapFill,
  trackMagnet,
  clipSourceLengthFrames,
  clipAtSourceStart,
  clipAtSourceEnd,
  maxTransitionFrames,
  DEFAULT_TRANSITION_FRAMES,
  MIN_TRANSITION_FRAMES,
  useProjectStore,
  type TrackGap,
} from '../store/projectStore';
import { toast } from '../ui/toast';
import { openSequence } from '../ai/shadowHost';
import { getTrimSilenceSettings } from '../media/trimSilenceSettings';
import { openVoiceRecorder } from '../media/recordVoice';
import { openPropertiesTab } from '../media/voiceGeneration';
import { REVEAL_CLIP_EVENT } from '../ai/chatTaskFocus';
import { formatShortcut, getShortcutRevision, subscribeShortcuts } from '../ui/shortcuts';
import { ClipFilmstrip, CompoundFilmstrip, ClipWaveform, type ClipViewport } from './ClipVisuals';
import {
  TRANSITION_DND_TYPE,
  TRANSITION_DOMAIN_DND_TYPE,
  transitionSpec,
  takePendingTransitionDrag,
  peekPendingTransitionDrag,
  type TransitionDomain,
} from '../edit/transitions';
import {
  CompoundIcon,
  CloseGapsIcon,
  DividerIcon,
  MagnetIcon,
  MicIcon,
  NormalizeIcon,
  PlusIcon,
  RelinkIcon,
  RippleDeleteIcon,
  SplitIcon,
  TrashIcon,
  TrimSilenceIcon,
} from './Icons';
import type { TimelineClip, Track, Transition, TransitionKind } from '../types';
import { keyframeMarks } from '../edit/transformKeyframes';
import { zoomRegionsOf } from '../edit/zoomRegions';
import { expandFullBlock, expandFullBlockText } from '../edit/expandFull';
import { clipPreviewFrameForTrim } from '../media/clipFrameRange';
import {
  SEQUENCE_TAB_MIME,
  SECTION_TAB_MIME,
  beginProjectTabDrag,
  endProjectTabDrag,
  insertSideFromClientX,
  peekProjectTabDragId,
  type TabInsertSide,
} from '../projectTabsOrder';
import { loudnessMatchClipIds, selectionAfterContextClick } from '../edit/clipSelection';
import {
  canDeleteEmptyTrack,
  clipsOnAnyTimeline,
  deleteTrackBlockMessage,
  emptyTrackIdsToDelete,
} from '../edit/trackMaintenance';
import {
  ASSET_FILES_MIME,
  ASSET_MIME,
  beginAssetDrag,
  endAssetDrag,
  filesFromDragEvent,
  idsFromDragEvent,
  parseAssetFiles,
  parseAssetIds,
  peekDragIds,
} from '../media/assetDrag';
import { TEMPLATE_MIME, endTemplateDrag, peekTemplateDragId } from '../templates/templateDrag';
import { TEXT_LOOK_MIME, draggedEffect, draggedTextLook, endLookDrag } from '../effects/effectDrag';
import { effectSpec, takesEffects } from '../effects/catalog';
import { getTemplates, instantiateTemplate } from '../templates/templateStore';

const PX_PER_FRAME_BASE = 4;

/**
 * Clip geometry, in step with the CSS. The filmstrip and waveform are drawn to
 * a pixel height rather than a percentage - a canvas needs a real number - so
 * these have to agree with `.clip` / `.clip-head` in app.css.
 */
const CLIP_HEIGHT = 54;
const CLIP_HEAD_HEIGHT = 17;
const CLIP_BODY_HEIGHT = CLIP_HEIGHT - CLIP_HEAD_HEIGHT;
/** Seconds strip above the tracks. Keep in step with `.ruler` in app.css. */
const RULER_HEIGHT = 32;
/** Empty lane between the seconds ruler and V1 - marquee starts here. */
const RULER_GAP_HEIGHT = 16;

/** Pick a same-kind track from pointer Y. Multi-select stays on the origin
 *  lane unless the pointer is actually inside another row - nearest-mid
 *  fallback is what sent one clip to A2 while the rest stayed on A1. */
function trackIdAtPointerY(
  rows: Array<{ id: string; top: number; bottom: number; mid: number }>,
  y: number,
  fallbackId: string,
  onlyIfInside: boolean,
): string {
  const inside = rows.find((r) => y >= r.top && y < r.bottom);
  if (inside) return inside.id;
  if (onlyIfInside || !rows.length) return fallbackId;
  return rows.reduce((best, r) =>
    Math.abs(r.mid - y) < Math.abs(best.mid - y) ? r : best,
  ).id;
}

/**
 * How far past the viewport clip bodies are drawn. Wide enough that a flick of
 * the scrollbar lands on already-rendered filmstrip rather than empty clips,
 * narrow enough that the cost stays bounded at any zoom.
 */
const OVERSCAN_PX = 400;

/** Which sort of media a clip carries, in one glyph. */
const CLIP_GLYPH: Record<string, string> = {
 video: '',
 image: '',
 audio: '',
  text: 'T',
 compound: '',
};

/**
 * Freeze inserts a still between two halves of the shot. Right-click often
 * lands on a half, not the still, so Unfreeze has to find the neighbour too.
 */
function freezeClipNear(
  clips: TimelineClip[],
  target: TimelineClip,
  atFrame: number,
): TimelineClip | undefined {
  if (target.freeze) return target;
  const onTrack = clips.filter((c) => c.trackId === target.trackId && c.freeze);
  const covers = (c: TimelineClip) =>
    atFrame >= c.startFrame && atFrame < c.startFrame + c.durationFrames;
  return (
    onTrack.find(covers) ||
    onTrack.find((c) => c.startFrame === target.startFrame + target.durationFrames) ||
    onTrack.find((c) => c.startFrame + c.durationFrames === target.startFrame)
  );
}

/**
 * How close the playhead has to get to a cut before it lands on it, in screen
 * pixels rather than frames. A frame threshold would swallow whole clips when
 * zoomed out and be impossible to reach when zoomed in; in pixels the pull
 * feels the same at every zoom.
 */
const PLAYHEAD_SNAP_PX = 12;

/** Tick spacings an editor expects to see, in seconds. */
const TICK_STEPS_SECONDS = [
  1 / 30, 1 / 10, 1 / 5, 1 / 2,
  1, 2, 5, 10, 15, 30,
  60, 120, 300, 600, 900, 1800,
  3600, 7200, 10800, 21600,
];

/** Smallest step that keeps labels from colliding at the current zoom. */
function pickTickStep(pxPerSecond: number, minLabelPx = 64): number {
  for (const step of TICK_STEPS_SECONDS) {
    if (step * pxPerSecond >= minLabelPx) return step;
  }
  return TICK_STEPS_SECONDS[TICK_STEPS_SECONDS.length - 1];
}

/**
 * Label the ruler at the scale you are actually looking at: frames and seconds
 * up close, m:ss further out, h:mm:ss for long recordings.
 */
function formatRulerTime(seconds: number, step: number): string {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;

  if (step < 1) {
    // Sub-second: show one decimal so consecutive ticks are distinguishable.
    return `${Math.floor(seconds / 60)}:${(seconds % 60).toFixed(1).padStart(4, '0')}`;
  }
  if (h > 0 || step >= 3600) {
    return `${h}:${String(m).padStart(2, '0')}:${String(Math.floor(s)).padStart(2, '0')}`;
  }
  if (seconds >= 60 || step >= 60) {
    return `${m}:${String(Math.floor(s)).padStart(2, '0')}`;
  }
  return `${Math.floor(s)}s`;
}

/**
 * Mute greys an audio lane; the eye greys a video/text lane. Muting a video
 * track only drops its soundtrack - the picture stays in color.
 */
function isChannelOff(track: Track): boolean {
  return track.kind === 'audio' ? track.muted : !!track.hidden;
}


/** Track mute / hide / lock glyphs as inline SVG (emoji got wiped by UTF-8 cleanup). */
function TrackEyeIcon({ off }: { off: boolean }) {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      {off ? (
        <>
          <path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94" />
          <path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19" />
          <line x1="1" y1="1" x2="23" y2="23" />
        </>
      ) : (
        <>
          <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" />
          <circle cx="12" cy="12" r="3" />
        </>
      )}
    </svg>
  );
}
function TrackSpeakerIcon({ off }: { off: boolean }) {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      {off ? (
        <>
          <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" />
          <line x1="23" y1="9" x2="17" y2="15" />
          <line x1="17" y1="9" x2="23" y2="15" />
        </>
      ) : (
        <>
          <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" />
          <path d="M19.07 4.93a10 10 0 0 1 0 14.14" />
          <path d="M15.54 8.46a5 5 0 0 1 0 7.07" />
        </>
      )}
    </svg>
  );
}
function TrackLockIcon({ on }: { on: boolean }) {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      {on ? (
        <>
          <rect x="3" y="11" width="18" height="11" rx="2" ry="2" />
          <path d="M7 11V7a5 5 0 0 1 10 0v4" />
        </>
      ) : (
        <>
          <rect x="3" y="11" width="18" height="11" rx="2" ry="2" />
          <path d="M7 11V7a5 5 0 0 1 9.9-1" />
        </>
      )}
    </svg>
  );
}


function TimelinePlayhead({ pxPerFrame, fps, ruler = false }: { pxPerFrame: number; fps: number; ruler?: boolean }) {
  const marker = useRef<HTMLDivElement>(null);
  const label = useRef<HTMLSpanElement>(null);
  // Paint directly from the transport notification. A large timeline React
  // render must not hold the playhead behind audio and the preview clock.
  useLayoutEffect(() => {
    const paint = () => {
      const frame = useProjectStore.getState().playhead;
      if (marker.current) marker.current.style.transform = `translateX(${frame * pxPerFrame}px)`;
      if (label.current) {
        const text = formatRulerTime(frame / Math.max(1, fps), 1);
        if (label.current.textContent !== text) label.current.textContent = text;
      }
    };
    paint();
    return useProjectStore.subscribe((s, p) => { if (s.playhead !== p.playhead) paint(); });
  }, [pxPerFrame, fps, ruler]);
  return (
    <div ref={marker} className={`playhead${ruler ? ' playhead-in-ruler' : ''}`}
      style={{ left: 0 }}>
      {ruler && <div className="playhead-handle" title="Drag to scrub">
        <span ref={label} className="playhead-time" />
      </div>}
    </div>
  );
}

function TimelineKeyframe({ frame, className, ...props }: React.HTMLAttributes<HTMLSpanElement> & { frame: number }) {
  const current = useProjectStore((s) => Math.abs(s.playhead - frame) < 0.75);
  return <span {...props} className={`${className}${current ? ' is-current' : ''}`} />;
}

export const Timeline: React.FC<{ onCreateProjectFromClip?: (clip: TimelineClip) => void }> = React.memo(({ onCreateProjectFromClip }) => {
  const tracks = useProjectStore((s) => s.tracks);
  const clips = useProjectStore((s) => s.clips);
  const assets = useProjectStore((s) => s.assets);
  const selectedClipId = useProjectStore((s) => s.selectedClipId);
  const requestLocateAssetInMediaPanel = useProjectStore((s) => s.requestLocateAssetInMediaPanel);
  const selectedClipIds = useProjectStore((s) => s.selectedClipIds);
  const zoom = useProjectStore((s) => s.zoom);
  const magnet = useProjectStore((s) => s.magnet);
  const mediaDropPreview = useProjectStore((s) => s.mediaDropPreview);
  const clipMovePreview = useProjectStore((s) => s.clipMovePreview);
  const beginClipMoveDrag = useProjectStore((s) => s.beginClipMoveDrag);
  const setMediaDropPreview = useProjectStore((s) => s.setMediaDropPreview);
  const clearMediaDropPreview = useProjectStore((s) => s.clearMediaDropPreview);
  const snapGuideFrame = useProjectStore((s) => s.snapGuideFrame);
  const relink = useProjectStore((s) => s.relink);
  const settings = useProjectStore((s) => s.settings);
  const shortcutRev = useSyncExternalStore(subscribeShortcuts, getShortcutRevision, getShortcutRevision);
  const setSelectedClip = useProjectStore((s) => s.setSelectedClip);
  const setSelectedClips = useProjectStore((s) => s.setSelectedClips);
  const clearSelectedAssets = useProjectStore((s) => s.clearSelectedAssets);
  const toggleSelectedClip = useProjectStore((s) => s.toggleSelectedClip);
  const selectRangeTo = useProjectStore((s) => s.selectRangeTo);
  const selectTrack = useProjectStore((s) => s.selectTrack);
  const toggleTrackFlag = useProjectStore((s) => s.toggleTrackFlag);
  const setTrackMagnet = useProjectStore((s) => s.setTrackMagnet);
  const applyEffect = useProjectStore((s) => s.applyEffect);
  const copyEffects = useProjectStore((s) => s.copyEffects);
  const pasteEffects = useProjectStore((s) => s.pasteEffects);
  const effectsClipboard = useProjectStore((s) => s.effectsClipboard);
  const addTextFromLook = useProjectStore((s) => s.addTextFromLook);
  // The clip a dragged filter/effect would land on, for the drop highlight.
  const [effectTargetId, setEffectTargetId] = React.useState<string | null>(null);
  /** Live value while the clip's speed badge is being dragged; applied on release. */
  const [speedDrag, setSpeedDrag] = React.useState<{ clipId: string; rate: number } | null>(null);
  const commit = useProjectStore((s) => s.commit);
  /** Store flag (distinct from the local gesture state) that lets the preview throttle seeks. */
  const setScrubbingFlag = useProjectStore((s) => s.setScrubbing);
  const setPlayhead = useProjectStore((s) => s.setPlayhead);
  const setZoom = useProjectStore((s) => s.setZoom);
  const toggleMagnet = useProjectStore((s) => s.toggleMagnet);
  const toggleRelink = useProjectStore((s) => s.toggleRelink);
  const moveClip = useProjectStore((s) => s.moveClip);
  const createStackedTrack = useProjectStore((s) => s.createStackedTrack);
  const removeEmptyTrack = useProjectStore((s) => s.removeEmptyTrack);
  const renameTrack = useProjectStore((s) => s.renameTrack);
  const removeEmptyTracks = useProjectStore((s) => s.removeEmptyTracks);
  const finishClipMove = useProjectStore((s) => s.finishClipMove);
  const finishClipResize = useProjectStore((s) => s.finishClipResize);
  const resizeClip = useProjectStore((s) => s.resizeClip);
  const updateClip = useProjectStore((s) => s.updateClip);
  const addClipFromAsset = useProjectStore((s) => s.addClipFromAsset);
  const splitClipAtPlayhead = useProjectStore((s) => s.splitClipAtPlayhead);
  const freezeFrameAt = useProjectStore((s) => s.freezeFrameAt);
  const unfreezeFrame = useProjectStore((s) => s.unfreezeFrame);
  const detachAudio = useProjectStore((s) => s.detachAudio);
  const setClipsSpeed = useProjectStore((s) => s.setClipsSpeed);
  const expandClipsFull = useProjectStore((s) => s.expandClipsFull);
  const deleteSelected = useProjectStore((s) => s.deleteSelected);
  const copySelected = useProjectStore((s) => s.copySelected);
  const cutSelected = useProjectStore((s) => s.cutSelected);
  const pasteClipboard = useProjectStore((s) => s.pasteClipboard);
  const clipClipboard = useProjectStore((s) => s.clipClipboard);
  const closeGapsOnTrack = useProjectStore((s) => s.closeGapsOnTrack);
  const closeGap = useProjectStore((s) => s.closeGap);
  const moveTransformKeyframe = useProjectStore((s) => s.moveTransformKeyframe);
  const setClipsFades = useProjectStore((s) => s.setClipsFades);
  const removeTransformKeyframeAt = useProjectStore((s) => s.removeTransformKeyframeAt);
  const addTrackDivider = useProjectStore((s) => s.addTrackDivider);
  const removeTrackDivider = useProjectStore((s) => s.removeTrackDivider);
  const dividers = useProjectStore((s) => s.dividers);
  const trimSilenceOnClips = useProjectStore((s) => s.trimSilenceOnClips);
  const normalizeClips = useProjectStore((s) => s.normalizeClips);

  const sequences = useProjectStore((s) => s.sequences);
  const activeSequenceId = useProjectStore((s) => s.activeSequenceId);
  const occupancyClips = useMemo(
    () => clipsOnAnyTimeline(clips, sequences, activeSequenceId),
    [clips, sequences, activeSequenceId],
  );
  const addSequence = useProjectStore((s) => s.addSequence);
  // Opening a timeline because the user asked to: if automation is in the middle
  // of a command on it in a hidden editor, the click waits for that command.
  const switchSequence = openSequence;
  const createSectionFromSelection = useProjectStore((s) => s.createSectionFromSelection);
  const createEmptySection = useProjectStore((s) => s.createEmptySection);
  const duplicateSection = useProjectStore((s) => s.duplicateSection);
  const deleteSection = useProjectStore((s) => s.deleteSection);
  const renameSequence = useProjectStore((s) => s.renameSequence);
  const removeSequence = useProjectStore((s) => s.removeSequence);
  const undo = useProjectStore((s) => s.undo);
  const reorderTimelineTabs = useProjectStore((s) => s.reorderTimelineTabs);
  const reorderSectionTabs = useProjectStore((s) => s.reorderSectionTabs);
  const [tabDragId, setTabDragId] = useState<string | null>(null);
  const [tabInsert, setTabInsert] = useState<{ id: string; side: TabInsertSide; kind: 'timeline' | 'section' } | null>(null);
  const skipTabClickRef = useRef(false);
  useEffect(() => {
    const clear = () => {
      endProjectTabDrag();
      setTabDragId(null);
      setTabInsert(null);
      window.setTimeout(() => { skipTabClickRef.current = false; }, 50);
    };
    window.addEventListener('dragend', clear);
    return () => window.removeEventListener('dragend', clear);
  }, []);

  /**
   * Transient banner replacing window.confirm/alert for timeline deletion: a
   * destructive action proceeds immediately, but stays undoable for a few
   * seconds via this notice rather than gating every delete behind a dialog.
   */
  const [notice, setNotice] = useState<{ text: string; actionLabel?: string; onAction?: () => void } | null>(null);
  const noticeTimer = useRef<number | null>(null);
  const showNotice = (next: NonNullable<typeof notice>) => {
    if (noticeTimer.current != null) window.clearTimeout(noticeTimer.current);
    setNotice(next);
    noticeTimer.current = window.setTimeout(() => setNotice(null), 7000);
  };
  const totalDuration = useProjectStore((s) => s.totalDuration);
  const transitions = useProjectStore((s) => s.transitions);
  const addTransition = useProjectStore((s) => s.addTransition);
  const setTransitionDuration = useProjectStore((s) => s.setTransitionDuration);
  const removeTransition = useProjectStore((s) => s.removeTransition);
  const selectedTransitionId = useProjectStore((s) => s.selectedTransitionId);
  const setSelectedTransition = useProjectStore((s) => s.setSelectedTransition);

  const scrollRef = useRef<HTMLDivElement>(null);
  const labelsRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const syncingScroll = useRef(false);
  /** Pixel width of the track-header column - auto-fit to the longest name. */
  const [headerWidth, setHeaderWidth] = useState(160);
  const selectedAudioTrack = clips.find((clip) => clip.id === selectedClipId && clip.kind === 'audio')?.trackId;
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !selectedAudioTrack) return;
    const row = el.querySelector<HTMLElement>(`[data-track-id="${CSS.escape(selectedAudioTrack)}"]`);
    if (!row) return;
    const bounds = el.getBoundingClientRect();
    const rect = row.getBoundingClientRect();
    if (rect.bottom > bounds.top + el.clientHeight) el.scrollTop += rect.bottom - bounds.top - el.clientHeight;
    else if (rect.top < bounds.top + 24) el.scrollTop += rect.top - bounds.top - 24;
    if (labelsRef.current) labelsRef.current.scrollTop = el.scrollTop;
  }, [selectedAudioTrack, tracks.length]);

  /**
   * Size the header column to the longest track name so labels like
   * "Owner narration" stay readable. Clamped so a huge rename cannot steal
   * the whole timeline.
   */
  useLayoutEffect(() => {
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.font = "600 12px Outfit, system-ui, sans-serif";
    let longest = 0;
    for (const track of tracks) {
      longest = Math.max(longest, ctx.measureText(track.name || '').width);
    }
    // Horizontal padding on .track-label (8px each side) plus a little slack.
    // Name + padding + three 28px flag buttons (eye/mute/lock) + gaps.
    const next = Math.min(340, Math.max(168, Math.ceil(longest + 28 + 100)));
    setHeaderWidth((prev) => (prev === next ? prev : next));
  }, [tracks]);

  useLayoutEffect(() => {
    const body = bodyRef.current;
    if (!body) return;
    body.style.setProperty('--track-header-width', `${headerWidth}px`);
  }, [headerWidth]);

  /**
   * The horizontal slice of the timeline currently on screen, in content
   * pixels. Clip bodies use it to draw only what is visible - see OVERSCAN_PX.
   */
  const [view, setView] = useState({ left: 0, width: 0 });
  const mediaDragIdsRef = useRef<string[]>([]);
  /** One auto-created V/A track while dragging media from the bin (mirrors clip-drag). */
  const mediaDropCreatedTrackRef = useRef<string | null>(null);
  /** One auto-created edge track per clip-drag gesture (avoids React-state lag spawning many V/A rows). */
  const clipDragCreatedTrackRef = useRef<string | null>(null);
  const gestureCreatedTrackIdsRef = useRef(new Set<string>());
  const createGestureTrack = (kind: 'video' | 'audio') => {
    const before = useProjectStore.getState().tracks;
    const id = createStackedTrack(kind);
    if (id && !before.some(track => track.id === id)) gestureCreatedTrackIdsRef.current.add(id);
    return id;
  };
  const releaseGestureTracks = () => {
    const ids = [...gestureCreatedTrackIdsRef.current];
    gestureCreatedTrackIdsRef.current.clear();
    for (const id of ids) useProjectStore.getState().removeEmptyTrack(id);
  };
  const [drag, setDragState] = useState<{
    clipId: string;
    mode: 'move' | 'resize';
    originScrollLeft: number;
    /** Which edge is being trimmed. Only set when mode is resize. */
    side?: 'start' | 'end';
    originX: number;
    originY: number;
    originStart: number;
    originDur: number;
    originTrim: number;
    /** Out-point at drag start (start+dur); left trim keeps this fixed. */
    originOut: number;
    trackId: string;
    /**
     * Move gestures stay disarmed until the pointer travels past
     * CLIP_MOVE_THRESHOLD_PX - a bare click must only select.
     */
    armed: boolean;
    /** One auto-created edge track per gesture (above videos / below audios). */
    createdTrackId?: string;
    /** Video channel created when a no-magnet left-expand would overlap. */
    spillTrackId?: string;
  } | null>(null);
  // Pointer bursts can arrive before React paints the armed drag state.
  const dragRef = useRef(drag);
  const setDrag = (next: typeof drag) => {
    dragRef.current = next;
    setDragState(next);
  };
  const lastResizeStepRef = useRef<{ clipId: string; side?: string; frames: number } | null>(null);
  const pendingDragMoveRef = useRef<{ clientX: number; clientY: number; buttons: number; altKey: boolean } | null>(null);
  const dragMoveRafRef = useRef<number | null>(null);
  const processDragMoveRef = useRef<(point: { clientX: number; clientY: number; buttons: number; altKey: boolean }) => void>(() => {});
  useEffect(() => () => {
    if (dragMoveRafRef.current !== null) cancelAnimationFrame(dragMoveRafRef.current);
  }, []);
  const dragRowCacheRef = useRef<{
    tracks: Track[];
    kind: string;
    scrollTop: number;
    clientHeight: number;
    rows: Array<{ id: string; top: number; bottom: number; mid: number; h: number }>;
  } | null>(null);
  /** Pixels of pointer travel before a clip move actually starts. */
  const CLIP_MOVE_THRESHOLD_PX = 5;

  /**
   * Resolve where a media-bin drop should land.
   * Video: text rows sit above the V block, so hovering T1 (or empty space
   * above the top V) must create/use a new V channel - same as clip drag.
   * Audio: only A tracks (nothing above A1).
   */
  const resolveMediaDropTrackId = (
    wantKind: 'video' | 'audio',
    hoverTrack: Track | undefined,
    clientY: number,
  ): string | undefined => {
    if (hoverTrack && hoverTrack.kind === wantKind) {
      return hoverTrack.id;
    }
    const scroll = scrollRef.current;
    if (!scroll) {
      return tracks.find((x) => x.kind === wantKind)?.id;
    }
    const rowEls = [...scroll.querySelectorAll<HTMLElement>('[data-track-id]')];
    const kindRows = rowEls
      .map((el) => {
        const id = el.dataset.trackId || '';
        const tr = tracks.find((x) => x.id === id);
        if (!tr || tr.kind !== wantKind) return null;
        const r = el.getBoundingClientRect();
        return { id, top: r.top, bottom: r.bottom };
      })
      .filter(Boolean) as Array<{ id: string; top: number; bottom: number }>;

    const ensureCreated = (): string | undefined => {
      const existing = mediaDropCreatedTrackRef.current;
      if (existing && useProjectStore.getState().tracks.some((x) => x.id === existing && x.kind === wantKind)) {
        return existing;
      }
      const id = createGestureTrack(wantKind);
      if (id) mediaDropCreatedTrackRef.current = id;
      return id || undefined;
    };

    if (wantKind === 'video') {
      if (!kindRows.length) return ensureCreated();
      const topRow = kindRows[0];
      const overText =
        hoverTrack?.kind === 'text' ||
        rowEls.some((el) => {
          const id = el.dataset.trackId || '';
          const tr = tracks.find((x) => x.id === id);
          if (!tr || tr.kind !== 'text') return false;
          const r = el.getBoundingClientRect();
          return clientY >= r.top && clientY < r.bottom;
        });
      if (overText || clientY < topRow.top) {
        return ensureCreated() || topRow.id;
      }
      if (hoverTrack?.kind === 'audio') return undefined;
      return topRow.id;
    }

    if (hoverTrack && hoverTrack.kind !== 'audio') return undefined;
    if (!kindRows.length) return ensureCreated();
    const bottomRow = kindRows[kindRows.length - 1];
    if (clientY >= bottomRow.bottom) {
      const overOther = rowEls.some((el) => {
        const id = el.dataset.trackId || '';
        const tr = tracks.find((x) => x.id === id);
        if (!tr || tr.kind === 'audio') return false;
        const r = el.getBoundingClientRect();
        return clientY >= r.top && clientY < r.bottom;
      });
      if (!overOther) return ensureCreated() || bottomRow.id;
    }
    return kindRows[0]?.id;
  };


  // Capture media-bin asset ids on dragstart - Chromium clears getData during dragover.
  useEffect(() => {
    const onDragStart = (e: DragEvent) => {
      const dt = e.dataTransfer;
      if (!dt) return;
      const types = Array.from(dt.types);
      if (!types.includes(ASSET_MIME) && !types.includes(ASSET_FILES_MIME)) return;
      const ids = parseAssetIds(dt.getData(ASSET_MIME));
      const files = parseAssetFiles(dt.getData(ASSET_FILES_MIME));
      if (ids.length) mediaDragIdsRef.current = ids;
      if (ids.length || files.length) beginAssetDrag(ids, files);
    };
    const onDragEnd = () => {
      mediaDragIdsRef.current = [];
      mediaDropCreatedTrackRef.current = null;
      releaseGestureTracks();
      endAssetDrag();
      clearMediaDropPreview();
    };
    window.addEventListener('dragstart', onDragStart, true);
    window.addEventListener('dragend', onDragEnd, true);
    return () => {
      window.removeEventListener('dragstart', onDragStart, true);
      window.removeEventListener('dragend', onDragEnd, true);
    };
  }, [clearMediaDropPreview, removeEmptyTrack]);
  /** Resizing a transition band by one of its edges. */
  const [transitionDrag, setTransitionDrag] = useState<{
    id: string;
    side: 'start' | 'end';
    originX: number;
    originDur: number;
  } | null>(null);
  /** Cut a dragged transition is hovering, so it can be highlighted. */
  const [dropPreview, setDropPreview] = useState<{
    key: string;
    trackId: string;
    frame: number;
    durationFrames: number;
    kind: TransitionKind;
  } | null>(null);
  /** Rubber-band selection, in client coordinates. */
  const [marquee, setMarquee] = useState<{
    startX: number;
    startY: number;
    x: number;
    y: number;
    additive: boolean;
  } | null>(null);
  /** Empty span between two clips, shown as a fill + cross until closed. */
  const [selectedGap, setSelectedGap] = useState<TrackGap | null>(null);
  /** The keyframe diamond the user clicked: Delete removes it, dragging moves it. */
  const [selectedKeyframe, setSelectedKeyframe] = useState<{ clipId: string; at: number } | null>(null);
  /** Live drag of one diamond; `at` is where it currently sits. */
  const [kfDrag, setKfDrag] = useState<
    { clipId: string; from: number; at: number; originX: number; max: number } | null
  >(null);
  /** Live drag of a fade handle; `frames` is the fade length it currently shows. */
  const [fadeDrag, setFadeDrag] = useState<
    { clipId: string; edge: 'in' | 'out'; from: number; frames: number; originX: number; max: number } | null
  >(null);
  const pendingGapRef = useRef<TrackGap | null>(null);

  useEffect(() => {
    if (selectedClipId) setSelectedGap(null);
  }, [selectedClipId]);

  useEffect(() => {
    if (!selectedGap) return;
    const track = tracks.find((t) => t.id === selectedGap.trackId);
    if (!track || !trackShowsGapFill(track, magnet)) {
      setSelectedGap(null);
      return;
    }
    const still = listTrackGaps(clips, selectedGap.trackId).find(
      (g) =>
        (g.leftClipId === selectedGap.leftClipId && g.rightClipId === selectedGap.rightClipId) ||
        (g.startFrame === selectedGap.startFrame && g.endFrame === selectedGap.endFrame),
    );
    if (!still) {
      setSelectedGap(null);
      return;
    }
    if (still.startFrame !== selectedGap.startFrame || still.endFrame !== selectedGap.endFrame) {
      setSelectedGap(still);
    }
  }, [clips, tracks, magnet, selectedGap]);

  useEffect(() => {
    if (!selectedGap) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setSelectedGap(null);
        return;
      }
      if (e.key !== 'Delete' && e.key !== 'Backspace') return;
      const ae = document.activeElement as HTMLElement | null;
      if (ae && ae.closest('input, textarea, [contenteditable="true"]')) return;
      e.preventDefault();
      e.stopPropagation();
      closeGap(selectedGap.trackId, selectedGap.startFrame, selectedGap.endFrame);
      setSelectedGap(null);
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [selectedGap, closeGap]);

  // A selected diamond takes Delete before the clip does, so removing a
  // keyframe never removes the shot it belongs to.
  useEffect(() => {
    if (!selectedKeyframe) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setSelectedKeyframe(null);
        return;
      }
      if (e.key !== 'Delete' && e.key !== 'Backspace') return;
      const ae = document.activeElement as HTMLElement | null;
      if (ae && ae.closest('input, textarea, [contenteditable="true"]')) return;
      e.preventDefault();
      e.stopPropagation();
      removeTransformKeyframeAt(selectedKeyframe.clipId, selectedKeyframe.at);
      setSelectedKeyframe(null);
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [selectedKeyframe, removeTransformKeyframeAt]);
  /** Set by a marquee so the click that follows does not move the playhead. */
  const suppressClickRef = useRef(false);
  /** True while scrubbing the ruler / playhead. */
  const [scrubbing, setScrubbing] = useState(false);

  /** Edge auto-scroll while dragging playhead or clips near the viewport rim. */
  const edgeScrollRaf = useRef<number | null>(null);
  const edgeScrollDir = useRef(0);

  const stopEdgeScroll = React.useCallback(() => {
    edgeScrollDir.current = 0;
    if (edgeScrollRaf.current !== null) {
      cancelAnimationFrame(edgeScrollRaf.current);
      edgeScrollRaf.current = null;
    }
  }, []);

  const ensureEdgeScroll = React.useCallback(() => {
    if (edgeScrollRaf.current !== null) return;
    const tick = () => {
      const el = scrollRef.current;
      const dir = edgeScrollDir.current;
      if (!el || !dir) {
        edgeScrollRaf.current = null;
        return;
      }
      el.scrollLeft = Math.max(0, el.scrollLeft + dir * 18);
      edgeScrollRaf.current = requestAnimationFrame(tick);
    };
    edgeScrollRaf.current = requestAnimationFrame(tick);
  }, []);

  /** If the pointer is near the left/right of the scroller, keep scrolling. */
  const updateEdgeScrollFromClientX = React.useCallback(
    (clientX: number) => {
      const el = scrollRef.current;
      if (!el) {
        stopEdgeScroll();
        return;
      }
      const rect = el.getBoundingClientRect();
      const margin = 48;
      if (clientX < rect.left + margin) {
        edgeScrollDir.current = -1;
        ensureEdgeScroll();
      } else if (clientX > rect.right - margin) {
        edgeScrollDir.current = 1;
        ensureEdgeScroll();
      } else {
        stopEdgeScroll();
      }
    },
    [ensureEdgeScroll, stopEdgeScroll],
  );
  /**
   * Right-click menu. Clip menus carry `atFrame` so freeze holds the frame
   * the pointer was on, not the playhead. Track menus delete empty tracks only.
   */
  const [menu, setMenu] = useState<
    | { kind: 'clip'; x: number; y: number; clipId: string; atFrame: number }
    | { kind: 'track'; x: number; y: number; trackId: string }
    | { kind: 'transition'; x: number; y: number; transitionId: string }
    | { kind: 'section'; x: number; y: number; sequenceId: string }
    | null
  >(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  /**
   * Timeline sits at the bottom of the window, so clip menus open upward
   * (anchor the menu's bottom to the click). Clamp to the viewport so a tall
   * menu never clips off the top or sides.
   */
  useLayoutEffect(() => {
    const el = menuRef.current;
    if (!menu || !el) return;
    const pad = 8;
    // Start at click so getBoundingClientRect reflects real size, then flip up.
    el.style.left = `${menu.x}px`;
    el.style.top = `${menu.y}px`;
    el.style.transform = 'none';
    el.style.visibility = 'hidden';
    const rect = el.getBoundingClientRect();
    let left = menu.x;
    let top = menu.y - rect.height; // always above
    if (top < pad) top = pad;
    if (left + rect.width > window.innerWidth - pad) {
      left = Math.max(pad, window.innerWidth - rect.width - pad);
    }
    if (left < pad) left = pad;
    if (top + rect.height > window.innerHeight - pad) {
      top = Math.max(pad, window.innerHeight - rect.height - pad);
    }
    el.style.left = `${left}px`;
    el.style.top = `${top}px`;
    el.style.visibility = 'visible';
  }, [menu]);
  const [renamingSequenceId, setRenamingSequenceId] = useState<string | null>(null);
  const [renamingSequenceDraft, setRenamingSequenceDraft] = useState('');
  // Track names rename in place too (window.prompt does nothing in Electron).
  const [renamingTrackId, setRenamingTrackId] = useState<string | null>(null);
  const [renamingTrackDraft, setRenamingTrackDraft] = useState('');
  const clipsForTabs = useProjectStore((s) => s.clips);
  const sectionNav = useMemo(
    () => sectionTabsFor(activeSequenceId, sequences, clipsForTabs),
    [activeSequenceId, sequences, clipsForTabs],
  );
  const timelineTabs = useMemo(
    () => timelineTabsFor(sequences, clipsForTabs, activeSequenceId),
    [sequences, clipsForTabs, activeSequenceId],
  );
  const sectionTabs = sectionNav.tabs;
  const renameInputRef = useRef<HTMLInputElement | null>(null);
  const beginSequenceRename = (id: string, name: string) => {
    setRenamingSequenceId(id);
    setRenamingSequenceDraft(name);
    requestAnimationFrame(() => {
      renameInputRef.current?.focus();
      renameInputRef.current?.select();
    });
  };

  /** Suppress native text selection for the whole duration of a pointer gesture. */
  const beginGesture = () => document.body.classList.add('gesture-active');
  const endGesture = () => {
    document.body.classList.remove('gesture-active');
    delete document.body.dataset.trimEdge;
    stopEdgeScroll();
  };

  /**
   * If a pointerup/pointercancel is ever missed by the element that owns the
   * gesture (focus lost mid-drag, pointer released outside the window, capture
   * failing to attach), drag/marquee/scrubbing would stay set forever - every
   * handle on the timeline would then look frozen until reload. This resets
   * everything a gesture could have left behind, not just the CSS class.
   */
  const resetGestureState = () => {
    if (dragMoveRafRef.current !== null) cancelAnimationFrame(dragMoveRafRef.current);
    dragMoveRafRef.current = null;
    pendingDragMoveRef.current = null;
    endGesture();
    lastResizeStepRef.current = null;
    dragRowCacheRef.current = null;
    // Do NOT clear the context menu here. Window pointerup fires before the
    // menu item's click, so setMenu(null) unmounted the menu and made every
    // Freeze / Split / Detach / Speed action a silent no-op.
    clipDragCreatedTrackRef.current = null;
    mediaDropCreatedTrackRef.current = null;
    releaseGestureTracks();
    setDrag(null);
    setMarquee(null);
    setScrubbing(false);
    setScrubbingFlag(false);
    // Store ghosts survive local drag=null (lost capture, blur, section tab).
    // They are pointer-events:none, so they look like clips you cannot select.
    useProjectStore.getState().clearTimelineDragPreview();
  };

  useEffect(() => {
    window.addEventListener('pointerup', resetGestureState);
    window.addEventListener('pointercancel', resetGestureState);
    window.addEventListener('blur', resetGestureState);
    return () => {
      resetGestureState();
      window.removeEventListener('pointerup', resetGestureState);
      window.removeEventListener('pointercancel', resetGestureState);
      window.removeEventListener('blur', resetGestureState);
    };
  }, []);

  /**
   * Follow the scroller so clip bodies know what to draw. Coalesced onto a
   * frame: a scroll fires far more often than the screen refreshes, and every
   * update here re-renders every visible filmstrip.
   */
  useEffect(() => {
    const el = scrollRef.current;
    const labels = labelsRef.current;
    if (!el) return;
    let pending = 0;

    const measure = () => {
      pending = 0;
      setView((prev) =>
        prev.left === el.scrollLeft && prev.width === el.clientWidth
          ? prev
          : { left: el.scrollLeft, width: el.clientWidth },
      );
      // Track names live in their own scroller (they must not slide sideways
      // with the clips), so vertical scrolling has to be mirrored by hand or
      // the names drift out of line with the rows they belong to.
      if (!syncingScroll.current && labels) {
        syncingScroll.current = true;
        labels.scrollTop = el.scrollTop;
        syncingScroll.current = false;
      }
    };
    const schedule = () => {
      if (pending) return;
      pending = requestAnimationFrame(measure);
    };

    const onLabelsScroll = () => {
      if (!labels || syncingScroll.current) return;
      syncingScroll.current = true;
      el.scrollTop = labels.scrollTop;
      syncingScroll.current = false;
    };

    measure();
    el.addEventListener('scroll', schedule, { passive: true });
    labels?.addEventListener('scroll', onLabelsScroll, { passive: true });
    const observer = new ResizeObserver(schedule);
    observer.observe(el);
    return () => {
      if (pending) cancelAnimationFrame(pending);
      el.removeEventListener('scroll', schedule);
      labels?.removeEventListener('scroll', onLabelsScroll);
      observer.disconnect();
    };
  }, []);



  const selectedSet = useMemo(() => new Set(selectedClipIds), [selectedClipIds]);

  const assetById = useMemo(() => new Map(assets.map((a) => [a.id, a])), [assets]);

  /** Route a click on a clip through the modifier conventions every NLE uses. */
  const selectFromClick = (clipId: string, e: { shiftKey: boolean; ctrlKey: boolean; metaKey: boolean }) => {
    if (e.shiftKey) selectRangeTo(clipId);
    else if (e.ctrlKey || e.metaKey) toggleSelectedClip(clipId);
    else if (!selectedSet.has(clipId)) setSelectedClip(clipId);
  };

  const pxPerFrame = PX_PER_FRAME_BASE * zoom;

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const follow = (state: ReturnType<typeof useProjectStore.getState>) => {
      if (!state.isPlaying || state.scrubbing) return;
      const x = state.playhead * pxPerFrame;
      if (x < el.scrollLeft || x > el.scrollLeft + el.clientWidth - 24) {
        el.scrollLeft = Math.max(0, x - 24);
      }
    };
    follow(useProjectStore.getState());
    return useProjectStore.subscribe((state, previous) => {
      if (state.playhead !== previous.playhead || state.isPlaying !== previous.isPlaying) follow(state);
    });
  }, [pxPerFrame]);
  const displayClips = mediaDropPreview?.previewClips ?? clips;
  const liveClipIds = useMemo(() => new Set(clips.map((c) => c.id)), [clips]);
  const moveGhosts = (clipMovePreview?.ghosts ?? []).filter((g) => liveClipIds.has(g.id));
  const dropSlotIds = useMemo(() => new Set(moveGhosts.map((g) => g.id)), [moveGhosts]);
  const duration = Math.max(
    totalDuration(),
    settings.fps * 10,
    ...moveGhosts.map((g) => g.startFrame + g.durationFrames),
  );
  const width = duration * pxPerFrame + 200;

  // Before the first measurement the scroller has no width; assume a screenful
  // so the clips on screen at startup are not left blank until the first scroll.
  const visibleFrom = view.left - OVERSCAN_PX;
  const visibleTo = view.left + (view.width || 1400) + OVERSCAN_PX;
  const visibleClipsByTrack = useMemo(() => {
    const byTrack = new Map<string, TimelineClip[]>();
    for (const clip of displayClips) {
      const left = clip.startFrame * pxPerFrame;
      const width = Math.max(12, clip.durationFrames * pxPerFrame);
      if (clip.id !== drag?.clipId && (left >= visibleTo || left + width <= visibleFrom)) continue;
      const row = byTrack.get(clip.trackId) || [];
      row.push(clip);
      byTrack.set(clip.trackId, row);
    }
    return byTrack;
  }, [displayClips, drag?.clipId, pxPerFrame, visibleFrom, visibleTo]);

  /**
   * Every place two clips meet on a track, with the frame they meet at. These
   * are the only spots a transition can go, and they are what a drag snaps to.
   */
  const cuts = useMemo(() => {
    const out: Array<{ trackId: string; frame: number; from: TimelineClip; to: TimelineClip }> = [];
    for (const track of tracks) {
      const onTrack = clips
        .filter((c) => {
          if (c.trackId !== track.id) return false;
          return (
            c.kind === 'video' ||
            c.kind === 'compound' ||
            c.kind === 'image' ||
            c.kind === 'audio'
          );
        })
        .sort((a, b) => a.startFrame - b.startFrame);
      for (let i = 0; i < onTrack.length - 1; i++) {
        const from = onTrack[i];
        const to = onTrack[i + 1];
        const end = from.startFrame + from.durationFrames;
        // Butt joins, plus near-joins (small gaps) so a drop can still land —
        // addTransition closes the gap when it carves handles.
        const gap = to.startFrame - end;
        const pictureJoin =
          from.kind !== 'audio' &&
          to.kind !== 'audio' &&
          from.kind !== 'text' &&
          to.kind !== 'text';
        // Butt joins, near-joins, and (picture/section) any gap magnet would close.
        // A few frames of overlap (a section dragged in slightly long) still
        // counts: addTransition trims the incoming head flush.
        if (
          Math.abs(gap) <= 1 ||
          (gap < 0 && -gap <= Math.min(12, from.durationFrames / 2, to.durationFrames / 2)) ||
          (gap > 0 && gap <= Math.max(12, Math.round(settings.fps * 2))) ||
          (pictureJoin && gap > 0 && magnet)
        ) {
          out.push({ trackId: track.id, frame: end, from, to });
        }
      }
    }
    return out;
  }, [clips, tracks, settings.fps, magnet]);

  /**
   * The cut nearest a screen x on one track, if the pointer is close enough to
   * mean it. Dropping has to be forgiving: at low zoom a cut is a couple of
   * pixels wide, so the grab radius is in pixels rather than frames.
   */
  const nearestCut = React.useCallback(
    (trackId: string, clientX: number) => {
      const el = scrollRef.current;
      if (!el) return null;
      const x = clientX - el.getBoundingClientRect().left + el.scrollLeft;
      const frame = x / pxPerFrame;
      let best: (typeof cuts)[number] | null = null;
      let bestPx = Infinity;
      for (const cut of cuts) {
        if (cut.trackId !== trackId) continue;
        const px = Math.abs(cut.frame - frame) * pxPerFrame;
        if (px < bestPx) {
          bestPx = px;
          best = cut;
        }
      }
      return best && bestPx <= 72 ? best : null;
    },
    [cuts, pxPerFrame],
  );

  /** Transitions on one track, paired with the cut they sit on. */
  const trackTransitions = React.useCallback(
    (trackId: string) =>
      transitions
        .map((t) => {
          const cut = cuts.find(
            (c) => c.trackId === trackId && c.from.id === t.fromClipId && c.to.id === t.toClipId,
          );
          return cut ? { t, cut: cut.frame } : null;
        })
        .filter((x): x is { t: Transition; cut: number } => x !== null),
    [transitions, cuts],
  );

  /** Shared transition DnD: works on the track lane AND on clips (section bars sit on top). */
  const applyTransitionDragOver = React.useCallback(
    (trackId: string, e: React.DragEvent) => {
      const pending = peekPendingTransitionDrag();
      const isTransition =
        e.dataTransfer.types.includes(TRANSITION_DND_TYPE) || !!pending;
      if (!isTransition) return false;
      e.preventDefault();
      e.stopPropagation();
      e.dataTransfer.dropEffect = 'copy';
      const near = nearestCut(trackId, e.clientX);
      const domain: TransitionDomain =
        pending?.domain ||
        (e.dataTransfer.types.includes(TRANSITION_DOMAIN_DND_TYPE) ? 'video' : 'video');
      const kind = pending?.kind;
      if (!near || !kind) {
        setDropPreview(null);
        return true;
      }
      const cutIsAudio = near.from.kind === 'audio' && near.to.kind === 'audio';
      const cutIsPicture =
        near.from.kind !== 'audio' &&
        near.to.kind !== 'audio' &&
        near.from.kind !== 'text' &&
        near.to.kind !== 'text';
      if (domain === 'audio' ? !cutIsAudio : !cutIsPicture) {
        setDropPreview(null);
        return true;
      }
      let cap = maxTransitionFrames(near.from, near.to, assets, sequences);
      if (cap < MIN_TRANSITION_FRAMES) {
        const bodyHalf = Math.floor(
          Math.min(near.from.durationFrames, near.to.durationFrames) / 2,
        );
        const wantedHalf = Math.floor(
          Math.min(DEFAULT_TRANSITION_FRAMES, Math.round(settings.fps)) / 2,
        );
        const half = Math.min(
          wantedHalf,
          Math.max(Math.floor(MIN_TRANSITION_FRAMES / 2), bodyHalf - 1),
        );
        cap = Math.max(cap, half * 2);
      }
      const durationFrames = Math.max(
        MIN_TRANSITION_FRAMES,
        Math.min(DEFAULT_TRANSITION_FRAMES, Math.round(settings.fps), cap),
      );
      setDropPreview({
        key: `${near.from.id}>${near.to.id}`,
        trackId,
        frame: near.frame,
        durationFrames,
        kind,
      });
      return true;
    },
    [nearestCut, assets, sequences, settings.fps],
  );

  const applyTransitionDrop = React.useCallback(
    (trackId: string, e: React.DragEvent) => {
      const pending = takePendingTransitionDrag();
      const raw =
        e.dataTransfer.getData(TRANSITION_DND_TYPE) ||
        e.dataTransfer.getData('text/plain') ||
        '';
      let kind = (pending?.kind || raw) as TransitionKind | '';
      let domain: TransitionDomain = pending?.domain || 'video';
      const domainData = e.dataTransfer.getData(TRANSITION_DOMAIN_DND_TYPE);
      if (domainData === 'audio' || domainData === 'video') domain = domainData;
      if (raw.startsWith('audio:')) {
        domain = 'audio';
        kind = raw.slice(6) as TransitionKind;
      } else if (raw.startsWith('video:')) {
        domain = 'video';
        kind = raw.slice(6) as TransitionKind;
      }
      setDropPreview(null);
      if (!kind) return false;
      e.preventDefault();
      e.stopPropagation();
      const near = nearestCut(trackId, e.clientX);
      if (!near) {
        toast(
          domain === 'audio'
            ? 'Drop on the join between two audio clips.'
            : 'Drop on the join between two video or section clips.',
          'info',
        );
        return true;
      }
      const cutIsAudio = near.from.kind === 'audio' && near.to.kind === 'audio';
      const cutIsPicture =
        near.from.kind !== 'audio' &&
        near.to.kind !== 'audio' &&
        near.from.kind !== 'text' &&
        near.to.kind !== 'text';
      if (domain === 'audio' && !cutIsAudio) {
        toast('Audio transitions go on audio-track joins.', 'info');
        return true;
      }
      if (domain === 'video' && !cutIsPicture) {
        toast('Video transitions go on video or section joins.', 'info');
        return true;
      }
      const ok = addTransition(near.from.id, near.to.id, kind);
      if (ok === false) {
        toast('Need a bit more clip length to fit a transition there.', 'info');
      }
      return true;
    },
    [nearestCut, addTransition],
  );

  const selected = clips.find((c) => c.id === selectedClipId);

  /**
   * Silence trim runs ffmpeg over the source, so it is async and can take a
   * few seconds on a long recording - the button disables itself for the
   * duration rather than letting a second pass start on a clip the first one
   * is already rewriting.
   */
  const [trimmingSilence, setTrimmingSilence] = useState(false);
  const trimSilenceIds = useMemo(() => {
    const ids = selectedClipIds.length ? selectedClipIds : selected?.id ? [selected.id] : [];
    return ids.filter((id) => {
      const clip = clips.find((c) => c.id === id);
      return clip && (clip.kind === 'audio' || clip.kind === 'video');
    });
  }, [selectedClipIds, selected, clips]);
  const canTrimSilence = trimSilenceIds.length > 0;

  const [normalizing, setNormalizing] = useState(false);

  /** Match clip loudness. Undefined ids levels every clip with sound. */
  const runNormalize = async (ids?: string[]) => {
    if (normalizing) return;
    setNormalizing(true);
    try {
      const result = await normalizeClips(ids);
      toast(result.ok
          ? `Normalized ${result.adjusted} clip${result.adjusted === 1 ? '' : 's'} to the voice level target.`
          : `Could not normalize: ${result.error}`, result.ok ? 'info' : 'error');
    } finally {
      setNormalizing(false);
    }
  };

  const trimSilenceOnIds = async (clipIds: string[]) => {
    const ids = [...new Set(clipIds)].filter((id) => {
      const clip = useProjectStore.getState().clips.find((c) => c.id === id);
      return clip && (clip.kind === 'audio' || clip.kind === 'video');
    });
    if (!ids.length || trimmingSilence) return;
    setTrimmingSilence(true);
    try {
      const result = await trimSilenceOnClips(ids, getTrimSilenceSettings());
      const clipWord = (result.clips || ids.length) === 1 ? 'clip' : 'clips';
      toast(result.ok
          ? `Trimmed silence on ${result.clips} ${clipWord} - ${result.pieces} take${result.pieces === 1 ? '' : 's'}, ${result.removedSeconds}s of dead air removed.`
          : `Could not trim silence: ${result.error}`, result.ok ? 'info' : 'error');
    } finally {
      setTrimmingSilence(false);
    }
  };

  const trimSilenceOnSelected = async () => {
    await trimSilenceOnIds(trimSilenceIds);
  };

  const linkedIds = useMemo(() => {
    if (!selected || !relink) return new Set<string>();
    return idsInMoveGroup(selected, clips, relink);
  }, [selected, clips, relink]);

  /**
   * Zooming out past "the whole timeline fits" just adds dead space, so fit is
   * the floor. Measured from the live viewport, not a constant, so it stays
   * right as the window resizes.
   */
  const fitZoom = React.useCallback(() => {
    const el = scrollRef.current;
    if (!el) return 0.0008;
    const usable = el.clientWidth - 40;
    if (usable <= 0 || duration <= 0) return 0.0008;
    return Math.max(0.0008, usable / duration / PX_PER_FRAME_BASE);
  }, [duration]);

  const pxPerSecond = pxPerFrame * settings.fps;
  const tickStep = pickTickStep(pxPerSecond);
  const marks = useMemo(() => {
    const items: Array<{ frame: number; label: string }> = [];
    const totalSeconds = duration / settings.fps;
    // Guard against pathological tick counts while the zoom is animating.
    const count = Math.min(2000, Math.floor(totalSeconds / tickStep) + 1);
    for (let i = 0; i <= count; i++) {
      const seconds = i * tickStep;
      items.push({
        frame: seconds * settings.fps,
        label: formatRulerTime(seconds, tickStep),
      });
    }
    return items;
  }, [duration, settings.fps, tickStep]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    let pendingFactor = 1;
    let zoomRaf = 0;
    const flushZoom = () => {
      zoomRaf = 0;
      const factor = pendingFactor;
      pendingFactor = 1;
      const before = useProjectStore.getState().zoom;
      const after = Math.min(40, Math.max(fitZoom(), before * factor));
      if (after === before) return;
      // The zoom effect below re-centres on the playhead, like every other zoom.
      setZoom(after);
    };
    const onWheel = (e: WheelEvent) => {
      const zoomGesture = e.ctrlKey || e.metaKey;

      // Ctrl (or Cmd) + wheel zooms, including while a take is playing.
      // Chromium page-zoom is blocked in App so Remotion's shared audio tags
      // are not remounted; timeline scale itself does not touch the player.
      // A plain wheel is left alone - no preventDefault - so it scrolls
      // tracks vertically. Horizontal panning is middle-mouse drag.
      if (!zoomGesture) return;
      e.preventDefault();

      // Exponential in the wheel delta, so zoom feels the same at every scale and
      // a hard flick crosses orders of magnitude instead of crawling by 12%.
      // deltaMode 1 is lines, 2 is pages - normalise both to pixels first.
      const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1;
      const delta = e.deltaY * unit;
      pendingFactor *= Math.exp(-delta * 0.0035);
      if (zoomRaf) return;
      zoomRaf = requestAnimationFrame(flushZoom);
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => {
      el.removeEventListener('wheel', onWheel);
      if (zoomRaf) cancelAnimationFrame(zoomRaf);
    };
  }, [setZoom, fitZoom]);

  /**
   * Every zoom - buttons, slider, Ctrl+wheel, shortcuts - keeps the playhead
   * in the middle of the view. Layout effect, so the new width and the new
   * scroll land in the same frame with no jump. Fit is the one exception: it
   * shows everything from the start.
   */
  const lastZoomRef = useRef(zoom);
  const fitPendingRef = useRef(false);
  // Switching section, timeline or project restores its playhead and zoom;
  // put that playhead in view so it is obvious where the work was left.
  const viewRestoreToken = useProjectStore((s) => s.viewRestoreToken);
  React.useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const s = useProjectStore.getState();
    el.scrollLeft = Math.max(0, s.playhead * PX_PER_FRAME_BASE * s.zoom - el.clientWidth / 2);
  }, [viewRestoreToken]);
  React.useLayoutEffect(() => {
    if (lastZoomRef.current === zoom) return;
    lastZoomRef.current = zoom;
    if (fitPendingRef.current) {
      fitPendingRef.current = false;
      return;
    }
    const el = scrollRef.current;
    if (!el) return;
    const head = useProjectStore.getState().playhead * PX_PER_FRAME_BASE * zoom;
    el.scrollLeft = Math.max(0, head - el.clientWidth / 2);
  }, [zoom]);

  /** Fit the whole timeline in the viewport. */
  const zoomToFit = React.useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const usable = el.clientWidth - 40;
    if (usable <= 0 || duration <= 0) return;
    const next = usable / duration / PX_PER_FRAME_BASE;
    // Only a real change reaches the zoom effect; a stale flag would eat the next zoom.
    fitPendingRef.current = next !== useProjectStore.getState().zoom;
    setZoom(next);
    requestAnimationFrame(() => {
      if (scrollRef.current) scrollRef.current.scrollLeft = 0;
    });
  }, [duration, setZoom]);

  const bumpZoom = React.useCallback(
    (next: number) => {
      setZoom(next);
    },
    [setZoom],
  );

  useEffect(() => {
    const handler = () => zoomToFit();
    window.addEventListener('cuetwin:zoom-to-fit', handler);
    return () => window.removeEventListener('cuetwin:zoom-to-fit', handler);
  }, [zoomToFit]);

  useEffect(() => {
    const onReveal = (event: Event) => {
      const id = String((event as CustomEvent<string>).detail || '');
      if (!id) return;
      const node = scrollRef.current?.querySelector<HTMLElement>(`[data-clip-id="${id}"]`);
      node?.scrollIntoView({ block: 'nearest', inline: 'center' });
    };
    window.addEventListener(REVEAL_CLIP_EVENT, onReveal);
    return () => window.removeEventListener(REVEAL_CLIP_EVENT, onReveal);
  }, []);

  const frameFromClientX = (clientX: number) => {
    const el = scrollRef.current;
    if (!el) return 0;
    const rect = el.getBoundingClientRect();
    const x = clientX - rect.left + el.scrollLeft;
    return Math.max(0, Math.round(x / pxPerFrame));
  };

  /**
   * Pull a scrubbed frame onto the nearest cut - the start or end of any clip,
   * on any track, so the playhead lands on the edit you are aiming at instead
   * of a frame beside it. Shares the magnet toggle with clip dragging, and
   * Alt bypasses it for the times you genuinely want the in-between frame.
   */
  const playheadSnapPoints = useMemo(() => {
    const starts = new Set(clips.map((c) => c.startFrame));
    return [0, ...clips.flatMap((c) => {
      const end = c.startFrame + c.durationFrames;
      return [c.startFrame, starts.has(end) ? end : Math.max(c.startFrame, end - 1)];
    })];
  }, [clips]);
  const snapPlayhead = React.useCallback(
    (raw: number) => {
      if (!magnet) return raw;
      const threshold = Math.max(1, PLAYHEAD_SNAP_PX / pxPerFrame);
      let best = raw;
      let bestDist = threshold + 1;
      const consider = (point: number) => {
        const dist = Math.abs(point - raw);
        if (dist <= threshold && dist < bestDist) {
          bestDist = dist;
          best = point;
        }
      };
      for (const point of playheadSnapPoints) consider(point);
      return Math.max(0, Math.round(best));
    },
    [playheadSnapPoints, magnet, pxPerFrame],
  );

  const playheadFrameFrom = (e: { clientX: number; altKey: boolean }) => {
    const raw = frameFromClientX(e.clientX);
    return e.altKey ? raw : snapPlayhead(raw);
  };

  const processPointerMove = (e: { clientX: number; clientY: number; buttons: number; altKey: boolean }) => {
    const drag = dragRef.current;
    if (drag && !(e.buttons & 1)) return;
    if (transitionDrag) {
      // Dragging either edge outward lengthens the transition. It stays
      // centred on the cut, so one edge moving by n changes the total by 2n - 
      // the shot on the other side gives up the same number of frames.
      const dx = e.clientX - transitionDrag.originX;
      const grow = (transitionDrag.side === 'start' ? -dx : dx) / pxPerFrame;
      setTransitionDuration(transitionDrag.id, transitionDrag.originDur + grow * 2);
      return;
    }
    // Playhead scrub must not win over an active clip trim/move. Trim handlers
    // set scrubbing to pause Remotion; checking scrub first stole edge-drags
    // and moved the playhead instead of resizing the clip.
    if (scrubbing && !drag) {
      updateEdgeScrollFromClientX(e.clientX);
      setPlayhead(playheadFrameFrom(e));
      return;
    }
    if (marquee) {
      setMarquee({ ...marquee, x: e.clientX, y: e.clientY });
      return;
    }
    if (!drag) return;
    updateEdgeScrollFromClientX(e.clientX);
    const dx = e.clientX - drag.originX + (scrollRef.current?.scrollLeft || 0) - drag.originScrollLeft;
    const dy = e.clientY - drag.originY;
    if (drag.mode === 'move' && !drag.armed) {
      // Click without a real drag: keep selection, leave startFrame alone.
      if (Math.hypot(dx, dy) < CLIP_MOVE_THRESHOLD_PX) return;
      commit('Move clip');
      beginClipMoveDrag();
      setDrag({ ...drag, armed: true });
    }
    const dFrames = Math.round(dx / pxPerFrame);
        if (drag.mode === 'move') {
      // Live minify-safe markers for ship verify:
if (scrollRef.current && !scrollRef.current.dataset.trackDragAcross) {
        scrollRef.current.dataset.trackDragAcross = '__track_drag_across__';
        scrollRef.current.dataset.trackDragRules = 'Nothing goes below V1|Nothing dragged above A1';
      }
      // Lane change from pointer dy (not absolute Y). Absolute Y + createStackedTrack
      // on every move while React state lagged spawned dozens of empty V rows and
      // made a one-layer nudge leap across the stack. One new edge track per gesture.
      const draggedClip = clips.find((c) => c.id === drag.clipId);
      const wantKind = !draggedClip
        ? null
        : draggedClip.kind === 'audio'
          ? 'audio'
          : draggedClip.kind === 'text'
            ? 'text'
            : 'video';
      let nextTrackId = drag.trackId;
      let nextCreated = drag.createdTrackId || clipDragCreatedTrackRef.current || undefined;
      if (wantKind && scrollRef.current) {
        const scroll = scrollRef.current;
        let cached = dragRowCacheRef.current;
        if (!cached || cached.tracks !== tracks || cached.kind !== wantKind
            || cached.scrollTop !== scroll.scrollTop || cached.clientHeight !== scroll.clientHeight) {
          const rows = [...scroll.querySelectorAll<HTMLElement>('[data-track-id]')]
            .map((el) => {
              const id = el.dataset.trackId || '';
              const t = tracks.find((x) => x.id === id);
              if (!t || t.kind !== wantKind) return null;
              const r = el.getBoundingClientRect();
              return { id, top: r.top, bottom: r.bottom, mid: (r.top + r.bottom) / 2, h: r.height };
            })
            .filter(Boolean) as Array<{ id: string; top: number; bottom: number; mid: number; h: number }>;
          cached = { tracks, kind: wantKind, scrollTop: scroll.scrollTop, clientHeight: scroll.clientHeight, rows };
          dragRowCacheRef.current = cached;
        }
        const kindRows = cached.rows;
        const ensureEdgeTrack = (): string | undefined => {
          if (wantKind !== 'video' && wantKind !== 'audio') return undefined;
          const edgeKind: 'video' | 'audio' = wantKind;
          const existing = clipDragCreatedTrackRef.current || nextCreated;
          if (existing && useProjectStore.getState().tracks.some((t) => t.id === existing && t.kind === edgeKind)) {
            clipDragCreatedTrackRef.current = existing;
            return existing;
          }
          const id = createGestureTrack(edgeKind);
          if (id) {
            clipDragCreatedTrackRef.current = id;
            nextCreated = id;
          }
          return id || undefined;
        };
        if (wantKind === 'text') {
          const hit = kindRows.find((r) => e.clientY >= r.top && e.clientY < r.bottom);
          if (hit) nextTrackId = hit.id;
        } else if (kindRows.length) {
          const foundOrigin = kindRows.findIndex((r) => r.id === drag.trackId);
          const originIdx = foundOrigin < 0 ? 0 : foundOrigin;
          const avgH =
            kindRows.reduce((sum, r) => sum + Math.max(12, r.h), 0) / kindRows.length || 36;
          // Half-row stickiness so a tiny nudge does not skip a lane.
          const steps = Math.trunc((dy + (dy < 0 ? -avgH * 0.35 : avgH * 0.35)) / avgH);
          let idx = originIdx + steps;
          if (wantKind === 'video') {
            if (idx < 0) {
              nextTrackId = ensureEdgeTrack() || kindRows[0].id;
            } else if (idx >= kindRows.length) {
              nextTrackId = kindRows[kindRows.length - 1].id;
            } else {
              nextTrackId = kindRows[idx].id;
            }
          } else {
            // audio: A1 is top; drag down past last row creates one new A track.
            if (idx < 0) {
              nextTrackId = kindRows[0].id;
            } else if (idx >= kindRows.length) {
              nextTrackId = ensureEdgeTrack() || kindRows[kindRows.length - 1].id;
            } else {
              nextTrackId = kindRows[idx].id;
            }
          }
        } else {
          nextTrackId = ensureEdgeTrack() || nextTrackId;
        }
      }
      if (nextCreated && nextCreated !== drag.createdTrackId) {
        setDrag({ ...drag, armed: true, createdTrackId: nextCreated });
      }
      moveClip(drag.clipId, drag.originStart + dFrames, nextTrackId);
    } else {
      const last = lastResizeStepRef.current;
      if (last?.clipId === drag.clipId && last.side === drag.side && last.frames === dFrames) return;
      lastResizeStepRef.current = { clipId: drag.clipId, side: drag.side, frames: dFrames };
      const dragged = clips.find((c) => c.id === drag.clipId);
      const rate = dragged?.playbackRate || 1;
      const sourceLen = dragged
        ? clipSourceLengthFrames(dragged, assets, sequences)
        : Number.POSITIVE_INFINITY;
      if (drag.side === 'start') {
        // Drag right = later in-point = shorter. Drag left = earlier in-point.
        let d = dFrames;
        const originTrim = Math.max(0, Number(drag.originTrim) || 0);
        const originOut =
          typeof drag.originOut === 'number'
            ? drag.originOut
            : drag.originStart + drag.originDur;
        const still =
          dragged?.kind === 'image' ||
          dragged?.kind === 'text' ||
          !Number.isFinite(sourceLen);
        if (!still) {
          d = Math.max(d, -Math.floor(originTrim / rate));
        }
        d = Math.min(d, drag.originDur - 1);
        const onTrack = clips
          .filter((c) => c.trackId === drag.trackId && c.id !== drag.clipId)
          .sort((a, b) => a.startFrame - b.startFrame || a.id.localeCompare(b.id));
        const prev = [...onTrack]
          .reverse()
          .find((c) => c.startFrame + c.durationFrames <= drag.originStart + 0.5);
        const prevEnd = prev ? prev.startFrame + prev.durationFrames : 0;
        const trimRoom = still ? Number.POSITIVE_INFINITY : Math.floor(originTrim / rate);
        const rowKind = tracks.find((t) => t.id === drag.trackId)?.kind;
        const magnetVideoRow = trackMagnet(magnet, tracks, drag.trackId) && rowKind === 'video';
        // The first clip at 0:00 abuts the start of the timeline: with no
        // room to its left, a left-edge drag reveals its head and grows it
        // right, the same as a clip joined to a neighbour.
        const abutting = prev ? drag.originStart <= prevEnd + 0.5 : drag.originStart <= 0.5;

        // Connected left-expand: keep the cut, reveal head, grow the out-point
        // right so the clip stays joined. Magnet ripples later clips; without
        // magnet, spill to a new V row instead of overlapping the next clip.
        if (d < 0 && abutting && rowKind === 'video') {
          let grow = -d;
          if (!still) grow = Math.min(grow, Math.max(0, trimRoom));
          if (Number.isFinite(sourceLen) && !still) {
            const nextTrimProbe = Math.max(0, originTrim - Math.round(grow * rate));
            const maxDur = Math.max(1, Math.floor((sourceLen - nextTrimProbe) / rate));
            grow = Math.min(grow, Math.max(0, maxDur - drag.originDur));
          }
          const nextStart = drag.originStart;
          const nextDur = drag.originDur + grow;
          const nextTrim = still ? originTrim : Math.max(0, originTrim - Math.round(grow * rate));
          const nextOut = nextStart + nextDur;
          const after = onTrack.find((c) => c.startFrame >= drag.originStart + drag.originDur - 0.5);
          if (!magnetVideoRow && after && nextOut > after.startFrame) {
            let spillId = drag.spillTrackId || clipDragCreatedTrackRef.current || undefined;
            if (!spillId) {
              spillId = createGestureTrack('video') || undefined;
              if (spillId) {
                clipDragCreatedTrackRef.current = spillId;
                setDrag({ ...drag, spillTrackId: spillId });
              }
            }
            resizeClip(drag.clipId, nextDur, nextStart, nextTrim);
            if (spillId) updateClip(drag.clipId, { trackId: spillId });
          } else {
            resizeClip(drag.clipId, nextDur, nextStart, nextTrim);
          }
        } else {
          const sourceMin = drag.originStart - trimRoom;
          const abutMin = magnetVideoRow ? sourceMin : Math.max(prevEnd, sourceMin);
          const minStart = still ? (magnetVideoRow ? 0 : prevEnd) : abutMin;
          d = Math.max(d, minStart - drag.originStart);
          d = Math.max(d, -drag.originStart);
          const nextStart = drag.originStart + d;
          const nextDur = Math.max(1, originOut - nextStart);
          const nextTrim = still ? originTrim : Math.max(0, originTrim + Math.round(d * rate));
          resizeClip(drag.clipId, nextDur, nextStart, nextTrim);
        }
      } else {
        let d = dFrames;
        d = Math.max(d, 1 - drag.originDur);
        if (Number.isFinite(sourceLen)) {
          const maxDur = Math.max(1, Math.floor((sourceLen - drag.originTrim) / rate));
          d = Math.min(d, maxDur - drag.originDur);
        }
        resizeClip(drag.clipId, drag.originDur + d);
      }
      const live = useProjectStore.getState().clips.find((c) => c.id === drag.clipId);
      if (live && drag.side) {
        setPlayhead(clipPreviewFrameForTrim(live.startFrame, live.durationFrames, drag.side));
      }
    }
  };
  processDragMoveRef.current = processPointerMove;

  const onPointerMove = (e: React.PointerEvent) => {
    const drag = dragRef.current;
    const point = { clientX: e.clientX, clientY: e.clientY, buttons: e.buttons, altKey: e.altKey };
    // Only the first clip move needs an immediate update to arm the gesture.
    // Scrubbing and marquee moves must share the frame limiter too; otherwise
    // high-rate pointers can re-render the whole preview hundreds of times/sec.
    if (drag && !drag.armed) {
      processPointerMove(point);
      return;
    }
    pendingDragMoveRef.current = point;
    if (dragMoveRafRef.current !== null) return;
    const tick = () => {
      dragMoveRafRef.current = null;
      const latest = pendingDragMoveRef.current;
      pendingDragMoveRef.current = null;
      if (latest) processDragMoveRef.current(latest);
    };
    dragMoveRafRef.current = requestAnimationFrame(tick);
  };

  /** Hit-test the rubber band against the rendered clips. */
  const commitMarquee = (m: NonNullable<typeof marquee>) => {
    const left = Math.min(m.startX, m.x);
    const right = Math.max(m.startX, m.x);
    const top = Math.min(m.startY, m.y);
    const bottom = Math.max(m.startY, m.y);

    // A click, not a drag - select a between-clip gap, or clear selection.
    if (right - left < 4 && bottom - top < 4) {
      const gap = pendingGapRef.current;
      pendingGapRef.current = null;
      if (gap) {
        setSelectedClips([]);
        setSelectedGap(gap);
        return false;
      }
      setSelectedGap(null);
      const ae = document.activeElement as HTMLElement | null;
      const editingAudioScript =
        !!ae &&
        (ae.matches('textarea.voice-clone-script') ||
          !!ae.closest?.('.ai-panel textarea, .voice-clone textarea, .voice-clone-script'));
      if (!m.additive && !editingAudioScript) setSelectedClips([]);
      return false;
    }

    pendingGapRef.current = null;
    setSelectedGap(null);

    const hits: string[] = [];
    const nodes = scrollRef.current?.querySelectorAll<HTMLElement>('[data-clip-id]') || [];
    nodes.forEach((node) => {
      const r = node.getBoundingClientRect();
      const intersects = r.left < right && r.right > left && r.top < bottom && r.bottom > top;
      if (intersects && node.dataset.clipId) hits.push(node.dataset.clipId);
    });

    const next = m.additive ? Array.from(new Set([...selectedClipIds, ...hits])) : hits;
    setSelectedClips(next);
    return true;
  };

  const endDrag = () => {
    if (dragMoveRafRef.current !== null) cancelAnimationFrame(dragMoveRafRef.current);
    dragMoveRafRef.current = null;
    const lastPoint = pendingDragMoveRef.current;
    pendingDragMoveRef.current = null;
    if (lastPoint) processPointerMove(lastPoint);
    const drag = dragRef.current;
    endGesture();
    lastResizeStepRef.current = null;
    dragRowCacheRef.current = null;
    if (transitionDrag) {
      setTransitionDrag(null);
      return;
    }
    if (scrubbing) {
      setScrubbing(false);
      setScrubbingFlag(false);
      stopEdgeScroll();
      suppressClickRef.current = true;
      if (!drag && !marquee) return;
    }
    if (marquee) {
      commitMarquee(marquee);
      // Always swallow the trailing click - even a zero-size marquee (clear
      // selection) must not fall through and seek the playhead.
      suppressClickRef.current = true;
      setMarquee(null);
      return;
    }
    // Fast click: pointerup can land before React commits the marquee state.
    // The gap hit is already on the ref from pointerdown.
    const gap = pendingGapRef.current;
    pendingGapRef.current = null;
    if (gap) {
      setSelectedClips([]);
      setSelectedGap(gap);
      suppressClickRef.current = true;
    }
    if (drag?.mode === 'resize') {
      setScrubbingFlag(false);
      finishClipResize(drag.clipId, drag.side);
    }
    if (drag?.mode === 'move' && drag.armed) {
      finishClipMove(drag.clipId, drag.originStart);
    }
    releaseGestureTracks();
    clipDragCreatedTrackRef.current = null;
    setDrag(null);
  };

  return (
    <section className="timeline-shell">
      <div className="timeline-toolbar">
        <div className="timeline-toolbar-tools">
        <div className="toolbar" data-shortcuts={shortcutRev}>
          <button
            className={`btn icon ${magnet ? 'active' : ''}`}
            onClick={toggleMagnet}
            aria-label="Magnet"
            aria-pressed={magnet}
            title="Magnet: snap the playhead and clip edges to cuts - hold Alt to bypass (Ctrl+Shift+M)"
          >
            <MagnetIcon />
          </button>
          <button
            className={`btn icon ${relink ? 'active' : ''}`}
            onClick={toggleRelink}
            aria-label="Relink"
            aria-pressed={relink}
            title="Relink: moving video shifts linked audio; audio moves on its own (Ctrl+Shift+L)"
          >
            <RelinkIcon />
          </button>
          <button
            className="btn icon"
            onClick={splitClipAtPlayhead}
            aria-label="Split at playhead"
            title={`Split at playhead (${formatShortcut('split')})`}
          >
            <SplitIcon />
          </button>
          <button
            className="btn icon"
            onClick={() => openVoiceRecorder()}
            aria-label="Record voiceover"
            title={`Record voiceover (${formatShortcut('record-voice')})`}
          >
            <MicIcon />
          </button>
          <button
            className="btn icon"
            onClick={trimSilenceOnSelected}
            disabled={!canTrimSilence || trimmingSilence}
            aria-label="Trim silence from the selected clip"
            title={
              canTrimSilence
                ? trimSilenceIds.length > 1
                  ? `Trim silence on ${trimSilenceIds.length} selected clips and close the gaps`
                  : 'Trim silence: cut dead air, leftover hiss, and clicks, then close the gap'
                : 'Select audio or video clips to trim silence'
            }
          >
            <TrimSilenceIcon />
          </button>
          <button
            className="btn icon"
            onClick={() => runNormalize(loudnessMatchClipIds(selectedClipIds))}
            disabled={normalizing}
            aria-label="Normalize audio levels"
            title={
              selectedClipIds.length
                ? 'Bring selected audio to the Audio-tab voice level'
                : 'Bring every clip with sound to the Audio-tab voice level'
            }
          >
            <NormalizeIcon />
          </button>
          <button
            className="btn icon danger"
            onClick={() => deleteSelected()}
            aria-label="Delete selected"
            title="Delete selected (Del)"
          >
            <TrashIcon />
          </button>
          <button
            className="btn icon danger"
            onClick={() => deleteSelected(true)}
            aria-label="Ripple delete selected"
            title="Ripple delete selected (Shift+Del)"
          >
            <RippleDeleteIcon />
          </button>
          {selected && (
            <button className="btn icon" onClick={() => closeGapsOnTrack(selected.trackId)} aria-label="Close gaps on this track" title="Close gaps on this track">
              <CloseGapsIcon />
            </button>
          )}
        </div>
        <div className="toolbar">
          <span className="timecode" title="Scroll to move between tracks - Ctrl+scroll to zoom - Middle-drag to pan">
            Ctrl+scroll = zoom
          </span>
          <button
            className="btn"
            onClick={() => bumpZoom(Math.max(fitZoom(), zoom / 1.6))}
            disabled={zoom <= fitZoom() * 1.001}
            title="Zoom out (Ctrl+-)"
          >
 
          </button>
          {/* Log scale: the usable range spans ~4 orders of magnitude, so a
              linear slider would spend most of its travel on the top octave. */}
          <input
            className="zoom-slider"
            type="range"
            min={Math.log(fitZoom())}
            max={Math.log(40)}
            step="any"
            value={Math.log(Math.min(40, Math.max(fitZoom(), zoom)))}
            onWheel={(e) => {
              e.preventDefault();
              e.stopPropagation();
            }}
            onChange={(e) => setZoom(Math.exp(Number(e.target.value)))}
            title="Timeline zoom"
            aria-label="Timeline zoom"
          />
          <button className="btn" onClick={() => bumpZoom(zoom * 1.6)} title="Zoom in (Ctrl+=)">
            +
          </button>
          <span className="timecode" title={`${(pxPerFrame * settings.fps).toFixed(1)} px/second`}>
            {zoom >= 1 ? `${zoom.toFixed(1)}x` : `1/${(1 / zoom).toFixed(0)}x`}
          </span>
          <button className="btn" onClick={zoomToFit} title="Fit the whole timeline on screen (Shift+Z)">
            Fit
          </button>
        </div>
        </div>
        <div className="timeline-toolbar-tabs">
          <div className="sequence-tabs" role="tablist" aria-label="Timelines">
            {timelineTabs.map((seq) => (
              <button
                key={seq.id}
                role="tab"
                aria-selected={seq.id === sectionNav.mainId}
                draggable={timelineTabs.length > 1 && renamingSequenceId !== seq.id}
                className={`sequence-tab ${seq.id === sectionNav.mainId ? 'active' : ''} ${renamingSequenceId === seq.id ? 'renaming' : ''}${tabDragId === seq.id ? ' is-dragging' : ''}${tabInsert?.kind === 'timeline' && tabInsert.id === seq.id ? ` drop-${tabInsert.side}` : ''}${timelineTabs.length > 1 && renamingSequenceId !== seq.id ? ' reorderable' : ''}`}
                onDragStart={(e) => {
                  if (timelineTabs.length < 2 || renamingSequenceId === seq.id) {
                    e.preventDefault();
                    return;
                  }
                  if ((e.target as HTMLElement).closest('.sequence-tab-close, .sequence-tab-rename')) {
                    e.preventDefault();
                    return;
                  }
                  skipTabClickRef.current = true;
                  beginProjectTabDrag(seq.id);
                  setTabDragId(seq.id);
                  setTabInsert(null);
                  e.dataTransfer.setData(SEQUENCE_TAB_MIME, seq.id);
                  e.dataTransfer.effectAllowed = 'move';
                }}
                onDragOver={(e) => {
                  const fromId = peekProjectTabDragId();
                  if (!fromId || timelineTabs.length < 2) return;
                  if (!Array.from(e.dataTransfer.types || []).includes(SEQUENCE_TAB_MIME) && fromId === tabDragId) {
                    /* ok */
                  }
                  e.preventDefault();
                  e.dataTransfer.dropEffect = 'move';
                  if (fromId === seq.id) {
                    setTabInsert(null);
                    return;
                  }
                  const side = insertSideFromClientX(e.clientX, e.currentTarget.getBoundingClientRect());
                  setTabInsert((prev) =>
                    prev?.id === seq.id && prev.side === side && prev.kind === 'timeline'
                      ? prev
                      : { id: seq.id, side, kind: 'timeline' },
                  );
                }}
                onDragLeave={(e) => {
                  if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
                  setTabInsert((cur) => (cur?.id === seq.id && cur.kind === 'timeline' ? null : cur));
                }}
                onDrop={(e) => {
                  const fromId = peekProjectTabDragId() || e.dataTransfer.getData(SEQUENCE_TAB_MIME);
                  if (!fromId || timelineTabs.length < 2) return;
                  e.preventDefault();
                  e.stopPropagation();
                  const side =
                    tabInsert?.kind === 'timeline' && tabInsert.id === seq.id
                      ? tabInsert.side
                      : insertSideFromClientX(e.clientX, e.currentTarget.getBoundingClientRect());
                  setTabInsert(null);
                  setTabDragId(null);
                  endProjectTabDrag();
                  if (fromId !== seq.id) reorderTimelineTabs(fromId, seq.id, side);
                }}
                onClick={() => {
                  if (renamingSequenceId === seq.id) return;
                  if (skipTabClickRef.current) return;
                  setRenamingSequenceId(null);
                  switchSequence(seq.id);
                }}
                onDoubleClick={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  setRenamingSequenceId(seq.id);
                  setRenamingSequenceDraft(seq.name);
                  requestAnimationFrame(() => renameInputRef.current?.select());
                }}
                title={`Timeline: ${seq.name} - double-click to rename`}
              >
                {renamingSequenceId === seq.id ? (
                  <input
                    ref={renameInputRef}
                    className="sequence-tab-rename"
                    value={renamingSequenceDraft}
                    size={Math.max(seq.name.length, renamingSequenceDraft.length, 4)}
                    aria-label="Rename timeline"
                    onChange={(e) => setRenamingSequenceDraft(e.target.value)}
                    onClick={(e) => e.stopPropagation()}
                    onPointerDown={(e) => e.stopPropagation()}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        const name = renamingSequenceDraft.trim();
                        if (name) renameSequence(seq.id, name);
                        setRenamingSequenceId(null);
                      } else if (e.key === 'Escape') {
                        e.preventDefault();
                        setRenamingSequenceId(null);
                      }
                    }}
                    onBlur={() => {
                      const name = renamingSequenceDraft.trim();
                      if (name && name !== seq.name) renameSequence(seq.id, name);
                      setRenamingSequenceId(null);
                    }}
                  />
                ) : (
                  seq.name
                )}
                {timelineTabs.length > 1 && renamingSequenceId !== seq.id && (
                  <span
                    className="sequence-tab-close"
                    role="button"
                    aria-label={`Delete ${seq.name}`}
                    title="Delete this timeline (Ctrl+Z to undo)"
                    onClick={(e) => {
                      e.stopPropagation();
                      // Deleted at once: no confirmation and no Undo prompt.
                      // The delete is an ordinary undo step, so Ctrl+Z brings
                      // the timeline back and Ctrl+Y deletes it again.
                      const result = removeSequence(seq.id);
                      if (!result.ok) showNotice({ text: result.error || 'Could not delete that timeline.' });
                    }}
                  >
                    x
                  </span>
                )}
              </button>
            ))}
            <button
              className="btn icon sequence-add"
              onClick={() => addSequence()}
              aria-label="New timeline"
              title="New timeline"
            >
              <PlusIcon />
            </button>
          </div>
          <div className="section-tabs" role="tablist" aria-label="Sections in this timeline">
              {sectionTabs.map((seq) => (
                <button
                  key={seq.id}
                  role="tab"
                  aria-selected={seq.id === activeSequenceId}
                  draggable={sectionTabs.filter((t) => t.id !== sectionNav.mainId).length > 1 && seq.id !== sectionNav.mainId && renamingSequenceId !== seq.id}
                  className={`sequence-tab section-tab ${seq.id === activeSequenceId ? 'active' : ''} ${renamingSequenceId === seq.id && seq.id !== sectionNav.mainId ? 'renaming' : ''}${tabDragId === seq.id ? ' is-dragging' : ''}${tabInsert?.kind === 'section' && tabInsert.id === seq.id ? ` drop-${tabInsert.side}` : ''}${sectionTabs.filter((t) => t.id !== sectionNav.mainId).length > 1 && seq.id !== sectionNav.mainId && renamingSequenceId !== seq.id ? ' reorderable' : ''}`}
                  onDragStart={(e) => {
                    if (seq.id === sectionNav.mainId || renamingSequenceId === seq.id) {
                      e.preventDefault();
                      return;
                    }
                    if (sectionTabs.filter((t) => t.id !== sectionNav.mainId).length < 2) {
                      e.preventDefault();
                      return;
                    }
                    if ((e.target as HTMLElement).closest('.sequence-tab-rename')) {
                      e.preventDefault();
                      return;
                    }
                    skipTabClickRef.current = true;
                    beginProjectTabDrag(seq.id);
                    setTabDragId(seq.id);
                    setTabInsert(null);
                    e.dataTransfer.setData(SECTION_TAB_MIME, seq.id);
                    e.dataTransfer.effectAllowed = 'move';
                  }}
                  onDragOver={(e) => {
                    const fromId = peekProjectTabDragId();
                    if (!fromId || seq.id === sectionNav.mainId) return;
                    if (sectionTabs.filter((t) => t.id !== sectionNav.mainId).length < 2) return;
                    e.preventDefault();
                    e.dataTransfer.dropEffect = 'move';
                    if (fromId === seq.id) {
                      setTabInsert(null);
                      return;
                    }
                    const side = insertSideFromClientX(e.clientX, e.currentTarget.getBoundingClientRect());
                    setTabInsert((prev) =>
                      prev?.id === seq.id && prev.side === side && prev.kind === 'section'
                        ? prev
                        : { id: seq.id, side, kind: 'section' },
                    );
                  }}
                  onDragLeave={(e) => {
                    if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
                    setTabInsert((cur) => (cur?.id === seq.id && cur.kind === 'section' ? null : cur));
                  }}
                  onDrop={(e) => {
                    const fromId = peekProjectTabDragId() || e.dataTransfer.getData(SECTION_TAB_MIME);
                    if (!fromId || seq.id === sectionNav.mainId) return;
                    e.preventDefault();
                    e.stopPropagation();
                    const side =
                      tabInsert?.kind === 'section' && tabInsert.id === seq.id
                        ? tabInsert.side
                        : insertSideFromClientX(e.clientX, e.currentTarget.getBoundingClientRect());
                    setTabInsert(null);
                    setTabDragId(null);
                    endProjectTabDrag();
                    if (fromId !== seq.id) reorderSectionTabs(fromId, seq.id, side);
                  }}
                  onContextMenu={(e) => {
                    if (seq.id === sectionNav.mainId) return;
                    if (renamingSequenceId === seq.id) return;
                    e.preventDefault();
                    e.stopPropagation();
                    setMenu({ kind: 'section', x: e.clientX, y: e.clientY, sequenceId: seq.id });
                  }}
                  onClick={() => {
                    if (renamingSequenceId === seq.id) return;
                    if (skipTabClickRef.current) return;
                    setRenamingSequenceId(null);
                    switchSequence(seq.id);
                  }}
                  onDoubleClick={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    if (seq.id === sectionNav.mainId) return;
                    setRenamingSequenceId(seq.id);
                    setRenamingSequenceDraft(seq.name);
                    requestAnimationFrame(() => renameInputRef.current?.select());
                  }}
                  title={
                    seq.id === sectionNav.mainId
                      ? 'Main - timeline with section blocks'
                      : `Section: ${seq.name} - double-click to rename, right-click for options`
                  }
                >
                  {/* The main timeline also sits in the row above as its own tab,
                      and renaming it there set this same id - so this row used
                      to open a second box underneath, which took the focus and
                      the typing. Main is only ever renamed in its own tab. */}
                  {renamingSequenceId === seq.id && seq.id !== sectionNav.mainId ? (
                    <input
                      ref={renameInputRef}
                      className="sequence-tab-rename"
                      value={renamingSequenceDraft}
                      size={Math.max(seq.name.length, renamingSequenceDraft.length, 4)}
                      aria-label="Rename section"
                      onChange={(e) => setRenamingSequenceDraft(e.target.value)}
                      onClick={(e) => e.stopPropagation()}
                      onPointerDown={(e) => e.stopPropagation()}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          const name = renamingSequenceDraft.trim();
                          if (name) renameSequence(seq.id, name);
                          setRenamingSequenceId(null);
                        } else if (e.key === 'Escape') {
                          e.preventDefault();
                          setRenamingSequenceId(null);
                        }
                      }}
                      onBlur={() => {
                        const name = renamingSequenceDraft.trim();
                        if (name && name !== seq.name) renameSequence(seq.id, name);
                        setRenamingSequenceId(null);
                      }}
                    />
                  ) : (
                    seq.name
                  )}
                </button>
              ))}
              <button
                className="btn icon sequence-add"
                type="button"
                onClick={() => {
                  const id = createEmptySection();
                  if (!id) {
                    showNotice({ text: 'Could not create a section.' });
                    return;
                  }
                  showNotice({ text: 'Created a new section.' });
                }}
                aria-label="New section"
                title="New section"
              >
                <PlusIcon />
              </button>
            </div>
          {notice && (
            <div className="timeline-notice" role="status">
              <span>{notice.text}</span>
              {notice.actionLabel && (
                <button
                  type="button"
                  className="timeline-notice-action"
                  onClick={notice.onAction}
                >
                  {notice.actionLabel}
                </button>
              )}
              <button
                type="button"
                className="timeline-notice-dismiss"
                aria-label="Dismiss"
                onClick={() => setNotice(null)}
              >
                x
              </button>
            </div>
          )}
        </div>
      </div>
      <div className="timeline-body" ref={bodyRef}>
        <div className="track-labels" ref={labelsRef}>
          <div className="track-time-head" style={{ height: RULER_HEIGHT + RULER_GAP_HEIGHT }}>
            <div className="track-time-head-ruler" style={{ height: RULER_HEIGHT }}>
              Time
            </div>
            <div className="track-time-head-gap" style={{ height: RULER_GAP_HEIGHT }} />
          </div>
          {tracks.map((t) => (
            <div
              key={t.id}
              className={`track-label${t.locked ? ' is-locked' : ''}${isChannelOff(t) ? ' is-channel-off' : ''}`}
              onContextMenu={(e) => {
                e.preventDefault();
                e.stopPropagation();
                setMenu({ kind: 'track', x: e.clientX, y: e.clientY, trackId: t.id });
              }}
            >
              {renamingTrackId === t.id ? (
                <input
                  className="track-name-rename"
                  value={renamingTrackDraft}
                  size={Math.max(3, renamingTrackDraft.length)}
                  aria-label={`Rename ${t.name}`}
                  autoFocus
                  onFocus={(e) => e.currentTarget.select()}
                  onChange={(e) => setRenamingTrackDraft(e.target.value)}
                  onPointerDown={(e) => e.stopPropagation()}
                  onKeyDown={(e) => {
                    e.stopPropagation();
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      if (renamingTrackDraft.trim()) renameTrack(t.id, renamingTrackDraft);
                      setRenamingTrackId(null);
                    } else if (e.key === 'Escape') {
                      e.preventDefault();
                      setRenamingTrackId(null);
                    }
                  }}
                  onBlur={() => {
                    if (renamingTrackDraft.trim() && renamingTrackDraft.trim() !== t.name) renameTrack(t.id, renamingTrackDraft);
                    setRenamingTrackId(null);
                  }}
                />
              ) : (
                <button
                  className="track-name"
                  title={`Select every clip on ${t.name} - double-click to rename`}
                  onClick={() => selectTrack(t.id)}
                  onDoubleClick={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    setRenamingTrackDraft(t.name);
                    setRenamingTrackId(t.id);
                  }}
                  type="button"
                >
                  {/* No "video"/"audio" suffix - the V/A prefix already says it,
                      and the room is better spent on the toggles. */}
                  {t.name}
                </button>
              )}
              <div className="track-flags">
                {/* Per-row magnet: overrides the global switch for this video
                    row. Force on packs even when global is off; force off keeps
                    gaps even when global is on. */}
                {t.kind === 'video' && (() => {
                  const rowOn = trackMagnet(magnet, tracks, t.id);
                  const overridden = t.magnet === true || t.magnet === false;
                  return (
                  <button
                    className={`track-flag ${rowOn ? '' : 'magnet-off'}${overridden && rowOn !== magnet ? ' magnet-override' : ''}`}
                    title={
                      rowOn
                        ? (overridden && !magnet
                            ? `Magnet on for ${t.name} (overrides timeline off) - click to turn off`
                            : `Magnet on for ${t.name} - click to keep this row's gaps`)
                        : (overridden && magnet
                            ? `Magnet off on ${t.name} (overrides timeline on) - click to pack again`
                            : `Magnet off on ${t.name} - click to pack this row`)
                    }
                    aria-label={rowOn ? `Turn magnet off for ${t.name}` : `Turn magnet on for ${t.name}`}
                    aria-pressed={rowOn}
                    onClick={() => setTrackMagnet(t.id, !rowOn)}
                    type="button"
                  >
                    <MagnetIcon size={13} />
                  </button>
                  );
                })()}
                {/* Video tracks get both: their clips carry a soundtrack of their
                    own, so muting a video track without hiding the picture is the
                    normal way to drop the original audio under a voiceover. Text
                    tracks are silent, so they only get the eye. */}
                {t.kind !== 'audio' && (
                  <button
                    className={`track-flag ${t.hidden ? 'off' : ''}`}
                    title={t.hidden ? `Show ${t.name}` : `Hide ${t.name}`}
                    aria-label={t.hidden ? `Show ${t.name}` : `Hide ${t.name}`}
                    onClick={() => toggleTrackFlag(t.id, 'hidden')}
                    type="button"
                  >
 {t.hidden ? <TrackEyeIcon off /> : <TrackEyeIcon off={false} />}
                  </button>
                )}
                {t.kind !== 'text' && (
                  <button
                    className={`track-flag ${t.muted ? 'off' : ''}`}
                    title={t.muted ? `Unmute ${t.name}` : `Mute ${t.name}`}
                    aria-label={t.muted ? `Unmute ${t.name}` : `Mute ${t.name}`}
                    onClick={() => toggleTrackFlag(t.id, 'muted')}
                    type="button"
                  >
 {t.muted ? <TrackSpeakerIcon off /> : <TrackSpeakerIcon off={false} />}
                  </button>
                )}
                <button
                  className={`track-flag ${t.locked ? 'on' : ''}`}
                  title={t.locked ? `Unlock ${t.name}` : `Lock ${t.name} against edits`}
                  aria-label={t.locked ? `Unlock ${t.name}` : `Lock ${t.name}`}
                  onClick={() => toggleTrackFlag(t.id, 'locked')}
                  type="button"
                >
 {t.locked ? <TrackLockIcon on /> : <TrackLockIcon on={false} />}
                </button>
              </div>
            </div>
          ))}
        </div>
        <div
          className={`timeline-scroll ${magnet ? 'magnet-on' : ''}`}
          ref={scrollRef}
          onPointerMove={onPointerMove}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
          onPointerDown={(e) => {
            const target = e.target as HTMLElement;
            if (target.closest('.clip')) return;
            if (target.closest('.gap-fill')) return;
            if (target.closest('.track-divider')) return;
            if (e.button !== 0) return;

            // Stop the browser turning the drag into a text selection before it
            // has even started.
            e.preventDefault();
            beginGesture();
            // Blur chat/rename fields so Space can play - preventDefault above
            // would otherwise keep focus in an INPUT.
            const ae = document.activeElement as HTMLElement | null;
            if (
              ae &&
              ae !== e.currentTarget &&
              ae.matches('input, textarea, select, [contenteditable="true"]')
            ) {
              ae.blur();
            }
            // Any timeline pointer interaction leaves media-bin preview and
            // shows the edited composition again.
            clearSelectedAssets();

            // The seconds ruler (and its playhead handle) seek. The gap under
            // the labels, and the empty track area, rubber-band a selection.
            if (target.closest('.ruler') || target.closest('.playhead-handle')) {
              pendingGapRef.current = null;
              e.currentTarget.setPointerCapture(e.pointerId);
              // Scrubbing must be on before the playhead moves. Otherwise PreviewPanel
              // treats the first frame jump as a live seek and restarts the VO buffer.
              setScrubbing(true);
              setScrubbingFlag(true);
              setPlayhead(playheadFrameFrom(e));
              return;
            }

            pendingGapRef.current = null;
            const row = target.closest('[data-track-id]') as HTMLElement | null;
            const trackId = row?.dataset.trackId;
            if (trackId) {
              const track = tracks.find((t) => t.id === trackId);
              if (track && trackShowsGapFill(track, magnet)) {
                const frame = frameFromClientX(e.clientX);
                pendingGapRef.current =
                  listTrackGaps(clips, trackId).find(
                    (g) => frame >= g.startFrame && frame < g.endFrame,
                  ) ?? null;
              }
            }

            e.currentTarget.setPointerCapture(e.pointerId);
            setMarquee({
              startX: e.clientX,
              startY: e.clientY,
              x: e.clientX,
              y: e.clientY,
              additive: e.ctrlKey || e.metaKey || e.shiftKey,
            });
          }}
          onClick={(e) => {
            if ((e.target as HTMLElement).closest('.clip')) return;
            if (suppressClickRef.current) {
              suppressClickRef.current = false;
              return;
            }
            clearSelectedAssets();
            // Empty track / lane clicks must not move the playhead - only the
            // ruler and playhead handle scrub (pointerDown above). Seeking here
            // made casual clicks jump the timeline while clearing selection.
          }}
          onDragOver={(e) => {
            const types = Array.from(e.dataTransfer.types);
            if (types.includes(TEXT_LOOK_MIME)) {
              // A title style lands at the pointer's time on a free text row.
              e.preventDefault();
              e.dataTransfer.dropEffect = 'copy';
              clearMediaDropPreview();
              return;
            }
            if (types.includes(TEMPLATE_MIME)) {
              // Templates always land on the text track, wherever the pointer is.
              e.preventDefault();
              e.dataTransfer.dropEffect = 'copy';
              clearMediaDropPreview();
              return;
            }
            if (!types.includes(ASSET_MIME) && !types.includes(ASSET_FILES_MIME)) return;
            e.preventDefault();
            const row = (e.target as HTMLElement).closest('[data-track-id]') as HTMLElement | null;
            const track = row && tracks.find((t) => t.id === row.dataset.trackId);
            const hasVideo = types.includes('application/cuetwin-asset-kind-video');
            const hasAudio = types.includes('application/cuetwin-asset-kind-audio');
            // Prefer explicit kind flags from the bin; fall back from the hovered row.
            const wantKind: 'video' | 'audio' | null = hasVideo
              ? 'video'
              : hasAudio
                ? 'audio'
                : track?.kind === 'audio'
                  ? 'audio'
                  : track?.kind === 'video'
                    ? 'video'
                    : null;
            if (!wantKind) {
              // Unknown payload over text/empty: allow video intent above the V stack.
              if (track?.kind === 'text' || !track) {
                const resolved = resolveMediaDropTrackId('video', track || undefined, e.clientY);
                e.dataTransfer.dropEffect = resolved ? 'copy' : 'none';
                if (!resolved) {
                  clearMediaDropPreview();
                  return;
                }
                let ids = mediaDragIdsRef.current.slice();
                if (!ids.length) ids = peekDragIds();
                if (ids.length) setMediaDropPreview(ids, frameFromClientX(e.clientX), resolved);
                return;
              }
              e.dataTransfer.dropEffect = 'none';
              clearMediaDropPreview();
              return;
            }
            const resolved = resolveMediaDropTrackId(wantKind, track || undefined, e.clientY);
            const ok = Boolean(resolved);
            e.dataTransfer.dropEffect = ok ? 'copy' : 'none';
            if (!ok) {
              clearMediaDropPreview();
              return;
            }
            let ids = mediaDragIdsRef.current.slice();
            if (!ids.length) ids = peekDragIds();
            if (ids.length && resolved) {
              setMediaDropPreview(ids, frameFromClientX(e.clientX), resolved);
            }
          }}
          onDragLeave={(e) => {
            const related = e.relatedTarget as Node | null;
            if (related && e.currentTarget.contains(related)) return;
            clearMediaDropPreview();
          }}
          onDrop={(e) => {
            clearMediaDropPreview();
            e.preventDefault();
            const store = useProjectStore.getState();
            const textLookId = draggedTextLook(e);
            if (textLookId) {
              endLookDrag();
              // Titles go in at the playhead - the moment on screen - wherever
              // on the timeline they were dropped, so the new words are in view
              // straight away to move, resize and type into.
              addTextFromLook(textLookId);
              return;
            }
            const templateId = e.dataTransfer.getData(TEMPLATE_MIME) || peekTemplateDragId();
            if (templateId) {
              endTemplateDrag();
              const template = getTemplates().find((t) => t.id === templateId);
              if (!template) return;
              const at = Math.max(0, frameFromClientX(e.clientX));
              store.addTemplateClips(instantiateTemplate(template, store.settings.fps), at, undefined, `Add ${template.name}`);
              return;
            }
            let ids = idsFromDragEvent(e);
            const incoming = filesFromDragEvent(e).filter((f) => !f.recording);
            const known = new Set(store.assets.map((a) => a.id));
            if (incoming.length && (!ids.length || ids.some((id) => !known.has(id)))) {
              const created = store.importCopiedAssets(incoming);
              ids = [...ids.filter((id) => known.has(id)), ...created.map((a) => a.id)];
            }
            ids = ids.filter(Boolean);
            if (!ids.length) return;
            const assetsNow = useProjectStore.getState().assets;
            const frame = frameFromClientX(e.clientX);
            const row = (e.target as HTMLElement).closest('[data-track-id]') as HTMLElement | null;
            const dropTrackId = row?.dataset.trackId;
            const dropTrack = dropTrackId ? tracks.find((t) => t.id === dropTrackId) : undefined;
            let nextFrame = frame;
            const placed: string[] = [];
            // Keep the auto-created edge track if we land on it; otherwise
            // dragend cleanup removes an unused empty one.
            for (const assetId of ids) {
              const asset = assetsNow.find((a) => a.id === assetId);
              if (!asset) continue;
              const wantKind = asset.kind === 'audio' ? 'audio' : 'video';
              const trackForAsset = resolveMediaDropTrackId(
                wantKind,
                dropTrack,
                e.clientY,
              );
              if (!trackForAsset) continue;
              const clip = addClipFromAsset(
                assetId,
                wantKind === 'audio' ? undefined : nextFrame,
                trackForAsset,
              );
              if (clip) {
                placed.push(clip.id);
                nextFrame = clip.startFrame + clip.durationFrames;
              }
            }
            if (placed.length) {
              useProjectStore.getState().setSelectedClips(placed, placed[placed.length - 1]);
            }
          }}
        >
          <div style={{ width, position: 'relative', minHeight: '100%' }}>
            <div className="timeline-timehead" style={{ width, height: RULER_HEIGHT + RULER_GAP_HEIGHT }}>
              <div
                className="ruler"
                style={{ width, height: RULER_HEIGHT }}
                title="Click to place the playhead"
              >
                {marks.map((m) => (
                  <div key={m.frame} className="ruler-mark" style={{ left: m.frame * pxPerFrame }}>
                    {m.label}
                  </div>
                ))}
              </div>
              <div
                className="ruler-gap"
                style={{ width, height: RULER_GAP_HEIGHT }}
                title="Drag to select clips"
              />
              <TimelinePlayhead pxPerFrame={pxPerFrame} fps={settings.fps} ruler />
            </div>
            <div className="tracks" style={{ width }}>
              <TimelinePlayhead pxPerFrame={pxPerFrame} fps={settings.fps} />
              {magnet && snapGuideFrame != null ? (
                <div
                  className="snap-guide"
                  style={{ left: snapGuideFrame * pxPerFrame }}
                  title="Snapped join"
                />
              ) : null}
              {tracks.map((track) => (
                <div
                  key={track.id}
                  className={`track-row${isChannelOff(track) ? ' is-channel-off' : ''}`}
                  data-track-id={track.id}
                  onContextMenu={(e) => {
                    if ((e.target as HTMLElement).closest('.clip')) return;
                    e.preventDefault();
                    e.stopPropagation();
                    setMenu({ kind: 'track', x: e.clientX, y: e.clientY, trackId: track.id });
                  }}
                  onDragOver={(e) => {
                    applyTransitionDragOver(track.id, e);
                  }}
                  onDragLeave={() => setDropPreview(null)}
                  onDrop={(e) => {
                    applyTransitionDrop(track.id, e);
                  }}
                >
                  {(visibleClipsByTrack.get(track.id) || [])
                    .map((clip) => {
                    const clipLeft = clip.startFrame * pxPerFrame;
                    const clipWidth = Math.max(12, clip.durationFrames * pxPerFrame);
                    // Everything below is in clip-local pixels, so the body only
                    // has to think about its own left edge.
                    const onScreen = clipLeft < visibleTo && clipLeft + clipWidth > visibleFrom;
                    const clipView: ClipViewport = {
                      pxPerFrame,
                      fps: settings.fps,
                      width: clipWidth,
                      height: CLIP_BODY_HEIGHT,
                      viewStart: visibleFrom - clipLeft,
                      viewEnd: visibleTo - clipLeft,
                    };
                    const asset = clip.assetId ? assetById.get(clip.assetId) : undefined;

                    const atSourceEnd = clipAtSourceEnd(clip, assets, sequences);
                    const showStartLimit =
                      drag?.mode === 'resize' &&
                      drag.side === 'start' &&
                      drag.clipId === clip.id &&
                      clipAtSourceStart(clip, assets, sequences);

                    return (
                      <div
                        key={clip.id}
                        data-clip-id={clip.id}
                        className={`clip kind-${clip.kind}${effectTargetId === clip.id ? ' is-effect-target' : ''}${clipWidth < 44 ? ' compact' : ''}${clip.freeze ? ' freeze' : ''}${isChannelOff(track) ? ' channel-off' : ''}${(clip.playbackRate || 1) > 1 ? ' sped-up' : ''} ${selectedSet.has(clip.id) ? 'selected' : ''} ${!dropSlotIds.has(clip.id) && drag?.armed && (drag.clipId === clip.id || (selectedSet.has(clip.id) && drag.mode === 'move')) ? 'is-drag-preview' : ''} ${dropSlotIds.has(clip.id) ? 'is-drop-slot' : ''} ${
                          selectedClipId === clip.id && selectedSet.size > 1 ? 'anchor' : ''
                        } ${linkedIds.has(clip.id) && !selectedSet.has(clip.id) ? 'linked' : ''} ${
                          snapGuideFrame != null &&
                          (clip.startFrame === snapGuideFrame ||
                            clip.startFrame + clip.durationFrames === snapGuideFrame)
                            ? 'is-snapped'
                            : ''
                        }${showStartLimit ? ' source-limit-start' : ''}${atSourceEnd ? ' source-limit-end' : ''}`}
                        style={{
                          left: clipLeft,
                          width: clipWidth,
                          background:
                            isChannelOff(track)
                              ? 'linear-gradient(90deg,#3f4548,#575e62)'
                            : clip.freeze
                              ? 'linear-gradient(90deg,#5c6b7a,#7d8b99)'
                              : (clip.playbackRate || 1) > 1
                                ? 'linear-gradient(90deg,#ed8b36,#f6b97d)'
                              : clip.kind === 'text'
                                ? 'linear-gradient(90deg,#5b8cff,#7aa2ff)'
                                : clip.kind === 'audio'
                                  ? 'linear-gradient(90deg,#f0a05a,#f6b97d)'
                                  : clip.kind === 'compound'
                                    ? 'linear-gradient(90deg,#a674e0,#c9a3f2)'
                                    : `linear-gradient(90deg, ${clip.color || '#3dd6c6'}, #7be8dc)`,
                        }}
                        title={
                          clip.kind === 'compound'
                            ? `${clip.name} - double-click to edit its timeline`
                            : clip.linkId || clip.syncGroupId
                              ? `Linked - ${clip.name}`
                              : clip.name
                        }
                        onClick={(e) => {
                          e.stopPropagation();
                          // A plain left-click on an already-multi-selected clip
                          // collapses the selection to it - but only on click, so
                          // dragging a multi-selection still moves the whole thing.
                          // Right-click must not go through here: Electron can
                          // fire click after contextmenu and would drop the set.
                          if (e.button !== 0) return;
                          if (!e.shiftKey && !e.ctrlKey && !e.metaKey) setSelectedClip(clip.id);
                        }}
                        onDoubleClick={(e) => {
                          if (clip.kind !== 'compound' || !clip.sequenceId) return;
                          e.stopPropagation();
                          switchSequence(clip.sequenceId, clip.id);
                        }}
                        onContextMenu={(e) => {
                          e.preventDefault();
                          e.stopPropagation();
                          if (clip.kind === 'compound' && clip.sequenceId) {
                            setMenu({ kind: 'section', x: e.clientX, y: e.clientY, sequenceId: clip.sequenceId });
                            return;
                          }
                          const next = selectionAfterContextClick(clip.id, selectedClipIds);
                          setSelectedClips(next, clip.id);
                          setMenu({
                            kind: 'clip',
                            x: e.clientX,
                            y: e.clientY,
                            clipId: clip.id,
                            atFrame: frameFromClientX(e.clientX),
                          });
                        }}
                        onPointerDown={(e) => {
                          if ((e.target as HTMLElement).classList.contains('resize-handle')) return;
                          // Right/middle click must not capture the pointer or start a
                          // drag - that stole events from the context menu.
                          if (e.button !== 0) return;
                          // Locked tracks stay selectable but refuse to be dragged.
                          if (track.locked) return;
                          e.preventDefault();
                          beginGesture();
                          const focused = document.activeElement as HTMLElement | null;
                          if (
                            focused &&
                            focused.matches('input, textarea, select, [contenteditable="true"]')
                          ) {
                            focused.blur();
                          }
                          e.currentTarget.setPointerCapture(e.pointerId);
                          selectFromClick(clip.id, e);
                          if (e.shiftKey || e.ctrlKey || e.metaKey) return; // selecting, not dragging
                          setDrag({
                            clipId: clip.id,
                            mode: 'move',
                            originScrollLeft: scrollRef.current?.scrollLeft || 0,
                            originX: e.clientX,
                            originY: e.clientY,
                            originStart: clip.startFrame,
                            originDur: clip.durationFrames,
                            originTrim: clip.trimBefore || 0,
                              originOut: clip.startFrame + clip.durationFrames,
                            trackId: track.id,
                            armed: false,
                          });
                        }}
                      
                      onDragOver={(e) => {
                        // A filter or video effect lands on the clip under the
                        // pointer; anything else is a transition for the join.
                        if (draggedEffect(e) !== null) {
                          const ok = takesEffects(clip) && !track.locked;
                          e.preventDefault();
                          e.stopPropagation();
                          e.dataTransfer.dropEffect = ok ? 'copy' : 'none';
                          setEffectTargetId(ok ? clip.id : null);
                          return;
                        }
                        applyTransitionDragOver(track.id, e);
                      }}
                      onDragLeave={() => setEffectTargetId((cur) => (cur === clip.id ? null : cur))}
                      onDrop={(e) => {
                        const effectId = draggedEffect(e);
                        if (effectId !== null) {
                          e.preventDefault();
                          e.stopPropagation();
                          endLookDrag();
                          setEffectTargetId(null);
                          if (!takesEffects(clip) || track.locked) return;
                          // Dropping on one of several selected clips does them all,
                          // the way Filmora applies to a selection.
                          const ids = selectedClipIds.includes(clip.id) ? selectedClipIds : [clip.id];
                          const n = applyEffect(ids, effectId);
                          const label = effectSpec(effectId)?.label || 'Effect';
                          if (n) toast(`${label} on ${n === 1 ? clip.name : `${n} clips`}.`, 'success');
                          return;
                        }
                        applyTransitionDrop(track.id, e);
                      }}>
                        {/* The body sits under the header strip: a filmstrip so
                            you can see what is where without scrubbing, an
                            amplitude envelope so you can see where the speech
                            is. Only drawn while the clip is near the viewport. */}
                        {onScreen && clip.kind === 'audio' && (
                          <ClipWaveform asset={asset} clip={clip} view={clipView} />
                        )}
                        {onScreen && (clip.kind === 'video' || clip.kind === 'image') && (
                          <ClipFilmstrip asset={asset} clip={clip} view={clipView} />
                        )}
                        {onScreen && clip.kind === 'compound' && (
                          <CompoundFilmstrip
                            clip={clip}
                            sequences={sequences}
                            assets={assets}
                            view={clipView}
                          />
                        )}
                        <div className="clip-head">
 {relink && (clip.linkId || clip.syncGroupId) ? <span className="link-badge"></span> : null}
                          {clip.audioDetached ? (
                            <span className="mute-badge" title="Audio detached to an audio track">
 
                            </span>
                          ) : null}
 <span className="clip-glyph">{CLIP_GLYPH[clip.kind] || ''}</span>
                          {clip.effects?.length || clip.mask ? (
                            <span
                              className="clip-fx-badge"
                              title={[
                                ...(clip.effects || []).map((e) => effectSpec(e.id)?.label).filter(Boolean),
                                ...(clip.mask ? [`${clip.mask.shape} mask`] : []),
                              ].join(', ')}
                            >
                              fx
                            </span>
                          ) : null}
                          {(clip.playbackRate || 1) !== 1 || speedDrag?.clipId === clip.id ? (
                            <span
                              className={`clip-label clip-speed${track.locked ? '' : ' draggable'}${speedDrag?.clipId === clip.id ? ' dragging' : ''}`}
                              title={`${clip.speedReason ? `${clip.speedReason} - ` : ''}Drag sideways to change the speed`}
                              onPointerDown={(e) => {
                                if (e.button !== 0 || track.locked) return;
                                // The badge owns this gesture: no clip move starts under it.
                                e.stopPropagation();
                                e.preventDefault();
                                const badge = e.currentTarget;
                                badge.setPointerCapture(e.pointerId);
                                const start = clip.playbackRate || 1;
                                const x0 = e.clientX;
                                let rate = start;
                                let moved = false;
                                const move = (ev: PointerEvent) => {
                                  if (!moved && Math.abs(ev.clientX - x0) < 3) return;
                                  moved = true;
                                  // 0.01x per pixel; floor only (no upper cap).
                                  rate = Math.max(0.01, Math.round((start + (ev.clientX - x0) * 0.01) * 100) / 100);
                                  setSpeedDrag({ clipId: clip.id, rate });
                                };
                                const up = () => {
                                  badge.removeEventListener('pointermove', move);
                                  badge.removeEventListener('pointerup', up);
                                  badge.removeEventListener('pointercancel', up);
                                  setSpeedDrag(null);
                                  if (!moved) {
                                    selectFromClick(clip.id, e);
                                    return;
                                  }
                                  if (Math.abs(rate - start) < 1e-6) return;
                                  const ids = selectedClipIds.length > 1 && selectedClipIds.includes(clip.id)
                                    ? selectedClipIds
                                    : [clip.id];
                                  setClipsSpeed(ids, rate);
                                };
                                badge.addEventListener('pointermove', move);
                                badge.addEventListener('pointerup', up);
                                badge.addEventListener('pointercancel', up);
                              }}
                            >
                              {(speedDrag?.clipId === clip.id ? speedDrag.rate : clip.playbackRate || 1).toFixed(2)}x
                            </span>
                          ) : clip.kind !== 'video' ? <span className="clip-label">{clip.name}</span> : null}
                        </div>
                        {zoomRegionsOf(clip).map((r) => (
                          <span
                            key={`zoom-${clip.id}-${r.id}`}
                            className="clip-zoom-band"
                            style={{ left: r.start * pxPerFrame, width: Math.max(2, (r.end - r.start) * pxPerFrame) }}
                            title={`Zoom ${r.zoom.toFixed(2)}x - edit in Properties`}
                          />
                        ))}
                        {(clip.kind === 'audio' || clip.kind === 'video') && clip.durationFrames * pxPerFrame >= 28 && (['in', 'out'] as const).map((edge) => {
                          const live = fadeDrag?.clipId === clip.id && fadeDrag.edge === edge ? fadeDrag.frames : undefined;
                          const frames = live ?? Math.max(0, Math.min(clip.durationFrames, (edge === 'in' ? clip.fadeIn : clip.fadeOut) || 0));
                          const px = frames * pxPerFrame;
                          const width = clip.durationFrames * pxPerFrame;
                          return (
                            <React.Fragment key={`fade-${clip.id}-${edge}`}>
                              {px > 0.5 && (
                                <svg
                                  className={`clip-fade-ramp ${edge}`}
                                  style={{ left: edge === 'in' ? 0 : width - px, width: px }}
                                  viewBox="0 0 100 100"
                                  preserveAspectRatio="none"
                                  aria-hidden
                                >
                                  <polygon points={edge === 'in' ? '0,0 100,0 0,100' : '0,0 100,0 100,100'} />
                                </svg>
                              )}
                              <span
                                className={`clip-fade-handle ${edge}${live !== undefined ? ' is-dragging' : ''}`}
                                style={{ left: edge === 'in' ? px : width - px }}
                                title={`Fade ${edge}: ${(frames / (settings.fps || 30)).toFixed(2)} s - drag to change`}
                                role="slider"
                                aria-label={`Fade ${edge}`}
                                aria-valuenow={Math.round((frames / (settings.fps || 30)) * 100) / 100}
                                tabIndex={-1}
                                onPointerDown={(e) => {
                                  e.stopPropagation();
                                  e.nativeEvent?.stopImmediatePropagation?.();
                                  e.preventDefault();
                                  if (e.button !== 0 || track.locked) return;
                                  setSelectedClip(clip.id);
                                  setFadeDrag({ clipId: clip.id, edge, from: frames, frames, originX: e.clientX, max: clip.durationFrames });
                                  (e.target as HTMLElement).setPointerCapture(e.pointerId);
                                }}
                                onPointerMove={(e) => {
                                  if (!fadeDrag || fadeDrag.clipId !== clip.id || fadeDrag.edge !== edge) return;
                                  e.stopPropagation();
                                  setFadeDrag((d) => {
                                    if (!d) return d;
                                    const dx = (e.clientX - d.originX) / pxPerFrame;
                                    const next = Math.max(0, Math.min(d.max, Math.round(d.from + (d.edge === 'in' ? dx : -dx))));
                                    return next === d.frames ? d : { ...d, frames: next };
                                  });
                                }}
                                onPointerUp={(e) => {
                                  if (!fadeDrag || fadeDrag.clipId !== clip.id || fadeDrag.edge !== edge) return;
                                  e.stopPropagation();
                                  const d = fadeDrag;
                                  setFadeDrag(null);
                                  try {
                                    (e.target as HTMLElement).releasePointerCapture(e.pointerId);
                                  } catch {
                                    /* capture already gone */
                                  }
                                  if (d.frames !== d.from) setClipsFades([clip.id], d.edge === 'in' ? { fadeIn: d.frames } : { fadeOut: d.frames });
                                }}
                                onPointerCancel={() => setFadeDrag(null)}
                              />
                            </React.Fragment>
                          );
                        })}
                        {keyframeMarks(clip).map((at) => {
                          const picked = selectedKeyframe?.clipId === clip.id
                            && selectedKeyframe.at === at;
                          const dragging = kfDrag?.clipId === clip.id && kfDrag.from === at;
                          const shown = dragging ? kfDrag!.at : at;
                          return (
                            <TimelineKeyframe
                              key={`kf-${clip.id}-${at}`}
                              frame={clip.startFrame + shown}
                              className={`clip-keyframe${picked ? ' is-selected' : ''}`}
                              style={{ left: shown * pxPerFrame }}
                              title={`Keyframe at +${at}f - drag to move, Delete to remove`}
                              role="button"
                              tabIndex={-1}
                              onPointerDown={(e) => {
                                e.stopPropagation();
                                e.nativeEvent?.stopImmediatePropagation?.();
                                e.preventDefault();
                                if (e.button !== 0) return;
                                if (track.locked) return;
                                (document.activeElement as HTMLElement | null)?.blur();
                                setSelectedClip(clip.id);
                                setSelectedKeyframe({ clipId: clip.id, at });
                                setKfDrag({
                                  clipId: clip.id, from: at, at,
                                  originX: e.clientX, max: clip.durationFrames,
                                });
                                (e.target as HTMLElement).setPointerCapture(e.pointerId);
                              }}
                              onPointerMove={(e) => {
                                if (!dragging) return;
                                e.stopPropagation();
                                setKfDrag((d) => {
                                  if (!d) return d;
                                  const moved = Math.round((e.clientX - d.originX) / pxPerFrame);
                                  const next = Math.max(0, Math.min(d.max, d.from + moved));
                                  return next === d.at ? d : { ...d, at: next };
                                });
                              }}
                              onPointerUp={(e) => {
                                if (!dragging || !kfDrag) return;
                                e.stopPropagation();
                                const d = kfDrag;
                                setKfDrag(null);
                                try {
                                  (e.target as HTMLElement).releasePointerCapture(e.pointerId);
                                } catch {
                                  /* capture already gone */
                                }
                                if (d.at !== d.from) {
                                  moveTransformKeyframe(clip.id, d.from, d.at);
                                  setSelectedKeyframe({ clipId: clip.id, at: d.at });
                                } else {
                                  // a click with no drag parks the playhead on the key
                                  setPlayhead(clip.startFrame + at);
                                }
                              }}
                              onPointerCancel={() => setKfDrag(null)}
                            />
                          );
                        })}
                        {showStartLimit ? (
                          <div className="clip-source-limit start" aria-hidden="true" />
                        ) : null}
                        {atSourceEnd ? (
                          <div className="clip-source-limit end" aria-hidden="true" />
                        ) : null}
                        <div
                          className="resize-handle start"
                          title={
                            showStartLimit
                              ? 'At the start of the source - cannot extend further'
                              : 'In-point: drag to trim. The end of the clip stays put.'
                          }
                          onPointerDown={(e) => {
                            e.stopPropagation();
                            e.nativeEvent?.stopImmediatePropagation?.();
                            e.preventDefault();
                            if (e.button !== 0) return;
                            if (track.locked) return;
                            beginGesture();
                            document.body.dataset.trimEdge = 'start';
                            (document.activeElement as HTMLElement | null)?.blur();
                            clearSelectedAssets();
                            (e.target as HTMLElement).setPointerCapture(e.pointerId);
                            setSelectedClip(clip.id);
                            // Pause the player while trimming so Remotion does not remount a second VO path.
                            // Pause Remotion via store flag only - local scrubbing means playhead scrub.
                            setScrubbingFlag(true);
                            commit('Trim clip');
                            setPlayhead(clipPreviewFrameForTrim(clip.startFrame, clip.durationFrames, 'start'));
                            setDrag({
                              clipId: clip.id,
                              mode: 'resize',
                              side: 'start',
                              originScrollLeft: scrollRef.current?.scrollLeft || 0,
                              originX: e.clientX,
                              originY: e.clientY,
                              originStart: clip.startFrame,
                              originDur: clip.durationFrames,
                              originTrim: clip.trimBefore || 0,
                              originOut: clip.startFrame + clip.durationFrames,
                              trackId: track.id,
                              armed: true,
                            });
                          }}
                        />
                        <div
                          className="resize-handle end"
                          title={
                            atSourceEnd
                              ? 'At full length - cannot extend further'
                              : magnet
                                ? 'Out-point: drag to trim. Later clips slide to stay connected.'
                                : 'Out-point: drag to trim. Extend only into a gap - overlapping is blocked while magnet is off.'
                          }
                          onPointerDown={(e) => {
                            e.stopPropagation();
                            e.nativeEvent?.stopImmediatePropagation?.();
                            e.preventDefault();
                            if (e.button !== 0) return;
                            if (track.locked) return;
                            beginGesture();
                            document.body.dataset.trimEdge = 'end';
                            (document.activeElement as HTMLElement | null)?.blur();
                            clearSelectedAssets();
                            (e.target as HTMLElement).setPointerCapture(e.pointerId);
                            setSelectedClip(clip.id);
                            // Pause the player while trimming so Remotion does not remount a second VO path.
                            // Pause Remotion via store flag only - local scrubbing means playhead scrub.
                            setScrubbingFlag(true);
                            commit('Trim clip');
                            setPlayhead(clipPreviewFrameForTrim(clip.startFrame, clip.durationFrames, 'end'));
                            setDrag({
                              clipId: clip.id,
                              mode: 'resize',
                              side: 'end',
                              originScrollLeft: scrollRef.current?.scrollLeft || 0,
                              originX: e.clientX,
                              originY: e.clientY,
                              originStart: clip.startFrame,
                              originDur: clip.durationFrames,
                              originTrim: clip.trimBefore || 0,
                              originOut: clip.startFrame + clip.durationFrames,
                              trackId: track.id,
                              armed: true,
                            });
                          }}
                        />
                      </div>
                    );
                  })}
                  {dividers
                    .filter((d) => d.trackId === track.id)
                    .map((d) => (
                      <button
                        key={d.id}
                        type="button"
                        className="track-divider"
                        title="Remove divider - clips past this stay put when a gap to the left is closed"
                        aria-label="Remove divider"
                        style={{ left: d.frame * pxPerFrame }}
                        onPointerDown={(e) => {
                          e.stopPropagation();
                          e.preventDefault();
                        }}
                        onClick={(e) => {
                          e.stopPropagation();
                          removeTrackDivider(d.id);
                        }}
                      >
                        <span className="track-divider-line" aria-hidden />
                        <span className="track-divider-handle" aria-hidden />
                      </button>
                    ))}
                  {selectedGap?.trackId === track.id && trackShowsGapFill(track, magnet) ? (
                    <div
                      className="gap-fill"
                      role="group"
                      aria-label="Gap actions"
                      style={{
                        left: selectedGap.startFrame * pxPerFrame,
                        width: Math.max(
                          2,
                          (selectedGap.endFrame - selectedGap.startFrame) * pxPerFrame,
                        ),
                      }}
                      onPointerDown={(e) => {
                        e.stopPropagation();
                        e.preventDefault();
                      }}
                    >
                      <svg
                        className="gap-fill-cross"
                        viewBox="0 0 100 100"
                        preserveAspectRatio="none"
                        aria-hidden
                      >
                        <line x1="6" y1="10" x2="94" y2="90" />
                        <line x1="94" y1="10" x2="6" y2="90" />
                      </svg>
                      <div className="gap-fill-actions">
                        <button
                          type="button"
                          className="gap-fill-close"
                          title={track.kind === 'audio'
                            ? 'Remove this gap - only the touching audio segments move left'
                            : 'Remove this gap - later clips on this row slide left until a divider'}
                          aria-label="Close gap and join clips"
                          onPointerDown={(e) => {
                            e.stopPropagation();
                            e.preventDefault();
                            closeGap(selectedGap.trackId, selectedGap.startFrame, selectedGap.endFrame);
                            setSelectedGap(null);
                          }}
                          onKeyDown={(e) => {
                            if (e.key !== 'Enter' && e.key !== ' ') return;
                            e.preventDefault();
                            closeGap(selectedGap.trackId, selectedGap.startFrame, selectedGap.endFrame);
                            setSelectedGap(null);
                          }}
                        >
                          x
                        </button>
                        <button
                          type="button"
                          className={`gap-fill-divider${
                            dividers.some(
                              (d) =>
                                d.trackId === selectedGap.trackId &&
                                d.frame === selectedGap.endFrame,
                            )
                              ? ' is-on'
                              : ''
                          }`}
                          title={
                            dividers.some(
                              (d) =>
                                d.trackId === selectedGap.trackId &&
                                d.frame === selectedGap.endFrame,
                            )
                              ? 'Remove this divider'
                              : 'Add a divider - clips past this stay put when you close a gap to the left'
                          }
                          aria-label={
                            dividers.some(
                              (d) =>
                                d.trackId === selectedGap.trackId &&
                                d.frame === selectedGap.endFrame,
                            )
                              ? 'Remove divider'
                              : 'Add divider'
                          }
                          onPointerDown={(e) => {
                            e.stopPropagation();
                            e.preventDefault();
                            const existing = dividers.find(
                              (d) =>
                                d.trackId === selectedGap.trackId &&
                                d.frame === selectedGap.endFrame,
                            );
                            if (existing) removeTrackDivider(existing.id);
                            else {
                              addTrackDivider(selectedGap.trackId, selectedGap.endFrame);
                              setSelectedGap(null);
                            }
                          }}
                        >
                          <DividerIcon size={13} />
                        </button>
                      </div>
                    </div>
                  ) : null}
                  {/* Where a dragged transition would land. */}
                                    {mediaDropPreview?.ghosts
                    .filter((g) => g.trackId === track.id)
                    .map((g) => (
                      <div
                        key={g.key}
                        className={`clip clip-drop-ghost kind-${g.kind}`}
                        data-drop-ghost="1"
                        style={{
                          left: g.startFrame * pxPerFrame,
                          width: Math.max(12, g.durationFrames * pxPerFrame),
                          background: `linear-gradient(90deg, ${g.color || '#3dd6c6'}, #7be8dc)`,
                        }}
                        title={`Drop: ${g.name}`}
                      >
                        <div className="clip-label">{g.name}</div>
                      </div>
                    ))}
                  {moveGhosts
                    .filter((g) => g.trackId === track.id)
                    .map((g) => (
                      <div
                        key={`move-ghost-${g.id}`}
                        className={`clip clip-drop-ghost is-drag-preview kind-${g.kind}`}
                        data-drop-ghost="1"
                        style={{
                          left: g.startFrame * pxPerFrame,
                          width: Math.max(12, g.durationFrames * pxPerFrame),
                          background:
                            g.kind === 'audio'
                              ? 'linear-gradient(90deg,#f0a05a,#f6b97d)'
                              : g.kind === 'text'
                                ? 'linear-gradient(90deg,#5b8cff,#7aa2ff)'
                                : `linear-gradient(90deg, ${g.color || '#3dd6c6'}, #7be8dc)`,
                        }}
                        title={`Move: ${g.name}`}
                      >
                        <div className="clip-head">
 <span className="clip-glyph">{CLIP_GLYPH[g.kind] || ''}</span>
                          <span className="clip-label">{g.name}</span>
                        </div>
                      </div>
                    ))}

                  {dropPreview &&
                    dropPreview.trackId === track.id &&
                    (() => {
                      const spec = transitionSpec(dropPreview.kind);
                      const half = dropPreview.durationFrames / 2;
                      return (
                        <div
                          key={`drop-preview-${dropPreview.key}`}
                          className="transition-band is-drop-preview"
                          style={{
                            left: (dropPreview.frame - half) * pxPerFrame,
                            width: Math.max(8, dropPreview.durationFrames * pxPerFrame),
                            background: `linear-gradient(90deg, ${spec.color}00, ${spec.color}cc 14%, ${spec.color}cc 86%, ${spec.color}00)`,
                            borderColor: spec.color,
                            boxShadow: `0 0 0 1px #fff8, 0 2px 14px ${spec.color}99`,
                          }}
                          title={`${spec.label} ~ ${(dropPreview.durationFrames / settings.fps).toFixed(2)}s`}
                        >
                          <span className="transition-band-glyph">{spec.glyph}</span>
                        </div>
                      );
                    })()}
                  {/* Transitions ride above the clips: the band straddles the
                      cut and overlaps both sides, so the frames each shot gives
                      up are visible rather than implied. */}
                  {trackTransitions(track.id).map(({ t, cut }) => {
                    const spec = transitionSpec(t.kind);
                    const half = t.durationFrames / 2;
                    const isSel = selectedTransitionId === t.id;
                    return (
                      <div
                        key={t.id}
                        className={`transition-band${isSel ? ' is-selected' : ''}`}
                        style={{
                          left: (cut - half) * pxPerFrame,
                          width: Math.max(8, t.durationFrames * pxPerFrame),
                          background: `linear-gradient(90deg, ${spec.color}00, ${spec.color}e6 14%, ${spec.color}e6 86%, ${spec.color}00)`,
                          borderColor: spec.color,
                          boxShadow: isSel
                            ? `0 0 0 2px #fff, 0 2px 12px ${spec.color}aa`
                            : `0 2px 10px ${spec.color}66, inset 0 0 0 1px ${spec.color}55`,
                        }}
                        title={`${spec.label} - ${(t.durationFrames / settings.fps).toFixed(2)}s. Click to select, Del to remove; drag an edge to change length.`}
                        onPointerDown={(e) => {
                          // Select without starting a clip drag / playhead scrub.
                          if (e.button !== 0) return;
                          e.stopPropagation();
                          e.preventDefault();
                          (document.activeElement as HTMLElement | null)?.blur();
                          setSelectedTransition(t.id);
                          setSelectedGap(null);
                          setSelectedKeyframe(null);
                          // Its type and length are edited in Properties, so
                          // bring that tab forward with the selection.
                          openPropertiesTab();
                        }}
                        onClick={(e) => {
                          e.stopPropagation();
                        }}
                        onDoubleClick={(e) => {
                          e.stopPropagation();
                          removeTransition(t.id);
                        }}
                        onContextMenu={(e) => {
                          e.preventDefault();
                          e.stopPropagation();
                          setSelectedTransition(t.id);
                          setMenu({
                            kind: 'transition',
                            x: e.clientX,
                            y: e.clientY,
                            transitionId: t.id,
                          });
                        }}
                      >
                        <span className="transition-band-glyph">{spec.glyph}</span>
                        {/* Either edge resizes; the transition stays centred on
                            the cut, so both halves move together. */}
                        {(['start', 'end'] as const).map((side) => (
                          <div
                            key={side}
                            className={`transition-grip ${side}`}
                            onPointerDown={(e) => {
                              e.stopPropagation();
                              e.preventDefault();
                              if (e.button !== 0) return;
                              (document.activeElement as HTMLElement | null)?.blur();
                              (e.target as HTMLElement).setPointerCapture(e.pointerId);
                              setSelectedTransition(t.id);
                              setSelectedGap(null);
                              setSelectedKeyframe(null);
                              openPropertiesTab();
                              setTransitionDrag({
                                id: t.id,
                                side,
                                originX: e.clientX,
                                originDur: t.durationFrames,
                              });
                            }}
                          />
                        ))}
                      </div>
                    );
                  })}
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>
      {menu?.kind === 'clip' && (() => {
        if (menu.kind !== 'clip') return null;
        const target = clips.find((c) => c.id === menu.clipId);
        if (!target) return null;
        const menuIds = selectionAfterContextClick(menu.clipId, selectedClipIds);
        const freezeTarget = freezeClipNear(clips, target, menu.atFrame);
        const canFreeze = target.kind === 'video' || target.kind === 'image';
        // Video carries its own soundtrack, so the audio actions apply to it
        // too - unless that track has already been lifted onto an audio clip.
        const hasSound = menuIds.some((id) => {
          const c = clips.find((x) => x.id === id);
          return c && (c.kind === 'audio' || c.kind === 'video') && !c.audioDetached;
        });
        const rate = target.playbackRate || 1;
        const close = () => setMenu(null);
        return (
          <>
            {/* Full-screen catcher so the next click anywhere dismisses the menu
                without every consumer needing its own outside-click listener. */}
            <div className="context-backdrop" onPointerDown={close} onContextMenu={(e) => { e.preventDefault(); close(); }} />
            <div ref={menuRef} className="context-menu" style={{ left: menu.x, top: menu.y, visibility: 'hidden' as const }} role="menu">
              <div className="context-title" title={menuIds.length > 1 ? `${menuIds.length} clips selected` : target.name}>
                {menuIds.length > 1
                  ? `${menuIds.length} clips selected`
                  : target.name.length > 40
                    ? `${target.name.slice(0, 40)}?`
                    : target.name}
              </div>
              <button
                type="button"
                className="context-item"
                disabled={!freezeTarget && !canFreeze}
                onPointerDown={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  if (freezeTarget) unfreezeFrame(freezeTarget.id);
                  else freezeFrameAt(menu.clipId, menu.atFrame);
                  close();
                }}
              >
                {freezeTarget ? 'Unfreeze frame' : 'Freeze frame'}{' '}
                <span className="context-hint">Alt+F</span>
              </button>
              <button
                type="button"
                className="context-item"
                onPointerDown={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  setPlayhead(menu.atFrame);
                  splitClipAtPlayhead();
                  close();
                }}
              >
                Split here <span className="context-hint">Ctrl+B</span>
              </button>
              {(() => {
                // Every selected video clip that still has recording to give
                // back; the clicked clip decides the reason shown when none do.
                const expandable = menuIds.filter((id) => expandFullBlock(clips.find((c) => c.id === id), assets) === null);
                const why = expandFullBlockText(expandable.length ? null : expandFullBlock(target, assets));
                return (
                  <button
                    type="button"
                    className="context-item"
                    disabled={!expandable.length}
                    title={why}
                    onClick={() => {
                      const result = expandClipsFull(expandable);
                      close();
                      if (!result.expanded) return;
                      const what = result.expanded === 1 ? 'Expanded the clip to its full recording' : `Expanded ${result.expanded} clips to their full recordings`;
                      const note = result.droppedTransitions
                        ? ` - removed ${result.droppedTransitions} transition${result.droppedTransitions === 1 ? '' : 's'} with no source left to blend`
                        : '';
                      toast(`${what}${note}.`, 'success');
                    }}
                  >
                    {expandable.length > 1 ? `Expand Full (${expandable.length})` : 'Expand Full'}
                  </button>
                );
              })()}
              <button
                type="button"
                className="context-item"
                disabled={!target.assetId}
                onPointerDown={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  if (target.assetId) requestLocateAssetInMediaPanel(target.assetId);
                  close();
                }}
                title="Select this clip's media in the media panel and scroll to it"
              >
                Locate in Media Panel
              </button>
              <button
                type="button"
                className="context-item"
                disabled={target.kind !== 'video' || !!target.audioDetached}
                onClick={() => {
                  detachAudio(menuIds);
                  close();
                }}
              >
                Detach audio
              </button>
              <button
                type="button"
                className="context-item"
                onClick={() => {
                  const id = createSectionFromSelection(menuIds);
                  const created = id && useProjectStore.getState().sequences.find((seq) => seq.id === id);
                  if (id && created) beginSequenceRename(id, created.name);
                  close();
                }}
              >
                <span className="context-item-label">
                  <CompoundIcon className="context-item-icon" /> Create section
                </span>
              </button>
              <button
                type="button"
                className="context-item"
                onClick={() => {
                  const id = addSequence();
                  const created = useProjectStore.getState().sequences.find((seq) => seq.id === id);
                  if (created) beginSequenceRename(id, created.name);
                  close();
                }}
              >
                Create timeline
              </button>
              <button
                type="button"
                className="context-item"
                disabled={target.kind === 'compound'}
                onClick={() => {
                  onCreateProjectFromClip?.(target);
                  close();
                }}
              >
                Create project
              </button>
              {hasSound && (
                <>
                  <div className="context-sep" />
                  <div className="context-title">Audio</div>
                  <button
                    type="button"
                    className="context-item"
                    disabled={normalizing}
                    onClick={async () => {
                      close();
                      await runNormalize(loudnessMatchClipIds(menuIds));
                    }}
                    title={
                      menuIds.length
                        ? 'Bring selected audio to the Audio-tab voice level'
                        : 'Bring every clip with sound to the Audio-tab voice level'
                    }
                  >
                    <span className="context-item-label">
                      <NormalizeIcon className="context-item-icon" />
                      {normalizing
                        ? 'Normalizing...'
                        : menuIds.length > 1
                          ? `Normalize selected (${menuIds.length})`
                          : 'Normalize levels'}
                    </span>
                  </button>
                  <button
                    type="button"
                    className="context-item"
                    disabled={trimmingSilence}
                    onClick={async () => {
                      close();
                      const ids = menuIds.filter((id) => {
                        const clip = clips.find((c) => c.id === id);
                        return clip && (clip.kind === 'audio' || clip.kind === 'video');
                      });
                      await trimSilenceOnIds(ids.length ? ids : [menu.clipId]);
                    }}
                    title={
                      menuIds.length > 1
                        ? 'Cut dead air on every selected clip and pack them so the gaps close'
                        : 'Cut the dead air and close the gap'
                    }
                  >
                    <span className="context-item-label">
                      <TrimSilenceIcon className="context-item-icon" />
                      {trimmingSilence
                        ? 'Trimming...'
                        : menuIds.length > 1
                          ? `Trim silence (${menuIds.length})`
                          : 'Trim silence'}
                    </span>
                  </button>
                </>
              )}
              <div className="context-sep" />
              <div className="context-title">Speed</div>
              <div className="context-speeds">
                {[0.5, 1, 2, 4, 8].map((p) => (
                  <button
                    key={p}
                    type="button"
                    className={`context-speed ${Math.abs(rate - p) < 1e-6 ? 'active' : ''}`}
                    onClick={() => {
                      const ids = menuIds.filter((id) => {
                        const clip = clips.find((c) => c.id === id);
                        return clip && (clip.kind === 'video' || clip.kind === 'audio');
                      });
                      setClipsSpeed(ids.length ? ids : [menu.clipId], p);
                      close();
                    }}
                  >
                    {p}x
                  </button>
                ))}
              </div>
              <div className="context-sep" />
              <button
                type="button"
                className="context-item"
                onClick={() => {
                  setSelectedClips(menuIds, menu.clipId);
                  cutSelected();
                  close();
                }}
              >
                Cut <span className="context-hint">Ctrl+X</span>
              </button>
              <button
                type="button"
                className="context-item"
                onClick={() => {
                  setSelectedClips(menuIds, menu.clipId);
                  copySelected();
                  close();
                }}
              >
                Copy <span className="context-hint">Ctrl+C</span>
              </button>
              <button
                type="button"
                className="context-item"
                disabled={!clipClipboard.length}
                onClick={() => {
                  pasteClipboard();
                  close();
                }}
              >
                Paste <span className="context-hint">Ctrl+V</span>
              </button>
              {/* Filmora's Copy/Paste effects: the look travels, the timing
                  and speed stay - transform, keyframes, filter, video effects
                  and mask. Pasting onto several selected clips does them all. */}
              <button
                type="button"
                className="context-item"
                disabled={target.kind === 'audio'}
                title="Copy scale, position, keyframes, filter, video effects and mask - not speed"
                onClick={() => {
                  if (copyEffects(menu.clipId)) toast(`Copied the effects of ${target.name}.`, 'info');
                  close();
                }}
              >
                Copy effects <span className="context-hint">Ctrl+Alt+C</span>
              </button>
              <button
                type="button"
                className="context-item"
                disabled={!effectsClipboard || menuIds.every((id) => clips.find((c) => c.id === id)?.kind === 'audio')}
                title={effectsClipboard ? `Paste the effects copied from ${effectsClipboard.from}` : 'Copy a clip’s effects first'}
                onClick={() => {
                  const n = pasteEffects(menuIds.length ? menuIds : [menu.clipId]);
                  if (n) toast(`Pasted effects onto ${n === 1 ? target.name : `${n} clips`}.`, 'success');
                  close();
                }}
              >
                Paste effects <span className="context-hint">Ctrl+Alt+V</span>
              </button>
              <div className="context-sep" />
              <button
                type="button"
                className="context-item danger"
                onClick={() => {
                  deleteSelected();
                  close();
                }}
              >
                Delete <span className="context-hint">Del</span>
              </button>
              <button
                type="button"
                className="context-item danger"
                onClick={() => {
                  deleteSelected(true);
                  close();
                }}
              >
                Ripple delete <span className="context-hint">Shift+Del</span>
              </button>
            </div>
          </>
        );
      })()}
      {menu?.kind === 'section' && (() => {
        if (menu.kind !== 'section') return null;
        const target = sequences.find((seq) => seq.id === menu.sequenceId);
        if (!target) return null;
        const close = () => setMenu(null);
        return (
          <>
            <div className="context-backdrop" onPointerDown={close} onContextMenu={(e) => { e.preventDefault(); close(); }} />
            <div ref={menuRef} className="context-menu" style={{ left: menu.x, top: menu.y, visibility: 'hidden' as const }} role="menu">
              <div className="context-title" title={target.name}>
                {target.name.length > 40 ? `${target.name.slice(0, 40)}...` : target.name}
              </div>
              <button
                type="button"
                className="context-item"
                onPointerDown={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  setRenamingSequenceId(target.id);
                  setRenamingSequenceDraft(target.name);
                  requestAnimationFrame(() => renameInputRef.current?.select());
                  close();
                }}
              >
                Rename
              </button>
              <button
                type="button"
                className="context-item"
                onPointerDown={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  const id = duplicateSection(target.id);
                  close();
                  showNotice(id ? { text: `Duplicated "${target.name}".`, actionLabel: 'Undo',
                    onAction: () => { undo(); setNotice(null); } }
                    : { text: 'Could not duplicate that section.' });
                }}
              >
                Duplicate
              </button>
              <div className="context-sep" />
              <button
                type="button"
                className="context-item danger"
                onPointerDown={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  const result = deleteSection(target.id);
                  close();
                  // Immediate, no Undo prompt: Ctrl+Z restores it.
                  if (!result.ok) showNotice({ text: result.error || 'Could not delete that section.' });
                }}
              >
                Delete
              </button>
            </div>
          </>
        );
      })()}
      {menu?.kind === 'transition' && (() => {
        const t = transitions.find((x) => x.id === menu.transitionId);
        if (!t) return null;
        const spec = transitionSpec(t.kind);
        const close = () => setMenu(null);
        return (
          <>
            <div className="context-backdrop" onPointerDown={close} onContextMenu={(e) => { e.preventDefault(); close(); }} />
            <div ref={menuRef} className="context-menu" style={{ left: menu.x, top: menu.y, visibility: 'hidden' as const }} role="menu">
              <div className="context-title">{spec.label} transition</div>
              <button
                type="button"
                className="context-item danger"
                onClick={() => {
                  removeTransition(t.id);
                  close();
                }}
              >
                Delete <span className="context-hint">Del</span>
              </button>
            </div>
          </>
        );
      })()}
      {menu?.kind === 'track' && (() => {
        if (menu.kind !== 'track') return null;
        const track = tracks.find((t) => t.id === menu.trackId);
        if (!track) return null;
        const single = canDeleteEmptyTrack(track.id, tracks, occupancyClips);
        const emptyIds = emptyTrackIdsToDelete(tracks, occupancyClips);
        const close = () => setMenu(null);
        const deleteTitle = single.ok
          ? `Delete ${track.name}`
          : deleteTrackBlockMessage(single.reason, track.kind);
        const bulkTitle =
          emptyIds.length === 0
            ? 'No empty tracks to delete'
            : emptyIds.length === 1
              ? `Delete ${tracks.find((t) => t.id === emptyIds[0])?.name || 'empty track'}`
              : `Delete ${emptyIds.length} empty tracks`;
        return (
          <>
            <div className="context-backdrop" onPointerDown={close} onContextMenu={(e) => { e.preventDefault(); close(); }} />
            <div ref={menuRef} className="context-menu" style={{ left: menu.x, top: menu.y, visibility: 'hidden' as const }} role="menu">
              <div className="context-title" title={track.name}>{track.name}</div>
              <button
                type="button"
                className="context-item"
                title={`Rename ${track.name}`}
                onPointerDown={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  // Edit the name where it is written, like the timeline tabs.
                  setRenamingTrackDraft(track.name);
                  setRenamingTrackId(track.id);
                  close();
                }}
              >
                Rename track
              </button>
              <button
                type="button"
                className="context-item danger"
                disabled={!single.ok}
                title={deleteTitle}
                onPointerDown={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  if (!single.ok) return;
                  removeEmptyTrack(track.id);
                  close();
                }}
              >
                Delete track
              </button>
              <button
                type="button"
                className="context-item"
                disabled={emptyIds.length === 0}
                title={bulkTitle}
                onPointerDown={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  if (!emptyIds.length) return;
                  removeEmptyTracks();
                  close();
                }}
              >
                Delete empty tracks
                {emptyIds.length > 0 ? <span className="context-hint">{emptyIds.length}</span> : null}
              </button>
            </div>
          </>
        );
      })()}
      {marquee && (
        <div
          className="marquee"
          style={{
            left: Math.min(marquee.startX, marquee.x),
            top: Math.min(marquee.startY, marquee.y),
            width: Math.abs(marquee.x - marquee.startX),
            height: Math.abs(marquee.y - marquee.startY),
          }}
        />
      )}
    </section>
  );
});
