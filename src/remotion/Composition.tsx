import { framingCss } from '../edit/framingCss';
import { clipEnvelopeGain, hasAudioEnvelope } from '../edit/clipGain';
import React, { useSyncExternalStore } from 'react';
import {
  AbsoluteFill,
  Img,
  Sequence,
  useCurrentFrame,
  useVideoConfig,
  interpolate,
  useRemotionEnvironment,
  Freeze,
  type VolumeProp,
} from 'remotion';
import { Audio as MediaAudio } from '@remotion/media';
import type { MediaAsset, TimelineClip, Track, RenderTransition, TransitionKind } from '../types';
import { sampleTransformAt } from '../edit/transformKeyframes';
import { usePlaybackAudioRecovery } from '../media/usePlaybackAudioRecovery';
import { isPreviewAudioMuted, subscribePreviewAudioMute } from '../media/playbackHold';
import { isMediaHeld, subscribeMediaHold } from '../media/releaseProjectMedia';
import { fileUrlFromPath } from '../media/timelineAudioClock';
import { videoSourceRange } from '../media/videoSourceRange';
import { PreviewFrameProvider, GuardedPreviewVideo } from './PreviewFrameGuard';
import { TimelineAudioEngine } from './TimelineAudioEngine';
import { CardOverlay } from './Cards';
import { CanvasWidthContext } from './canvasWidth';
import { LookLayer } from '../effects/LookLayer';
import { useProjectStore, sortClipsForPaint } from '../store/projectStore';
import { textLookSpec } from '../effects/textLooks';

export type CompositionProps = {
  clips: TimelineClip[];
  assets: MediaAsset[];
  background: string;
  transitions?: RenderTransition[];
  /** Track stack used to paint higher V rows over V1. */
  tracks?: Track[];
  /** Project canvas width. Preview may render smaller; titles scale from this. */
  canvasWidth?: number;
};

// Shared Remotion audio tags do not forward arbitrary data attributes.
const markContextMedia = (element: HTMLMediaElement | null) => {
  if (element) element.dataset.audioOutput = 'context';
};

/**
 * How a clip is joined to its neighbours, in frames.
 *
 * A transition is centred on the cut: the outgoing clip plays `half` frames
 * past its own end and the incoming one starts `half` frames early, showing
 * source it would otherwise have trimmed off. That overlap is the transition,
 * and it is why both clips have to be extended before either can be mixed.
 */
interface Joins {
  inKind?: TransitionKind;
  inFrames: number;
  outKind?: TransitionKind;
  outFrames: number;
  inHandleFrames?: number;
  outHandleFrames?: number;
}

/** Progress 0-1 through a transition, eased so it does not start or stop abruptly. */
const ease = (t: number) => t * t * (3 - 2 * t);
/** Ease-out punch so a short Fast Zoom feels like a zip, not a glide. */
const punch = (t: number) => {
  const x = Math.min(1, Math.max(0, t));
  return 1 - Math.pow(1 - x, 2.5);
};

/**
 * The style an incoming clip is drawn with, `p` of the way through its
 * transition. The outgoing clip simply sits underneath: every one of these
 * either fades the new shot up over it or moves the new shot across it, so
 * nothing needs to be done to the shot being replaced except let it play.
 */
function incomingStyle(kind: TransitionKind, p: number): React.CSSProperties {
  const e = ease(p);
  switch (kind) {
    case 'fade':
      // Through black: the new shot only starts appearing at the midpoint.
      return { opacity: Math.max(0, e * 2 - 1) };
    case 'morph':
      // A dissolve with the two shots blurred where they overlap, which hides
      // the double-exposure look a plain cross-fade has on moving footage.
      return { opacity: e, filter: `blur(${Math.sin(p * Math.PI) * 14}px)` };
    case 'box':
      return { clipPath: `inset(${(1 - e) * 50}% ${(1 - e) * 50}%)` };
    case 'wipe':
      return { clipPath: `inset(0 ${(1 - e) * 100}% 0 0)` };
    case 'slide':
      return { transform: `translateX(${(1 - e) * 100}%)` };
    case 'zoom':
      return { opacity: e, transform: `scale(${0.72 + e * 0.28})` };
    case 'fastzoom': {
      // Incoming starts slightly oversized and snaps down into place.
      const f = punch(p);
      return { opacity: Math.min(1, f * 1.15), transform: `scale(${1.28 - f * 0.28})` };
    }
    case 'dissolve':
    default:
      return { opacity: e };
  }
}

/** The outgoing clip only needs handling where it has to get out of the way. */
function outgoingStyle(kind: TransitionKind, p: number): React.CSSProperties {
  const e = ease(p);
  switch (kind) {
    case 'fade':
      // Reaches black at the midpoint, before the new shot starts coming up.
      return { opacity: Math.max(0, 1 - e * 2) };
    case 'zoom':
      return { transform: `scale(${1 + e * 0.16})`, opacity: 1 - e };
    case 'fastzoom': {
      // Outgoing punches toward the viewer / zips away.
      const f = punch(p);
      return { transform: `scale(${1 + f * 0.95})`, opacity: Math.max(0, 1 - f) };
    }
    case 'morph':
      return { filter: `blur(${Math.sin(p * Math.PI) * 14}px)` };
    default:
      return {};
  }
}


const TextOverlayBase: React.FC<{ clip: TimelineClip }> = ({ clip }) => {
  const frame = useCurrentFrame();
  // Position and size follow the clip's transform keys like a picture clip's
  // (static fields when a channel has none); the overlay export draws this too.
  const pose = sampleTransformAt(clip, frame);
  // While the words are being typed on the canvas, the edit box stands in for
  // them. `data-text-clip` is how the canvas finds this title to box it.
  const editing = useProjectStore((s) => s.editingTextClipId === clip.id);
  const hide: React.CSSProperties | undefined = editing ? { visibility: 'hidden' } : undefined;
  const { width } = useVideoConfig();
  const canvasWidth = React.useContext(CanvasWidthContext) || width;
  const unit = width / canvasWidth;
  const durationInFrames = clip.durationFrames;
  const motion = clip.textMotion || 'rise';
  const animationFrames = Math.max(1, Math.min(clip.animationFrames || 18, Math.floor(durationInFrames / 2)));
  const enter = ease(Math.min(1, Math.max(0, frame / animationFrames)));
  const leave = ease(Math.min(1, Math.max(0, (durationInFrames - 1 - frame) / animationFrames)));
  const progress = motion === 'none' ? 1 : Math.min(enter, leave);
  const card = clip.titleStyle === 'feature';
  const hero = clip.titleStyle === 'hero';
  const accent = clip.accentColor || '#b9e881';
  if (card || hero) {
    const motionX = motion === 'slide' ? (1 - enter) * -90 * unit : 0;
    const motionY = motion === 'rise' ? (1 - enter) * 52 * unit : 0;
    const motionScale = motion === 'scale' ? 0.94 + enter * 0.06 : 1;
    return <AbsoluteFill style={{ pointerEvents: 'none', opacity: progress }}>
      {hero && <AbsoluteFill style={{ background: 'linear-gradient(180deg,rgba(5,15,9,0.25),rgba(5,15,9,0.60))' }} />}
      <AbsoluteFill style={{ justifyContent: hero ? 'center' : 'flex-end', alignItems: hero ? 'center' : 'flex-start', padding: `${130 * unit}px ${180 * unit}px`, transform: `translate(${pose.posX * 100}%, ${pose.posY * 100}%)` }}>
        <div data-text-clip={clip.id} style={{ ...hide, maxWidth: hero ? '84%' : '64%', padding: card ? `${36 * unit}px ${50 * unit}px` : 0, borderLeft: card ? `${5 * unit}px solid ${accent}` : undefined, background: card ? 'linear-gradient(105deg,rgba(8,22,17,0.94),rgba(8,22,17,0.82))' : undefined, borderRadius: card ? `${6 * unit}px` : 0, boxShadow: card ? `0 ${12 * unit}px ${48 * unit}px rgba(0,0,0,0.2)` : undefined, fontFamily: 'Outfit, Segoe UI, sans-serif', color: clip.color || '#f4f7ed', textAlign: hero ? 'center' : 'left', transformOrigin: hero ? 'center' : 'left bottom', transform: `translate(${motionX}px,${motionY}px) scale(${pose.scale * motionScale})` }}>
          {clip.eyebrow && <div style={{ color: accent, fontSize: (hero ? 30 : 24) * unit, letterSpacing: '0.22em', textTransform: 'uppercase', fontWeight: 600, marginBottom: 16 * unit }}>{clip.eyebrow}</div>}
          <div style={{ fontSize: clip.fontSize || (hero ? 154 : 84) * unit, fontWeight: 650, letterSpacing: '-0.035em', lineHeight: 1.05, whiteSpace: 'pre-line', textWrap: 'balance' }}>{clip.text || clip.name}</div>
          {clip.subtitle && <div style={{ fontSize: (hero ? 44 : 40) * unit, fontWeight: 400, letterSpacing: '-0.01em', lineHeight: 1.35, marginTop: 22 * unit, color: '#d9e4d7', maxWidth: hero ? 2200 * unit : 2200 * unit }}>{clip.subtitle}</div>}
          {hero && <div style={{ width: 110 * unit, height: 4 * unit, background: accent, margin: `${36 * unit}px auto 0` }} />}
        </div>
      </AbsoluteFill>
    </AbsoluteFill>;
  }
  const opacity = interpolate(
    frame,
    [0, 8, Math.max(9, durationInFrames - 8), durationInFrames],
    [0, 1, 1, 0],
    { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' },
  );
  const y = interpolate(frame, [0, 12], [18, 0], { extrapolateRight: 'clamp' });

  // A Text-tab style. Sizes inside a style are in em, so the whole look
  // follows the clip's font size; the overlay export renders this same tree.
  const look = textLookSpec(clip.textLook);
  if (look) {
    const words = clip.text || clip.name;
    const style = look.style(clip.color || look.color, clip.accentColor || look.accent);
    const intro = Math.min(1, Math.max(0, frame / 12));
    const eased = ease(intro);
    const motionTransform =
      motion === 'slide' ? `translateX(${((1 - eased) * -60 * unit).toFixed(2)}px)`
        : motion === 'scale' ? `scale(${(0.82 + eased * 0.18).toFixed(4)})`
          : motion === 'rise' ? `translateY(${((1 - eased) * 30 * unit).toFixed(2)}px)`
            : '';
    // Typed out over the first 60% of the clip at most, two frames a letter.
    const typeFrames = Math.max(1, Math.min(durationInFrames * 0.6, words.length * 2));
    const shown = motion === 'typewriter'
      ? Math.min(words.length, Math.floor((frame / typeFrames) * words.length) + 1)
      : words.length;
    return (
      <AbsoluteFill
        style={{
          justifyContent: 'center',
          alignItems: 'center',
          opacity: motion === 'none' || motion === 'typewriter' ? 1 : opacity,
          transform: `translate(${pose.posX * 100}%, ${pose.posY * 100}%) ${motionTransform} scale(${pose.scale})`,
          pointerEvents: 'none',
        }}
      >
        <div
          data-text-clip={clip.id}
          style={{
            fontSize: (clip.fontSize || 72) * unit,
            maxWidth: '86%',
            textAlign: 'center',
            lineHeight: 1.15,
            whiteSpace: 'pre-line',
            ...style.box,
            ...hide,
          }}
        >
          <span style={style.text}>
            {words.slice(0, shown)}
            {/* The untyped rest keeps its space, so the line never reflows as it types. */}
            {shown < words.length && <span style={{ visibility: 'hidden' }}>{words.slice(shown)}</span>}
          </span>
        </div>
      </AbsoluteFill>
    );
  }

  return (
    <AbsoluteFill
      style={{
        justifyContent: 'center',
        alignItems: 'center',
        opacity: motion === 'none' ? 1 : opacity,
        transform: `translate(${pose.posX * 100}%, ${pose.posY * 100}%) translateY(${motion === 'none' ? 0 : y}px) scale(${pose.scale})`,
        pointerEvents: 'none',
      }}
    >
      <div
        data-text-clip={clip.id}
        style={{
          ...hide,
          fontFamily: 'Outfit, sans-serif',
          fontSize: (clip.fontSize || 72) * unit,
          fontWeight: 700,
          color: clip.color || '#f4f7fb',
          textAlign: 'center',
          textShadow: '0 8px 40px rgba(0,0,0,0.55)',
          maxWidth: '86%',
          lineHeight: 1.15,
          letterSpacing: '-0.02em',
          whiteSpace: 'pre-line',
        }}
      >
        {clip.text || clip.name}
      </div>
    </AbsoluteFill>
  );
};

/** Undo/redo restores the previous clip objects by reference, so memoising here
 *  turns a history step into a no-op for every clip that did not change - 
 *  without it, one Ctrl+Z rebuilds every video element on the timeline. */
const TextOverlay = React.memo(TextOverlayBase);

/**
 * Applies a clip's transitions. Sits inside the Sequence, so `useCurrentFrame`
 * is already clip-relative: frame 0 is the clip's own first frame, including
 * the handle frames the transition borrowed.
 */
const Transitioned: React.FC<{ joins: Joins; length: number; children: React.ReactNode }> = ({
  joins,
  length,
  children,
}) => {
  const frame = useCurrentFrame();
  let style: React.CSSProperties = {};

  if (joins.inKind && joins.inFrames > 0 && frame < joins.inFrames) {
    style = incomingStyle(joins.inKind, frame / joins.inFrames);
  } else if (joins.outKind && joins.outFrames > 0 && frame > length - joins.outFrames) {
    style = outgoingStyle(joins.outKind, (frame - (length - joins.outFrames)) / joins.outFrames);
  }

  return <AbsoluteFill style={style}>{children}</AbsoluteFill>;
};

/**
 * Framing transform for a clip's picture.
 *
 * `posX`/`posY` are fractions of the canvas, so they are applied as percentage
 * translations - percentages on `translate` resolve against the element's own
 * box, which here is the full frame. That keeps a saved position looking the
 * same whether the project renders at 720p or 4K.
 *
 * Returns undefined for an untransformed clip so the element keeps its
 * original style object and React has nothing new to diff.
 */
function framingStyle(
  clip: TimelineClip,
  localFrame = 0,
): React.CSSProperties | undefined {
  return framingCss(sampleTransformAt(clip, localFrame));
}

/**
 * Soft edges kill the click at a cut. Picture-transition handles stay silent
 * so two video soundtracks do not stack while the shots overlap.
 */
function audioJoinGain(
  local: number,
  length: number,
  joins: Joins | undefined,
  base: number,
): number {
  if (base <= 0) return 0;
  let g = base;
  const inF = joins?.inFrames || 0;
  const outF = joins?.outFrames || 0;
  if (inF > 0 && local < inF) {
    const p = Math.max(0, Math.min(1, local / inF));
    const e = ease(p);
    if (joins?.inKind === 'fade') g *= Math.max(0, e * 2 - 1);
    else g *= e;
  }
  if (outF > 0 && local > length - outF) {
    const p = Math.max(0, Math.min(1, (local - (length - outF)) / outF));
    const e = ease(p);
    if (joins?.outKind === 'fade') g *= Math.max(0, 1 - e * 2);
    else g *= 1 - e;
  }
  return g;
}

function playbackVolume(
  clip: TimelineClip,
  opts?: { headroom?: number; bodyFrames?: number; joins?: Joins; seqLength?: number },
): VolumeProp {
  const base = clip.volume ?? 1;
  if (base <= 0) return 0;
  const body = Math.max(1, opts?.bodyFrames ?? clip.durationFrames);
  const head = Math.max(0, opts?.headroom ?? 0);
  const joins = opts?.joins;
  const seqLen = opts?.seqLength;
  const fade = body >= 8 ? 1 : 0;
  // Fades and volume keys (src/edit/clipGain.ts); an edge a transition owns
  // keeps the transition curve, exactly as the export does.
  const shaped = hasAudioEnvelope(clip);
  const envOpts = { skipIn: (joins?.inFrames || 0) > 0, skipOut: (joins?.outFrames || 0) > 0 };
  const envelope = (frame: number) => (shaped ? clipEnvelopeGain(clip, frame - head, envOpts) : 1);
  return (frame: number) => {
    if (joins && seqLen != null) {
      return audioJoinGain(frame, seqLen, joins, base) * envelope(frame);
    }
    if (head > 0 && (frame < head || frame >= head + body)) return 0;
    const local = frame - head;
    const env = envelope(frame);
    if (fade < 1) return base * env;
    if (local < fade) return ((base * (local + 1)) / fade) * env;
    if (local > body - fade) return ((base * Math.max(0, body - local)) / fade) * env;
    return base * env;
  };
}

function sourceEndFrame(clip: TimelineClip) {
  const rate = clip.playbackRate && clip.playbackRate > 0 ? clip.playbackRate : 1;
  return clip.trimBefore + Math.max(1, Math.round(clip.durationFrames * rate));
}

const MediaClipBase: React.FC<{
  clip: TimelineClip;
  originalSrc?: string;
  audioHeadroom?: number;
  audioBodyFrames?: number;
  audioJoins?: Joins;
  audioSeqLength?: number;
}> = ({ clip, originalSrc, audioHeadroom = 0, audioBodyFrames, audioJoins, audioSeqLength }) => {
  const { fps, width: layerWidth, height: layerHeight } = useVideoConfig();
  const localFrame = useCurrentFrame();
  const { isRendering } = useRemotionEnvironment();
  const [failedSrc, setFailedSrc] = React.useState<string | null>(null);
  const videoSrc = failedSrc === clip.src && originalSrc ? originalSrc : clip.src;
  const mediaHeld = useSyncExternalStore(subscribeMediaHold, isMediaHeld, () => false);
  const previewMuted = useSyncExternalStore(subscribePreviewAudioMute, isPreviewAudioMuted, () => false);
  const sourceSilent = React.useContext(SilentAssetsContext).has(clip.assetId || '');
  if (mediaHeld && (clip.kind === 'video' || clip.kind === 'audio' || clip.kind === 'image')) {
    return <AbsoluteFill style={{ backgroundColor: '#000' }} />;
  }
  if (clip.kind === 'text') return clip.preset ? <CardOverlay clip={clip} /> : <TextOverlay clip={clip} />;

  if (clip.kind === 'image' && (clip.src || originalSrc)) {
    // Prefer the on-disk file URL. Remotion's <Img> delayRender often never
    // resolves for file:// stills in the Electron player, leaving a blank
    // frame - a plain <img> paints the same URL the media bin already shows.
    const imageSrc =
      (failedSrc === clip.src ? originalSrc : null) ||
      originalSrc ||
      clip.src;
    return (
      <AbsoluteFill style={framingStyle(clip, localFrame)}>
        <LookLayer clip={clip} width={layerWidth} height={layerHeight} frame={localFrame}>
          <img
            src={imageSrc!}
            alt=""
            draggable={false}
            style={{ width: '100%', height: '100%', objectFit: 'contain', display: 'block' }}
            onError={() => {
              if (originalSrc && imageSrc !== originalSrc) setFailedSrc(clip.src || imageSrc!);
            }}
          />
        </LookLayer>
      </AbsoluteFill>
    );
  }

  if (clip.kind === 'video' && clip.src) {
    // Only a video whose own sound is in the mix may hold the transport on a
    // decoder wait. A muted picture that is late keeps its last frame and
    // catches up; holding for it stopped and restarted the narration at every
    // slow seek. Muted picture also stays out of WebAudio. A file with no
    // sound track counts as muted even at volume 1: silent renders held the
    // whole transport every few frames and restarted the music each time.
    const audible = !clip.freeze && (clip.volume ?? 1) > 0 && (isRendering || (!previewMuted && !sourceSilent));
    const video = (
      <GuardedPreviewVideo
        sourceStart={clip.trimBefore / fps}
        sourceEnd={(clip.trimBefore + (clip.freeze ? 1 : clip.durationFrames * (clip.playbackRate || 1))) / fps}
        ref={audible ? markContextMedia : undefined}
        src={videoSourceRange(
          videoSrc!,
          clip.trimBefore,
          clip.durationFrames,
          clip.playbackRate || 1,
          fps,
          clip.freeze,
          isRendering,
        )}
        data-timeline-clip={clip.id}
        data-source-start={clip.trimBefore / fps}
        data-source-end={(clip.trimBefore + (clip.freeze ? 1 : clip.durationFrames * (clip.playbackRate || 1))) / fps}
        onError={() => { if (originalSrc && originalSrc !== clip.src) setFailedSrc(clip.src!); }}
        trimBefore={clip.trimBefore}
        playbackRate={clip.playbackRate || 1}
        pauseWhenBuffering={!isRendering && audible}
        useWebAudioApi={audible}
        muted={!audible}
        data-audio-output={audible ? 'context' : undefined}
        // Remotion compares source seconds. Keep the tolerance at 100ms of
        // timeline time even at 8x, or every decoded frame triggers a seek.
        acceptableTimeShiftInSeconds={Math.max(0.1, 0.1 * (clip.playbackRate || 1))}
        volume={audible ? playbackVolume(clip, { headroom: audioHeadroom, bodyFrames: audioBodyFrames, joins: audioJoins, seqLength: audioSeqLength }) : 0}
        style={{ width: '100%', height: '100%', objectFit: 'cover' }}
      />
    );
    return (
      <AbsoluteFill style={{ backgroundColor: isRendering ? '#000' : undefined }}>
        {/* The transform sits on an inner layer, not this one: the black
            backdrop must stay pinned to the frame so scaling down reveals
            black rather than whatever is on the track underneath. */}
        <AbsoluteFill style={framingStyle(clip, localFrame)}>
          {/* Filter, video effects and mask sit inside the framing transform:
              they belong to the picture and move and scale with it, which is
              also where the export applies them (before placing on canvas). */}
          <LookLayer clip={clip} width={layerWidth} height={layerHeight} frame={localFrame}>
            {/* Freezing at the sequence's own frame 0 pins the picture to whatever
                `trimBefore` points at, so the still is exactly the frame the user
                froze on rather than one decoded a little later. */}
            {clip.freeze ? <Freeze frame={0}>{video}</Freeze> : video}
            {/* No grey/dim overlay - freeze shows true frame colors. */}
          </LookLayer>
        </AbsoluteFill>
      </AbsoluteFill>
    );
  }

  if (clip.kind === 'audio' && clip.src) {
    // Preview speech is scheduled by TimelineAudioEngine so the first words
    // are not eaten by a late Sequence mount. Export still uses MediaAudio.
    if (!isRendering) return null;
    const audioSrc = failedSrc === clip.src && originalSrc ? originalSrc : clip.src;
    return (
      <MediaAudio
        src={audioSrc}
        trimBefore={clip.trimBefore}
        trimAfter={sourceEndFrame(clip)}
        playbackRate={clip.playbackRate || 1}
        volume={playbackVolume(clip, { headroom: audioHeadroom, bodyFrames: audioBodyFrames, joins: audioJoins, seqLength: audioSeqLength })}
        onError={() => {
          if (originalSrc && originalSrc !== clip.src) setFailedSrc(clip.src!);
          return 'fallback';
        }}
        fallbackHtml5AudioProps={{
          pauseWhenBuffering: false,
          useWebAudioApi: false,
          acceptableTimeShiftInSeconds: 0.25,
        }}
      />
    );
  }

  return (
    <AbsoluteFill
      style={{
        background: `linear-gradient(135deg, ${clip.color || '#3dd6c6'}33, #0b0f14)`,
        justifyContent: 'center',
        alignItems: 'center',
        color: '#d7e2ef',
        fontFamily: 'Outfit, sans-serif',
        fontSize: 28,
      }}
    >
      {clip.name}
    </AbsoluteFill>
  );
};

const MediaClip = React.memo(MediaClipBase);

/** Asset ids whose probe found no audio stream (unprobed files stay audible). */
const SilentAssetsContext = React.createContext<ReadonlySet<string>>(new Set());

/** Missing picture handles hold the valid edge without advancing the incoming shot early. */
const TransitionPicture: React.FC<{
  clip: TimelineClip; originalSrc?: string; head: number; tail: number; joins: Joins;
}> = ({ clip, originalSrc, head, tail, joins }) => {
  const rate = clip.playbackRate || 1;
  const held = clip.freeze || clip.kind === 'image';
  const before = held ? 0 : Math.max(0, Math.min(head, joins.inHandleFrames ?? head, Math.floor(clip.trimBefore / rate)));
  const after = held ? 0 : Math.max(0, Math.min(tail, joins.outHandleFrames ?? tail));
  const headHold = head - before, tailHold = tail - after;
  const live = { ...clip, trimBefore: Math.max(0, clip.trimBefore - Math.round(before * rate)),
    durationFrames: clip.durationFrames + before + after,
    keyframes: clip.keyframes?.map(key => ({ ...key, at: key.at + before })) };
  return <>
    {headHold > 0 && <Sequence from={0} durationInFrames={headHold}>
      <Freeze frame={0}><MediaClip clip={{ ...live, freeze: true, volume: 0 }} originalSrc={originalSrc} /></Freeze>
    </Sequence>}
    <Sequence from={headHold} durationInFrames={live.durationFrames} premountFor={headHold}>
      <MediaClip clip={live} originalSrc={originalSrc} audioHeadroom={before} audioBodyFrames={clip.durationFrames} />
    </Sequence>
    {tailHold > 0 && <Sequence from={headHold + live.durationFrames} durationInFrames={tailHold}>
      <Freeze frame={live.durationFrames - 1}>
        <MediaClip clip={{ ...live, trimBefore: live.trimBefore + (held ? 0 : Math.round((live.durationFrames - 1) * rate)),
          freeze: true, volume: 0 }} originalSrc={originalSrc} />
      </Freeze>
    </Sequence>}
  </>;
};

/** One clip must not tear down the whole preview (Remotion's default ). */
class ClipErrorBoundary extends React.Component<
  { children: React.ReactNode },
  { failed: boolean }
> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  componentDidCatch(error: Error) {
    const w = window as Window & { __cuetwinPlayerError?: string; __cuetwinPlayerErrorStack?: string };
    w.__cuetwinPlayerError = error.message || String(error);
    w.__cuetwinPlayerErrorStack = error.stack;
  }
  render() {
    if (this.state.failed) return null;
    return this.props.children;
  }
}

function PlaybackAudioRuntime() {
  usePlaybackAudioRecovery();
  return null;
}

export const MainComposition: React.FC<CompositionProps> = React.memo(({
  clips,
  assets,
  background,
  transitions = [],
  tracks = [],
  canvasWidth,
}) => {
  const { width, fps } = useVideoConfig();
  const { isRendering } = useRemotionEnvironment();
  const designWidth = canvasWidth || width;
  /**
   * How long an incoming clip gets to open its file, seek and decode before
   * the cut reaches it.
   *
   * This was a flat 15 frames, which is a quarter of a second on the 60fps
   * captures this app records - far too little for a cold decoder, so the
   * monitor held the outgoing frame well into the new shot. Measured over a
   * 24-clip timeline of 3838x2158/60 recordings: at 15 frames the picture was
   * frozen for a median 458ms at every cut; at 1.5 seconds' worth, 66ms. On a
   * preview proxy either value shows no freeze, so this only ever pays for
   * clips still on their original - but that is exactly when it is needed.
   * Remotion only mounts the premounting and active sequences, so the cost is
   * one extra warm decoder, not one per clip.
   */
  const picturePremount = isRendering ? 180 : Math.max(15, Math.round(fps * 1.5));
  const originals = React.useMemo(() => {
    const map = new Map<string, string>();
    for (const asset of assets) {
      if (!asset.path) continue;
      map.set(asset.id, fileUrlFromPath(asset.path));
    }
    return map;
  }, [assets]);
  const silentAssets = React.useMemo(
    () => new Set(assets.filter((asset) => asset.probed && asset.hasAudio === false).map((asset) => asset.id)),
    [assets],
  );
  // Work out, per clip, how many frames each end has to be extended by and
  // which effect to run there. Ordering matters: a clip that is transitioning
  // *in* has to paint over the one it is replacing, so it is rendered after.
  const joins = new Map<string, Joins>();
  for (const t of transitions) {
    const half = Math.floor(t.durationFrames / 2);
    if (half < 1) continue;
    const out = joins.get(t.fromClipId) || { inFrames: 0, outFrames: 0 };
    out.outKind = t.kind;
    out.outFrames = t.durationFrames;
    out.outHandleFrames = t.fromHandleFrames;
    joins.set(t.fromClipId, out);
    const inc = joins.get(t.toClipId) || { inFrames: 0, outFrames: 0 };
    inc.inKind = t.kind;
    inc.inFrames = t.durationFrames;
    inc.inHandleFrames = t.toHandleFrames;
    joins.set(t.toClipId, inc);
  }

  // Track stack first (V2 over V1). Then incoming transition halves last so
  // the new shot mixes over the old one on the same row.
  const ordered = sortClipsForPaint(clips, tracks).sort((a, b) => {
    if (a.trackId !== b.trackId) return 0;
    const ai = joins.get(a.id)?.inFrames ? 1 : 0;
    const bi = joins.get(b.id)?.inFrames ? 1 : 0;
    return ai - bi;
  });

  return (
    <CanvasWidthContext.Provider value={designWidth}>
    <SilentAssetsContext.Provider value={silentAssets}>
    <AbsoluteFill style={{ backgroundColor: background || '#0b0f14' }}>
      <ClipErrorBoundary>
        <PlaybackAudioRuntime />
        {!isRendering ? (
          <TimelineAudioEngine
            clips={ordered.filter((clip) => clip.kind === 'audio')}
            originalSrcByAssetId={originals}
            transitions={transitions}
          />
        ) : null}
      </ClipErrorBoundary>
      <PreviewFrameProvider clips={ordered}>
      {clips.length === 0 && (
        <AbsoluteFill
          style={{
            backgroundColor: background || '#0b0f14',
            justifyContent: 'center',
            alignItems: 'center',
            color: '#6b7c90',
            fontFamily: 'Outfit, sans-serif',
            fontSize: 22,
            letterSpacing: '0.04em',
          }}
        >
          Drop media onto the timeline to start
        </AbsoluteFill>
      )}
      {ordered.map((clip) => {
        const j = joins.get(clip.id);

        // Text never transitions. Plain audio (no join) stays on TimelineAudioEngine in preview.
        if (clip.kind === 'text' || (!j && clip.kind === 'audio')) {
          if (clip.kind === 'audio' && !isRendering) return null;
          return (
            <Sequence
              key={clip.id}
              from={clip.startFrame}
              durationInFrames={clip.durationFrames}
              premountFor={clip.kind === 'audio' ? 0 : picturePremount}
              name={clip.name}
              layout={clip.kind === 'audio' ? 'none' : undefined}
            >
              <ClipErrorBoundary>
                <MediaClip clip={clip} originalSrc={originals.get(clip.assetId || '')} />
              </ClipErrorBoundary>
            </Sequence>
          );
        }

        if (!j) {
          return (
            <Sequence
              key={clip.id}
              from={clip.startFrame}
              durationInFrames={clip.durationFrames}
              premountFor={picturePremount}
              name={clip.name}
            >
              <ClipErrorBoundary>
                <MediaClip clip={clip} originalSrc={originals.get(clip.assetId || '')} />
              </ClipErrorBoundary>
            </Sequence>
          );
        }

        const headroom = Math.floor((j.inFrames || 0) / 2);
        const tailroom = Math.floor((j.outFrames || 0) / 2);
        const rate = clip.playbackRate || 1;
        const from = clip.startFrame - headroom;
        const seqFrom = Math.max(0, from);
        const clippedHead = clip.startFrame - seqFrom;
        const length = clip.durationFrames + clippedHead + tailroom;
        const shifted: TimelineClip = {
          ...clip,
          trimBefore: Math.max(0, clip.trimBefore - Math.round(clippedHead * rate)),
        };

        // Audio joins are volume envelopes only (no picture Transitioned wrapper).
        if (clip.kind === 'audio') {
          if (!isRendering) return null;
          return (
            <Sequence
              key={clip.id}
              from={seqFrom}
              durationInFrames={length}
              name={clip.name}
              layout="none"
            >
              <ClipErrorBoundary>
                <MediaClip
                  clip={shifted}
                  originalSrc={originals.get(clip.assetId || '')}
                  audioHeadroom={clippedHead}
                  audioBodyFrames={clip.durationFrames}
                  audioJoins={j}
                  audioSeqLength={length}
                />
              </ClipErrorBoundary>
            </Sequence>
          );
        }

        return (
          <Sequence
            key={clip.id}
            from={seqFrom}
            durationInFrames={length}
            premountFor={picturePremount}
            name={clip.name}
          >
            <Transitioned joins={j} length={length}>
              <ClipErrorBoundary>
                <TransitionPicture clip={clip} originalSrc={originals.get(clip.assetId || '')} head={clippedHead} tail={tailroom} joins={j} />
              </ClipErrorBoundary>
            </Transitioned>
          </Sequence>
        );
      })}
      </PreviewFrameProvider>
    </AbsoluteFill>
    </SilentAssetsContext.Provider>
    </CanvasWidthContext.Provider>
  );
});

/**
 * Only the titles and cards, over nothing: what the export's overlay pass and
 * the template thumbnails draw. Clips carry absolute frames, so the render
 * child can ask for any frame of the whole timeline.
 */
export type OverlayCompositionProps = {
  clips: TimelineClip[];
  canvasWidth?: number;
};

export const OverlayComposition: React.FC<OverlayCompositionProps> = ({ clips, canvasWidth }) => {
  const { width } = useVideoConfig();
  return (
    <CanvasWidthContext.Provider value={canvasWidth || width}>
      <AbsoluteFill style={{ backgroundColor: 'transparent' }}>
        {clips
          .filter((clip) => clip.kind === 'text' && clip.durationFrames > 0)
          .map((clip) => (
            <Sequence
              key={clip.id}
              from={clip.startFrame}
              durationInFrames={Math.max(1, clip.durationFrames)}
              premountFor={0}
              name={clip.name}
            >
              {clip.preset ? <CardOverlay clip={clip} /> : <TextOverlay clip={clip} />}
            </Sequence>
          ))}
      </AbsoluteFill>
    </CanvasWidthContext.Provider>
  );
};
