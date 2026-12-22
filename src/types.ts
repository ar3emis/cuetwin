export type MediaKind = 'video' | 'image' | 'audio';



/**

 * `compound` is a clip whose picture and sound come from another sequence

 * rather than from an asset - Filmora's compound clip. It carries no media of

 * its own; `flattenCompounds` expands it back into the clips it stands for

 * before anything renders it.

 */

export type ClipKind = 'video' | 'image' | 'audio' | 'text' | 'compound';



export type AspectPreset = '16:9' | '9:16' | '1:1' | '4:5' | '21:9';



export type ResolutionPreset = '720p' | '1080p' | '1440p' | '4K';



export type PlanTier = 'free' | 'pro';



/** A user-made bin in the media library. Membership is on MediaAsset.folderId. */

export interface MediaFolder {

  id: string;

  name: string;

  /** null = top level under the library root. */

  parentId: string | null;

  /** Sibling order within the same parent. */

  order: number;

}



/**
 * Exact words and voice used to synthesize a take. Stored on the asset (and
 * copied onto the timeline clip) so Audio can regenerate without Whisper.
 */
export type VoiceScriptSource = 'generated' | 'approved' | 'typed' | 'transcribed';

export interface MusicTimelineInput {
  fps: number;
  startFrame: number;
  endFrame: number;
  clips: Array<{ id: string; kind: string; name: string; path: string; startFrame: number; durationFrames: number; trimBefore: number; volume: number; playbackRate?: number; freeze?: boolean; isNarration: boolean }>;
}
export interface MusicCue {
  startFrame: number;
  endFrame: number;
  prompt: string;
  mood: string;
  reason: string;
  energy: number;
}
export interface MusicPlan {
  title: string;
  summary: string;
  prompt: string;
  bpm: number;
  keyScale: string;
  fps: number;
  startFrame: number;
  endFrame: number;
  cues: MusicCue[];
  sampledFrames?: number;
  observations?: Array<{ timelineSeconds: number; description: string; mood: string; energy: number }>;
}
export interface MusicGenerationMeta {
  kind: 'music';
  engine: string;
  model: string;
  visionModel: string;
  createdAt: number;
  plan: MusicPlan;
  duckNarration: boolean;
  cues: MusicCue[];
}
export interface SmartMusicConfig {
  provider: 'local' | 'elevenlabs';
  elevenLabsModel: 'music_v1' | 'music_v2' | 'music_v2_5';
  musicUrl: string;
  ollamaUrl: string;
  visionModel: string;
  runtimePath: string;
  musicModel: string;
  device: 'auto' | 'cpu' | 'cuda';
}
export interface SmartMusicStatus {
  ok: boolean;
  config: SmartMusicConfig;
  musicReady: boolean;
  elevenLabsReady: boolean;
  elevenLabsError?: string;
  visionReady: boolean;
  runtimeReady: boolean;
  models: Array<{ name: string; is_default?: boolean }>;
  engineRunning: boolean;
  engineError?: string;
  musicError?: string;
  visionError?: string;
  error?: string;
}
export interface SmartMusicResult {
  path: string;
  url: string;
  durationFrames: number;
  generation: MusicGenerationMeta;
}

export interface VoiceGenerationMeta {
  kind: 'voice';
  provider?: 'local' | 'elevenlabs';
  modelId?: string;
  requestId?: string;
  creditCost?: number;
  /** Words this WAV was synthesized from (one sentence when the take was split). */
    script: string;
    /** This mapping was saved for one clip/source window, not guessed from chunk count. */
    scriptScope?: 'clip';
  /** Whole voiceover when this file is one chunk of a longer job. */
  fullScript?: string;
  /**
   * Region of the source file these words were read from, when the script came
     * from detecting/editing a cut rather than the whole take. Reuse only while
     * it matches the clip's current source window.
   */
  scriptWindow?: { startSeconds: number; durationSeconds: number };
  chunkIndex?: number;
  chunkCount?: number;
  generationGroupId?: string;
  voiceId: string;
  voiceName?: string;
  scriptSource: VoiceScriptSource;
  temperature?: number;
  speed?: number;
  pauseMs?: number;
  candidates?: number;
  chunkRetries?: number;
  cfgStrength?: number;
  nfeStep?: number;
  topK?: number;
  topP?: number;
  repetitionPenalty?: number;
  seed?: number | null;
  createdAt: number;
}

export interface MediaAsset {

  id: string;

  name: string;

  kind: MediaKind;

  /**

   * Media-library folder this asset belongs to. null/undefined = library root

   * (visible under "All media" and when browsing the root).

   */

  folderId?: string | null;

  /** Original file on disk - what ffmpeg analyses. */

  path: string;

  /** What the Remotion preview plays (may be a remuxed proxy). */

  url: string;

  durationFrames: number;

  width?: number;

  height?: number;

  /** ffprobe avg_frame_rate - far below the recorded rate for variable-rate screen captures. */
  fps?: number;

  /** ffprobe r_frame_rate: the rate the file was recorded at (60 for a 60 fps capture). */
  frameRate?: number;

  hasAudio?: boolean;

  /** True once ffprobe has replaced the placeholder duration. */

  probed?: boolean;

  /**

   * Poster frame for the media card. Video posters are a JPEG (data URL or

   * cache file). Audio cards draw a spectrum from the waveform instead.

   * `thumbColor` is the fallback while a grab is still running.

   */

  thumbnailUrl?: string;

  /**
   * Live / in-flight screen recording shown in the media bin before the file
   * is finalized. 'recording' = capture running (live stills); 'saving' =
   * capture stopped, MP4 convert still in progress. Cleared when ready.
   */
  recordingStatus?: 'recording' | 'saving';

  /** Capture id while recordingStatus is set - matches beginCapture id. */
  captureId?: string;

  thumbColor: string;

  /** Script + voice used to generate this file, when it is a synthesized take. */
  voiceGeneration?: VoiceGenerationMeta;

  musicGeneration?: MusicGenerationMeta;

}



/** One transform key on a timeline clip (local frame + channels). */
/**
 * Curve for the segment that starts at a key and runs to the next key of the
 * same channel. Absent = linear (older projects). Preview and export share the
 * exact formulas (src/edit/easing.ts <-> electron/transformKeys.cjs).
 */
export type KeyEase = 'linear' | 'in' | 'out' | 'in-out';

export type TransformKeyframe = {
  /** Frame offset from the clip start (0 = in-point). */
  at: number;
  scale?: number;
  posX?: number;
  posY?: number;
  /** Degrees, clockwise, about the picture centre. */
  rotation?: number;
  /** 0-1. */
  opacity?: number;
  /** Crop from each edge, as a fraction of the frame (0-0.45). */
  cropL?: number;
  cropR?: number;
  cropT?: number;
  cropB?: number;
  /** Volume key: multiplier on the clip's volume (audio and video clips; see src/edit/clipGain.ts). */
  gain?: number;
  ease?: KeyEase;
  /** Set on the four keys a zoom region writes (see src/edit/zoomRegions.ts). */
  zoomId?: string;
  zoomRole?: 'start' | 'in' | 'out' | 'end';
  /** Region parameters, carried on its 'in' key so the region can be edited later. */
  zoom?: number;
  zoomX?: number;
  zoomY?: number;
};

export interface TimelineClip {

  id: string;

  assetId?: string;

  linkId?: string;

  /** Narration and picture edits that move together without sharing trim lengths. */
  syncGroupId?: string;
  kind: ClipKind;

  trackId: string;

  /**
   * Requested channel for clip placement. Auto-spill preserves this history;
   * existing clips stay on their current trackId when another lane opens.
   * User drags onto another channel update it. Undefined means "current
   * trackId is home" (legacy clips).
   */
  preferredTrackId?: string;

  name: string;

  startFrame: number;

  /** Length on the timeline. Already divided by playbackRate for sped-up clips. */

  durationFrames: number;

  trimBefore: number;

  trimAfter?: number;

  volume: number;

  /**
   * Audio ducking: while this clip plays, every other audio clip it overlaps
   * is lowered by this fraction (0.6 = 60% quieter). Set on the clip that
   * should be heard - usually narration. See src/edit/ducking.ts.
   */
  duck?: number;

  /** Audio fade-in / fade-out at the clip's edges, in timeline frames (src/edit/clipGain.ts). */
  fadeIn?: number;
  fadeOut?: number;

  /**

   * Source frames consumed per timeline frame. 1 = realtime, 4 = 4x faster.

   * `durationFrames` is the *timeline* length, so a 60-frame source region at

   * rate 4 occupies 15 timeline frames. Undefined is treated as 1.

   */

  playbackRate?: number;

  /** Why the editor chose this speed - shown in the timeline badge tooltip. */

  speedReason?: string;

  /**

   * Hold a single source frame for the clip's whole length - a still lifted out

   * of the footage, as Filmora's freeze frame does. The held frame is the one at

   * `trimBefore`, so freezing is just "split here, then stop advancing".

   */

  freeze?: boolean;

  /**

   * This video clip's own soundtrack has been lifted onto an audio track as a

   * separate clip, so the picture plays silent. Set alongside volume 0 so the

   * UI can tell "detached" from "turned down".

   */

  audioDetached?: boolean;

  /**

   * Compound clips only - the sequence this clip stands for. Its contents are

   * spliced in at render time, offset by this clip's own position and trim,

   * so a compound behaves on the parent timeline like any other clip.

   */

  sequenceId?: string;

  /**

   * Framing of the picture inside the canvas - Filmora's Transform.

   *

   * `scale` is a multiplier on the fitted size (1 = fill the frame as before).

   * `posX`/`posY` offset the centre, expressed as a fraction of the canvas so

   * the same numbers hold at any export resolution: 0.5 shifts by half a

   * frame width. All three are undefined on clips that were never transformed,

   * which is what keeps old projects rendering identically.

   */

  scale?: number;

  posX?: number;

  posY?: number;

  /**
   * Rotation (degrees clockwise), opacity (0-1) and crop (fraction of the
   * frame cut from each edge). Undefined = 0 / 1 / 0. Keyable like scale;
   * preview (Composition framingStyle) and export (transformKeys.cjs
   * styleFilters) draw them the same way.
   */
  rotation?: number;
  opacity?: number;
  cropL?: number;
  cropR?: number;
  cropT?: number;
  cropB?: number;

  /**
   * Filmora-style transform animation. Each entry is a key at a local frame
   * (`at` = 0 at clip start). Missing fields on a key leave that channel alone
   * for that instant; sampling lerps each channel independently.
   */
  keyframes?: TransformKeyframe[];

  /**
   * Filters and video effects from the Filters and VFX tabs, drawn in order.
   * Each id is an entry in src/effects/catalog.ts; ids this build does not
   * know are ignored rather than dropped, so a newer project still opens.
   */
  effects?: ClipEffect[];

  /** Shape mask from the Mask tab. */
  mask?: ClipMask;

  /** Text tab style for a plain title (src/effects/textLooks.ts). */
  textLook?: string;

  /** A caption cue made by Auto captions (src/edit/captions.ts): exported to SRT/VTT, restyled together. */
  caption?: boolean;

  text?: string;

  subtitle?: string;
  eyebrow?: string;
  titleStyle?: 'plain' | 'feature' | 'hero';
  textMotion?: 'rise' | 'slide' | 'scale' | 'typewriter' | 'none';
  animationFrames?: number;
  accentColor?: string;

  color?: string;

  fontSize?: number;

  /**
   * Designed overlay (end card, link card, product CTA, lower third) drawn by
   * CardOverlay instead of the plain title. Undefined keeps the plain title.
   */
  preset?: CardPreset;
  /** Rows of a card preset: link handles, promo lines, credits. */
  items?: CardItem[];
  /** Where a card sits on the canvas; presets choose a sensible default. */
  cardPosition?: 'left' | 'center' | 'right';

  src?: string;

  /** Copy of the asset's synthesis mapping so a take still knows its script if the bin card is missing. */
  voiceGeneration?: VoiceGenerationMeta;
  musicGeneration?: MusicGenerationMeta;

}



export type CardPreset = 'endcard' | 'linkcard' | 'ctacard' | 'lowerthird';

/** One filter or video effect on a clip. */
export interface ClipEffect {
  id: string;
  /** Strength, 0-1. On/off effects are always 1. */
  amount: number;
}

/**
 * Filmora-style shape mask on a clip's picture (the Mask tab). Geometry is in
 * fractions of the picture, like posX/posY, so it holds at any resolution;
 * the preview (src/effects/mask.ts) and the export (electron/render.cjs
 * maskGraph) draw the same shape from these numbers.
 */
export interface ClipMask {
  shape: 'rectangle' | 'circle';
  /** Centre offset from the picture centre: fractions of its width / height. */
  x: number;
  y: number;
  /** Size: fractions of the picture's width / height. */
  width: number;
  height: number;
  /** Degrees, clockwise. */
  rotation: number;
  /** Rectangle corner radius as a fraction of the shorter side, 0-0.5. */
  radius: number;
  /** Edge softness: Gaussian sigma as a fraction of picture width. */
  feather: number;
  /** How completely the outside is hidden, 0-1 ('hide' only). */
  opacity: number;
  /** Keep the outside and hide (or blur) the inside instead. */
  invert: boolean;
  /** What becomes of the outside: hidden, or the same picture blurred. */
  outside: 'hide' | 'blur';
  /** Blur strength for a blurred outside, as a fraction of picture width. */
  blur: number;
}

/** One row inside a card preset: `icon` names a built-in glyph (linkedin, x, artstation, instagram, patreon, youtube, link). */
export interface CardItem {
  icon?: string;
  label?: string;
  value?: string;
}

/**
 * A clip stored inside a template: everything a timeline clip carries except
 * what only makes sense inside one project (ids, track, linked media).
 * `startFrame` is relative to the template's own frame 0.
 */
export type TemplateClip = Omit<
  TimelineClip,
  'id' | 'trackId' | 'assetId' | 'src' | 'linkId' | 'sequenceId' | 'syncGroupId' | 'voiceGeneration' | 'musicGeneration'
>;

/**
 * A reusable overlay (titles and cards) that lives outside any project, so the
 * same end card can be dropped into every video. Built-ins ship with the app;
 * user templates are saved under the CueTwin data folder.
 */
export interface TimelineTemplate {
  id: string;
  name: string;
  description?: string;
  builtin?: boolean;
  createdAt: number;
  fps: number;
  durationFrames: number;
  clips: TemplateClip[];
}

/** What the export renders on top of the picture: the flattened text clips at canvas size. */
export interface OverlayRenderPayload {
  width: number;
  height: number;
  fps: number;
  canvasWidth?: number;
  clips: TimelineClip[];
}

export type TransitionKind =
  | 'fade'
  | 'dissolve'
  | 'morph'
  | 'box'
  | 'wipe'
  | 'slide'
  | 'zoom'
  | 'fastzoom';



/**

 * A transition straddling the cut between two clips that touch on one track.

 *

 * Stored against the pair rather than on either clip because it belongs to the

 * join: deleting either side must take it with them, and both sides give up

 * frames to it. It is centred on the cut, so each clip lends half its length - 

 * which is why the timeline draws it overlapping both, and why the length is

 * clamped to the spare source ("handles") the two clips actually have.

 */

export interface Transition {

  id: string;

  kind: TransitionKind;

  /** The clip that ends at the cut. */

  fromClipId: string;

  /** The clip that begins at the cut. */

  toClipId: string;

  /** Total length across the cut, in timeline frames. */

  durationFrames: number;

}

/** A compound boundary may resolve to child shots on different source tracks. */
export type RenderTransition = Transition & {
  compoundBoundary?: boolean;
  /** Available picture handles in timeline frames; missing frames hold the shot's edge. */
  fromHandleFrames?: number;
  toHandleFrames?: number;
};



export interface Track {
  id: string;
  name: string;
  kind: 'video' | 'audio' | 'text';
  locked: boolean;
  muted: boolean;
  /** Video/text tracks only - hides the track from the preview and the render. */
  hidden?: boolean;
  /**
   * User renamed this channel. Auto-renumber after deletes skips it
   * (A2 will not become A1 if the user called it "Music").
   */
  customName?: boolean;
  /**
   * Magnet for this row. Undefined follows the global Magnet switch; true
   * forces this row on even when global is off; false forces it off even
   * when global is on (gaps stay, no ripple on this row).
   */
  magnet?: boolean;
}



/**

 * One editable timeline inside the project.

 *

 * The open sequence\'s contents live in the store\'s top-level `tracks` /

 * `clips` / `transitions`, which is what the timeline, the preview and the

 * exporter all read - so a sequence carries those fields only while it is

 * parked. Switching flushes the open one back here and loads the target,

 * which keeps every existing consumer working on "the timeline ?? unchanged.

 */

/** A per-track frame pin. Clips on this row that start at or after `frame`
 *  stay put when a gap to the left of the pin is closed. */
export interface TrackDivider {
  id: string;
  trackId: string;
  frame: number;
}

export interface Sequence {

  id: string;

  name: string;

  tracks: Track[];

  clips: TimelineClip[];

  transitions: Transition[];

  /** Absent in projects saved before track dividers existed. */
  dividers?: TrackDivider[];

  /**

   * Timeline sections reuse sequences under the hood. A section is a nested

   * timeline created from selected clips; the parent holds a compound clip that

   * points here. Absent or timeline = top-level timeline (the Main Section

   * when it is the root of the current tab strip).

   */

  role?: 'timeline' | 'section';

  /** Parent timeline (or parent section) this section belongs to. */

  parentSequenceId?: string;

  /** Playhead and zoom when this timeline was last left, restored on return. */
  view?: { playhead: number; zoom: number };

}



export interface ProjectSettings {

  fps: number;

  /**
   * True once the user picked the timeline rate themselves. Until then a new,
   * empty project adopts the frame rate of the first video clip placed on it.
   */
  fpsManual?: boolean;

  width: number;

  height: number;

  aspect: AspectPreset;

  resolution: ResolutionPreset;

  background: string;

  /** Local plan flag until website/Stripe attach. Free caps export at 1080p. */

  plan?: PlanTier;

}



/** Chat bubble for a voiceover script waiting on approve / regen / cancel. */
export type AIMessageKind = 'text' | 'script_draft';

export interface ScriptDraftMeta {
  status: 'pending' | 'approved' | 'cancelled' | 'superseded';
  /** Exact words that will be spoken on Approve. */
  script: string;
  /** Optional chat note shown above the editable script box. */
  intro?: string;
  voiceId?: string;
  voiceName?: string;
  startSeconds?: number;
  addToTimeline?: boolean;
  /** Timeline clips created when this draft was approved. */
  clipIds?: string[];
  assetIds?: string[];
  /** The draft the model was asked to rewrite; kept so an approval can be learned from. */
  source?: string;
  /** Which engine produced this draft. */
  origin?: { provider: string; model: string };
}

/** How the user submitted this turn from the composer (Regenerate must replay it). */
export type AIComposerAction = 'chat' | 'polish' | 'speech';

export interface AIMessage {

  /** Project that owned this turn; the conversation itself is shared across tabs. */
  projectPath?: string;

  id: string;

  role: 'user' | 'assistant' | 'system';

  content: string;

  timestamp: number;

  kind?: AIMessageKind;

  meta?: ScriptDraftMeta;

  /** User turns only: chat Send, Polish script, or Generate speech. */
  composerAction?: AIComposerAction;

}



export interface ExportJob {
  id?: string;
  status: 'idle' | 'queued' | 'preparing' | 'rendering' | 'done' | 'error' | 'cancelled';
  progress: number;
  message: string;
  outputPath?: string;
  fileName?: string;
  projectPath?: string;
  createdAt?: number;
  /** User hid this notice; the encode still runs. */
  hidden?: boolean;
  dismissed?: boolean;
}



export type ExportVideoCodec = 'h264' | 'hevc' | 'prores' | 'vp9';
export type ExportAudioCodec = 'aac' | 'opus' | 'pcm16' | 'pcm24';
export interface ExportCapabilities {
  ok: boolean;
  error?: string;
  video?: Record<ExportVideoCodec, { available: boolean; encoder: string | null }>;
  audio?: { aac: boolean; opus: boolean; pcm: boolean };
}

export interface MediaProbe {
  voiceGeneration?: VoiceGenerationMeta;

  ok: boolean;

  error?: string;

  path?: string;

  durationSeconds?: number;

  sizeBytes?: number;

  container?: string;

  width?: number;

  height?: number;

  fps?: number;

  /** Nominal (recorded) frame rate, ffprobe r_frame_rate. */
  frameRate?: number;

  videoCodec?: string;

  audioCodec?: string;

  hasVideo?: boolean;

  hasAudio?: boolean;

  sampleRate?: number;

}



export interface MediaPrepareResult {

  ok: boolean;

  error?: string;

  warning?: string;

  playablePath?: string;

  playableUrl?: string;

  remuxed?: boolean;

  proxied?: boolean;

  cached?: boolean;

  info?: MediaProbe;

}



export interface SilenceSegment {

  start: number;

  end: number;

  duration: number;

}



export interface SilenceAnalysis {

  ok: boolean;

  error?: string;

  path?: string;

  durationSeconds?: number;

  thresholdDb?: number;

  minSilenceSeconds?: number;

  minNonSpeechSeconds?: number;

  speechAware?: boolean;

  method?: string;

  wordCount?: number;

  warning?: string;

  silences?: Array<{ start: number; end: number }>;

  segments?: SilenceSegment[];

  /** Speech gate the envelope used (dBFS; adapts to room tone). */
  gateDb?: number;

  /** Room-tone level of the analysed window (dBFS). */
  noiseFloorDb?: number;

  /** Pauses at least minSilenceSeconds long (edges included). */
  pausesFound?: number;

  internalPausesFound?: number;

  /** Longest pause heard at any length, for the "nothing to cut" message. */
  longestPauseSeconds?: number;

  keptSeconds?: number;

  removedSeconds?: number;

}



export interface MotionAnalysis {

  ok: boolean;

  error?: string;

  path?: string;

  durationSeconds?: number;

  sceneThreshold?: number;

  changeCount?: number;

  /** Timestamps (seconds) where the picture visibly changed. */

  changes?: number[];

}



/**

 * Per-sample visual activity, split by screen region.

 *

 * `left`/`right` are mean absolute pixel change (0-255) against the previous

 * sample, normalised per region so the halves are comparable. `leftLuma` spots

 * an unrelated app going fullscreen over a normally-dark viewport.

 */

export interface ActivityAnalysis {

  ok: boolean;

  error?: string;

  path?: string;

  durationSeconds?: number;

  sampleFps?: number;

  splitX?: number;

  frameCount?: number;

  left?: number[];

  right?: number[];

  leftLuma?: number[];

  rightLuma?: number[];

}



/**

 * Brightness/saturation of a fixed identifying strip (a title bar, tab strip,

 * document header), per sample. Separates "which app / project is on screen"

 * in cases where motion alone cannot.

 */

export interface TitleBarAnalysis {

  ok: boolean;

  error?: string;

  path?: string;

  durationSeconds?: number;

  sampleFps?: number;

  region?: { x: number; y: number; w: number; h: number };

  frameCount?: number;

  brightness?: number[];

  saturation?: number[];

}



/** One tile of a timeline filmstrip: the source moment it shows, and where to load it. */

export interface ThumbnailTile {

  seconds: number;

  path: string;

  url?: string;

}



export interface ThumbnailStrip {

  ok: boolean;

  error?: string;

  path?: string;

  durationSeconds?: number;

  /** The span of source actually sampled. */

  startSeconds?: number;

  endSeconds?: number;

  /** Seconds between samples - they sit on absolute multiples of this. */

  step?: number;

  /** Pixel height the tiles were rendered at. */

  height?: number;

  /** Source width/height ratio, so the timeline can size tiles without measuring. */

  aspect?: number;

  thumbs?: ThumbnailTile[];

  /** Every tile was already on disk, so nothing was decoded for this request. */

  cached?: boolean;

}



/**

 * Amplitude envelope for the timeline waveform. `peaks` and `rms` are 0-1,

 * normalised against the file's loudest moment, one entry per equal slice of

 * the file's duration.

 */

export interface WaveformData {

  ok: boolean;

  error?: string;

  path?: string;

  durationSeconds?: number;

  buckets?: number;

  cached?: boolean;

  truncated?: boolean;

  peaks?: number[];

  rms?: number[];

}



export interface RenderClipSpec {
  id?: string;
  sourceDurationSeconds?: number;

  kind?: 'video' | 'audio';

  timelineStartSeconds?: number;

  /** Integer timeline position/length (frames at the payload's timelineFps). */
  timelineStartFrame?: number;
  timelineFrames?: number;

  freeze?: boolean;
  sourcePath: string;

  startSeconds: number;

  /** Source seconds consumed, before playbackRate is applied. */

  durationSeconds: number;

  playbackRate?: number;

  volume?: number;

  hasAudio?: boolean;

  /** Framing - see TimelineClip.scale/posX/posY. Absent means fill the frame. */

  scale?: number;

  posX?: number;

  posY?: number;

  rotation?: number;
  opacity?: number;
  cropL?: number;
  cropR?: number;
  cropT?: number;
  cropB?: number;

  /** A still, held for the clip's length rather than played. */
  still?: boolean;

  /** ffmpeg filters for this clip's filter and video effects. */
  effectFilters?: string[];

  /** Mask geometry; the exporter turns it into a filter graph. */
  mask?: ClipMask;

  /**
   * Composite this clip OVER the finished picture, keeping its mask as
   * transparency, instead of placing it in the picture run - there it would
   * replace whatever is underneath and paint its own outside black.
   */
  overlayPicture?: boolean;

  /** Row index, top row first: decides which composited clip lands on top. */
  trackRow?: number;

}



export interface RenderResult {

  ok: boolean;

  error?: string;

  outputPath?: string;

  encoder?: string;

  clipCount?: number;

  sizeBytes?: number;

  durationSeconds?: number;

  workDir?: string;

}



/** Every external assistant CLI reports its account in this one shape. */
export type AgentAuthBackend = 'claude' | 'cursor' | 'grok' | 'codex';

export interface AgentAuthStatus {

  ok: boolean;

  backend?: AgentAuthBackend;

  available?: boolean;

  loggedIn?: boolean;

  /** Signed-in identity, usually an email address. */
  account?: string;

  /** Plan or auth method, when the CLI reports one. */
  plan?: string;

  detail?: string;

  path?: string;

  error?: string;

}

/** One step of a sign-in: the link, a prompt for a code, or the final account. */
export interface AgentSignInEvent {

  sessionId: string;

  backend: AgentAuthBackend;

  phase: 'starting' | 'url' | 'output' | 'prompt' | 'done' | 'error';

  url?: string;

  text?: string;

  prompt?: string;

  status?: AgentAuthStatus | null;

  loggedIn?: boolean;

  error?: string;

}

export interface ClaudeAuthStatus extends AgentAuthStatus {

  email?: string;

  authMethod?: string;

  subscriptionType?: string;

  orgName?: string;

}



export interface AgentRunResult {

  ok: boolean;

  text: string;

  error?: string;

  backend?: string;

  model?: string;

}



/**

 * What a progress line represents, so the chat can style the agent's reasoning

 * differently from the tools it runs and from plain status chatter.

 */

export type ProgressKind = 'thinking' | 'tool' | 'status';



/** A recording that has been finished into a file on disk. */

export interface CaptureResult {

  ok: boolean;

  path?: string;

  name?: string;

  durationSeconds?: number;

  width?: number;

  height?: number;

  convertedToMp4?: boolean;

  /** True when this was finished from a recording a crash interrupted. */

  recovered?: boolean;

  startedAt?: number;

  /** Project this take was started under. */
  projectPath?: string;

  error?: string;

}



/** Where the voice engine is in its startup, which begins at app launch. */

export interface VoiceEngineState {

  status: 'idle' | 'starting' | 'ready' | 'error';

  message: string;

  error: string | null;

  backendUrl: string;

}

export interface AppUpdateInfo {
  id: string;
  title: string;
  notes: string;
  createdAt?: string;
  /** 'installer' = a verified GitHub release installer (public beta); absent = locally staged build. */
  kind?: 'installer';
  version?: string;
}


/** In-app bug report (Help > Report a Bug). Reports become public GitHub issues. */
export type AIModelInfo = {
  id: string;
  tier: string;
  label: string;
  feature: string;
  baseModel: string;
  file: string;
  bytes: number;
  source: string;
  license: string;
  licenseUrl: string;
  required: boolean;
  installed: boolean;
  path: string | null;
  status: 'installed' | 'missing' | 'downloading' | 'verifying' | 'paused' | 'error';
  received: number;
  error: string | null;
};

export type AIModelStoreStatus = {
  models: AIModelInfo[];
  downloadDir: string;
  requiredMissing: boolean;
  dismissed: boolean;
};

export type BugReportDraft = {
  title: string;
  description: string;
  steps?: string;
  expected?: string;
  /** Private: kept by the CueTwin team, never published. */
  contactEmail?: string;
};
export type BugReportPrepared =
  | {
      ok: true;
      id: string;
      endpoint: string;
      payload: Record<string, unknown> & { title: string; description: string; logsTail?: string };
      screenshotDataUrl: string | null;
      screenshotBytes: number;
      contactEmail: string | null;
      preview: { title: string; body: string; labels: string[] };
    }
  | { ok: false; error: string };
export type BugReportSendResult = {
  ok: boolean;
  id?: string;
  status?: number;
  issueNumber?: number;
  issueUrl?: string | null;
  dryRun?: boolean;
  preview?: { title: string; body: string; labels: string[] };
  error?: string;
  retryable?: boolean;
  retryAfter?: number;
  queued?: boolean;
};

export interface AppUpdateStatus {
  ready: boolean;
  packaged: boolean;
  /** Corner Install bar is already on screen - hide the in-app banner. */
  externalPrompt?: boolean;
  update?: AppUpdateInfo | null;
  error?: string;
}



declare global {

  interface Window {

    cuetwin?: {

      openMedia: (filters?: unknown) => Promise<

        Array<{ path: string; name: string; url: string; ext: string }>

      >;

      /** Pick a folder and return every video file found inside it. */

      openFolder: () => Promise<Array<{ path: string; name: string; url: string; ext: string }>>;

      /** Recursively list video files under a dropped folder path. */

      listVideos: (dirPath: string) => Promise<Array<{ path: string; name: string; url: string; ext: string }>>;

      /** Resolve an Electron drag/drop File to its original local path. */

      getPathForFile: (file: File) => string;

      saveExport: (
        opts?:
          | string
          | {
              defaultName?: string;
              fileName?: string;
              defaultPath?: string;
              projectPath?: string;
              format?: string;
            },
      ) => Promise<string | null>;

      suggestExportPath: (payload: { projectPath?: string; format?: string; fileName?: string; timelineName?: string }) => Promise<{ ok: boolean; path?: string; folder?: string; fileName?: string; projectName?: string; error?: string }>;

      warmExportEncoder: () => Promise<{ ok: boolean; encoder?: string; error?: string }>;

      /** Which export codecs this machine's ffmpeg can actually encode (test-encoded once). */
      exportCapabilities?: () => Promise<ExportCapabilities>;

      /**
       * Project files are guarded in main: a write may not drop a timeline the
       * file holds unless it is listed in `dropSequenceIds` (the user deleted
       * it), or `replace` says the user chose to overwrite that file (Save As).
       */
      writeFile: (
        filePath: string,
        dataBase64: string,
        options?: { dropSequenceIds?: string[]; replace?: boolean },
      ) => Promise<{ ok: boolean; path?: string; error?: string }>;

      getAppInfo: () => Promise<{ name: string; version: string; platform: string }>;

      /** A project handed in via argv or CUETWIN_OPEN_PROJECT; null when none. */

      bootstrapProject: () => Promise<

        { ok: true; path: string; project: import('./edit/loadProject').ProjectFile }

        | { ok: false; error: string }

        | null

      >;

      /** Prompt for a project file. Null when the user cancels. */

      openProjectFile: () => Promise<

        { ok: true; path: string; project: import('./edit/loadProject').ProjectFile }

        | { ok: false; error: string }

        | null

      >;

      openRecentProject: (filePath: string) => Promise<

        { ok: true; path: string; project: import('./edit/loadProject').ProjectFile }

        | { ok: false; error: string }

      >;

      /** Prompt for where to save the current project. Null when the user cancels. */

      saveProjectFile: (defaultName?: string) => Promise<string | null>;

      exportProjectPack: (payload: { jobId: string; projectPath: string; project: import('./store/projectStore').ProjectSnapshot }) => Promise<
        { ok: true; path: string; fileCount: number } | { ok: false; cancelled?: boolean; error?: string }
      >;
      importProjectPack: (payload: { jobId: string }) => Promise<
        { ok: true; path: string; dir: string; fileCount: number; project: import('./store/projectStore').ProjectSnapshot }
        | { ok: false; cancelled?: boolean; error?: string }
      >;
      cancelProjectPack: (jobId: string) => Promise<void>;
      onProjectPackProgress: (handler: (progress: { jobId: string; phase: string; progress: number; fileName: string; bundleName: string; message?: string }) => void) => () => void;

      setRecentProjects: (projects: Array<{ path: string; name: string; openedAt: number }>) => void;

      listRecentProjects: () => Promise<{ ok: boolean; projects: Array<{ path: string; name: string; openedAt: number }>; error?: string }>;

      rememberRecentProject: (payload: { path: string; name?: string }) => Promise<{ ok: boolean; projects: Array<{ path: string; name: string; openedAt: number }>; error?: string }>;

      /** Workspaces (folders of project tabs) from workspaces.json in AppData. */
      getWorkspaces?: () => Promise<{ ok: boolean; session: import('./workspaces').WorkspacesFile | null; error?: string }>;
      setWorkspaces?: (payload: import('./workspaces').WorkspacesFile) => Promise<{ ok: boolean; error?: string }>;

      listOpenAIModels: () => Promise<{ ok?: boolean; models: Array<{ id: string; label: string; api?: boolean }>; source?: string; signedIn?: boolean; note?: string; error?: string }>;
      listClaudeModels: (options: { transport: 'cli' | 'api'; binPath?: string; apiKey?: string; baseUrl?: string }) => Promise<{ ok?: boolean; models: Array<{ id: string; label: string }>; source?: string; error?: string }>;
      loadChatHistory?: () => Promise<{ ok: boolean; history: { version: 1; savedAt: number; messages: AIMessage[] } | null }>;
      saveChatHistory?: (history: { version: 1; savedAt: number; messages: AIMessage[] }) => Promise<{ ok: boolean; error?: string }>;

      onMenuAction: (

        handler: (payload: {

          action:

            | 'import'

            | 'new-project'

            | 'open-project'

            | 'open-recent'

            | 'save-project'

            | 'save-project-as'
            | 'export-project-pack'
            | 'import-project-pack'

            | 'record-screen'

            | 'toggle-record'

            | 'pause-record'

            | 'record-voice'
            | 'keyboard-shortcuts'
            | 'open-settings'
            | 'project-backups'

            | 'reveal-project'

            | 'choose-projects-root'
            | 'media-toggle'
            | 'media-play'
            | 'media-pause'
            | 'check-for-updates'
            | 'report-bug'
            | 'model-setup'
            | 'script-add-pause';

          path?: string;
          /** script-add-pause: the preset picked in the script box's right-click menu. */
          seconds?: number;
          ready?: boolean;
          inApp?: boolean;
          update?: AppUpdateInfo | null;
          message?: string;

        }) => void,

      ) => () => void;

      /** Main process wants to quit/close - renderer must confirm, save, or cancel. */

      onCloseRequest: (handler: () => void) => () => void;

      confirmClose: () => void;

      cancelClose: () => void;



      /**

       * Project folders. A project is a directory holding the edit plus

       * `recordings/`, `voiceover/`, `media/` and `exports/`, created under a

       * root the user chooses, so a project moves and backs up as one thing.

       */

      projectsRoot: () => Promise<{ root: string; default: string; subfolders: string[] }>;

      chooseProjectsRoot: () => Promise<{ ok: boolean; root?: string; error?: string; cancelled?: boolean }>;

      /** A workspace's folder that holds its projects, made on first use. */
      createWorkspaceFolder?: (name: string) => Promise<{ ok: boolean; dir?: string; error?: string }>;

      /** `parentDir`: the workspace folder to create it in (default: the projects root). */
      createProject: (payload: { name: string; snapshot: unknown; parentDir?: string }) => Promise<{

        ok: boolean;

        path?: string;

        dir?: string;

        name?: string;

        folders?: Record<string, string>;

        error?: string;

      }>;

      /** Rename the open project in place (folder + file). Same project, new name. */

      renameProject: (payload: { path: string; name: string }) => Promise<{

        ok: boolean;

        path?: string;

        dir?: string;

        previousDir?: string;

        name?: string;

        folders?: Record<string, string>;

        error?: string;

      }>;

      setWindowTitle: (title: string) => Promise<{ ok: boolean }>;

      projectFolders: (projectPath: string) => Promise<Record<string, string>>;

      revealProject: (target: string) => Promise<{ ok: boolean; path?: string; error?: string }>;

      /** Open Explorer/Finder with this file selected. */

      revealInFolder: (filePath: string) => Promise<{ ok: boolean; error?: string }>;

      /** Copy an imported file into the project's own media folder. */

      adoptIntoProject: (payload: { projectPath: string; sourcePath: string; kind?: string }) => Promise<{

        ok: boolean;

        path: string;

        copied: boolean;

        error?: string;

      }>;



      /** Displays and windows available to record, each with a still to identify it. */

      captureSources: () => Promise<{

        ok: boolean;

        sources: Array<{

          id: string;

          name: string;

          kind: 'screen' | 'window';

          thumbnail: string | null;

          icon: string | null;

          width: number | null;

          height: number | null;

          primary: boolean;

        }>;

        error?: string;

      }>;

      /**

       * Recording is streamed rather than handed over at the end: begin opens a

       * file, every chunk is appended as it arrives, and finish converts it. A

       * crash mid-recording therefore costs the last second, not the whole take.

       */

      beginCapture: (payload: {

        projectPath: string;

        name: string;

        container: string;

        fps: number;

        quality: string;

        folderId?: string | null;

        /** Screen source id ("screen:..."): main samples the cursor for auto zoom. */
        sourceId?: string;

      }) => Promise<{ ok: boolean; id?: string; file?: string; error?: string }>;

      /** Tell main the take paused/resumed so the cursor track keeps footage time. */
      captureCursorPause?: (payload: { id: string; paused: boolean }) => void;

      /** Cursor track recorded beside a screen recording (null when there is none). */
      cursorTrack?: (mediaPath: string) => Promise<{
        ok: boolean;
        track?: { version: number; samples: [number, number, number][]; width?: number; height?: number };
        error?: string;
      }>;

      captureChunk: (payload: {
        id: string;
        dataBase64?: string;
        buffer?: ArrayBuffer;
        bytes?: Uint8Array;
        byteOffset?: number;
        byteLength?: number;
      }) => void;
      flushCapture: () => Promise<{ ok: boolean }>;

      finishCapture: (payload: {
        id: string;
        durationSeconds?: number;
        width?: number;
        height?: number;
      }) => Promise<CaptureResult>;

      discardCapture: (payload: { id: string }) => Promise<{ ok: boolean }>;

      /** Recordings a crash cut off, still on disk and finishable. */

      pendingCaptures: (projectPath: string) => Promise<{

        ok: boolean;

        pending: Array<{

          id: string;

          name: string;

          projectPath: string;

          startedAt: number;

          bytes: number;

          partFile?: string;

          metaFile?: string;

          folderId?: string | null;

        }>;

        error?: string;

      }>;

      recoverCapture: (payload: { id: string; projectPath: string }) => Promise<CaptureResult>;

      writeBackup: (json: string) => void;

      readBackup: () => Promise<{ ok: boolean; data?: string }>;

      /** Timestamped backup history - separate from the single-slot crash backup above. */

      writeTimestampedBackup: (json: string) => Promise<{ ok: boolean; file?: string; error?: string }>;

      listBackups: () => Promise<{ ok: boolean; backups: Array<{ file: string; savedAt: number }>; error?: string }>;

      readBackupFile: (file: string) => Promise<{ ok: boolean; data?: string; error?: string }>;



      getEnvApiKey: (name: string) => Promise<string>;
  detectAgents: (overrides?: Record<string, string>) => Promise<unknown>;

      runAgent: (payload: {

        backend: string;

        model?: string;

        effort?: string;

        prompt: string;

        binPath?: string;

        jobId?: string;

        timeoutMs?: number;

      }) => Promise<AgentRunResult>;

      /** Kill the in-flight CLI agent (all jobs, or one jobId). */
      cancelAgent: (jobId?: string) => Promise<{ ok: boolean; cancelled?: number; jobId?: string; error?: string }>;

      onAgentProgress: (

        handler: (payload: { jobId?: string; message: string; kind?: ProgressKind }) => void,

      ) => () => void;

      claudeAuthStatus: (binPath?: string) => Promise<ClaudeAuthStatus>;

      /** Who an assistant CLI is signed in as. Read-only; never touches credentials. */
      agentAuthStatus: (backend: AgentAuthBackend, binPath?: string) => Promise<AgentAuthStatus>;

      /** Start a sign-in with no console window; progress arrives on onAgentSignInProgress. */
      agentSignIn: (payload: { backend: AgentAuthBackend; binPath?: string }) => Promise<{ ok: boolean; sessionId?: string; backend?: AgentAuthBackend; error?: string }>;

      /** Answer a prompt the CLI is waiting on, such as a pasted code. */
      agentSignInSubmit: (sessionId: string, text: string) => Promise<{ ok: boolean; error?: string }>;

      /** Reopen the authorize link the running sign-in printed. */
      agentSignInOpen: (sessionId: string) => Promise<{ ok: boolean; error?: string }>;

      agentSignInCancel: (sessionId?: string) => Promise<{ ok: boolean; error?: string }>;

      onAgentSignInProgress: (handler: (event: AgentSignInEvent) => void) => () => void;

      /** Download a model with `ollama pull`. Progress arrives on onOllamaPullProgress. */
      pullOllamaModel: (model: string) => Promise<{ ok: boolean; model?: string; error?: string }>;
      /** Live VRAM from nvidia-smi, so a turn can pick a local model that fits; null without an NVIDIA GPU. */
      ensureBuiltinAI?: () => Promise<{ ok: boolean; error?: string; baseUrl?: string; apiKey?: string; model?: string; contextSize?: number; backend?: string; tier?: string; label?: string; baseModel?: string; cpuOnly?: boolean; customFineTuned?: boolean }>;
      builtinAIStatus?: () => Promise<{ available: boolean; running: boolean; starting: boolean; baseModel: string; customFineTuned: boolean; tier?: string | null; label?: string | null; backend?: string | null; tiers?: Array<{ tier: string; label: string; baseModel: string; installed: boolean }> }>;
      releaseBuiltinAI?: () => Promise<void>;
      appendTrainingExample?: (kind: 'rewrite' | 'turn', record: unknown) => Promise<void>;
      gpuMemory: () => Promise<{ totalMiB: number; usedMiB: number; freeMiB: number } | null>;
      /** One JSON line per agent turn, appended to <dataRoot>/logs/agent.jsonl. */
      appendAgentLog: (record: unknown) => Promise<void>;
      /** The last line of that log; '' when there is none yet. */
      readLastAgentLog: () => Promise<string>;
      musicStatus: () => Promise<SmartMusicStatus>;
      configureMusic: (patch: Partial<SmartMusicConfig>) => Promise<{ ok: boolean; config?: SmartMusicConfig; error?: string }>;
      chooseMusicRuntime: () => Promise<{ ok?: boolean; cancelled?: boolean; config?: SmartMusicConfig; error?: string }>;
      startMusicEngine: () => Promise<{ ok: boolean; error?: string }>;
      stopMusicEngine: () => Promise<{ ok: boolean }>;
      analyzeMusic: (input: MusicTimelineInput & { jobId: string; direction?: string }) => Promise<{ ok: boolean; plan?: MusicPlan; error?: string }>;
      generateMusic: (input: { jobId: string; timeline: MusicTimelineInput; plan: MusicPlan; projectPath: string; duckNarration: boolean; provider?: 'local' | 'elevenlabs' }) => Promise<Partial<SmartMusicResult> & { ok: boolean; error?: string }>;
      cancelMusic: (jobId: string) => Promise<{ ok: boolean; cancelled?: boolean }>;
      onMusicProgress: (handler: (payload: { jobId: string; message: string }) => void) => () => void;
      onOllamaPullProgress: (
        handler: (payload: { model?: string; message: string }) => void,
      ) => () => void;

      probeMedia: (filePath: string) => Promise<MediaProbe>;

      /** Local, on-device speech-to-text: warm faster-whisper worker (GPU) in the voice runtime, Whisper CLI on PATH as fallback. */

      transcribeMedia: (

        filePath: string,

        options?: {
          jobId?: string;
          model?: string;
          /** Read only this region of the file - a trimmed clip's own source window. */
          startSeconds?: number;
          durationSeconds?: number;
          /** Also return per-word timings (source seconds) - Auto captions. */
          wordTimestamps?: boolean;
          /** 'dictation': chat mic - fast model kept warm, no GPU probe once loaded. */
          purpose?: 'dictation';
        },

      ) => Promise<{

        ok: boolean;

        error?: string;

        text?: string;

        segments?: Array<{ start: number; end: number; text: string }>;

        words?: Array<{ start: number; end: number; text: string; probability?: number }>;

      }>;

      /** Load the transcription model ahead of a take (the chat mic opening) so it is warm when the take ends. */
      warmTranscriber?: (options?: { purpose?: 'dictation'; processOnly?: boolean }) => Promise<{
        ok: boolean;
        unavailable?: boolean;
        error?: string;
        model?: string;
        device?: string;
      }>;

      /** Save an .srt / .vtt caption file (asks where). */
      saveCaptions?: (payload: {
        content: string;
        format: 'srt' | 'vtt';
        defaultName?: string;
        projectPath?: string | null;
      }) => Promise<{ ok: boolean; path?: string; cancelled?: boolean; error?: string }>;

      prepareMedia: (filePath: string, options?: { jobId?: string }) => Promise<MediaPrepareResult>;

      extractFrames: (

        filePath: string,

        timestamps: number[],

        options?: { jobId?: string; width?: number },

      ) => Promise<{

        ok: boolean;

        error?: string;

        width?: number;

        frames?: Array<{ seconds: number; path: string; url?: string; dataBase64?: string }>;

      }>;

      /** Filmstrip tiles spanning a video file, for the timeline clip body. */

      thumbnailStrip: (

        filePath: string,

        options?: {

          jobId?: string;

          height?: number;

          /** Span of the source to sample; defaults to the whole file. */

          startSeconds?: number;

          endSeconds?: number;

          /** Force the sampling grid instead of letting the ladder pick it. */

          step?: number;

          /** Raise the per-request tile ceiling (default 48, max 240). */

          maxTiles?: number;

          /** ffmpeg processes at once. Scrub uses 1 so playback stays realtime. */

          concurrency?: number;

          /** Per-tile ffmpeg timeout in ms (default 120s). Playhead stills use 12s. */

          timeoutMs?: number;

        },

      ) => Promise<ThumbnailStrip>;

      /** Amplitude envelope for an audio (or video) file's soundtrack. */

      waveform: (

        filePath: string,

        options?: { jobId?: string; bucketsPerSecond?: number },

      ) => Promise<WaveformData>;

      saveRecording: (payload: {

        dataBase64?: string;

        data?: Uint8Array;

        extension?: string;

        /** Open project file; the audio lands in its folder rather than AppData. */

        projectPath?: string;

        kind?: string;

        measuredMs?: number;

        skipProbe?: boolean;

      }) => Promise<{

        ok: boolean;

        error?: string;

        path?: string;

        url?: string;

        name?: string;

        durationSeconds?: number;

      }>;

      makeProxy: (

        filePath: string,

        options?: { jobId?: string; height?: number },

      ) => Promise<{

        ok: boolean;

        error?: string;

        proxyPath?: string;

        proxyUrl?: string;

        encoder?: string;

        cached?: boolean;

        skipped?: boolean;

      }>;

      /** Bytes on disk behind the preview cache (playback proxies + scrub JPEGs). */
      previewCacheSize: () => Promise<{
        bytes: number;
        files: number;
        truncated: boolean;
        dirs: string[];
        error?: string;
      }>;

      clearPreviewCache: () => Promise<{
        ok: boolean;
        removed?: number;
        bytes?: number;
        failed?: string[];
        failedCount?: number;
        error?: string;
      }>;

      /** Read with no argument; pass an object to save. Honoured by the main
       *  process on quit, after the window is already gone. */
      previewCachePrefs: (next?: Partial<{ clearOnExit: boolean; autoClean: boolean; maxAgeDays: number; budgetGB: number }>) => Promise<{ clearOnExit: boolean; autoClean: boolean; maxAgeDays: number; budgetGB: number; lastClean: number }>;
      cleanPreviewCacheNow: (opts?: { dryRun?: boolean }) => Promise<{ removedFiles?: number; freedBytes?: number; keptBytes?: number; lowDisk?: boolean; ok?: boolean; error?: string }>;

      analyzeSilence: (

        filePath: string,

        options?: {

          jobId?: string;

          thresholdDb?: number;

          minSilenceSeconds?: number;

          padSeconds?: number;

          /** Prefer Whisper word gaps; falls back to energy if unavailable. */

          speechAware?: boolean;

          minNonSpeechSeconds?: number;

          startSeconds?: number;

          durationSeconds?: number;

        },

      ) => Promise<SilenceAnalysis>;

      /** Integrated loudness (LUFS) of a region, for matching clip levels. */

      analyzeLoudness: (

        filePath: string,

        options?: { startSeconds?: number; durationSeconds?: number },

      ) => Promise<{

        ok: boolean;

        error?: string;

        lufs?: number;

        truePeakDb?: number;

        lra?: number;

      }>;

      /** Rewrite a take to the Audio-tab loudness target; optional AI cleanup. Never overwrites the source file. */

      processAudioFile?: (

        filePath: string,

        mix?: {

          targetLufs?: number;

          truePeakDb?: number;

          evenDynamics?: boolean;

          enhanceWithAi?: boolean;

          startEngine?: boolean;

          startSeconds?: number;

          durationSeconds?: number;

          /** Level to the voice already in this project (default on when projectPath is given). */
          matchProject?: boolean;

          projectPath?: string;

          sequenceId?: string;

          nearFrame?: number;

          excludeClipIds?: string[];

        },

      ) => Promise<{

        ok: boolean;

        error?: string;

        path?: string;

        url?: string;

        name?: string;

        durationSeconds?: number;

        usedAi?: boolean;

        /** The level the take was brought to. */
        targetLufs?: number;

        matchedProject?: { lufs: number; clips: number; scope: 'sequence' | 'project' } | null;

      }>;

      /** Median loudness of the voice clips already in a saved project, as they play. */
      projectVoiceLevel?: (options: {
        projectPath: string;
        sequenceId?: string;
        nearFrame?: number;
        excludeClipIds?: string[];
      }) => Promise<
        | { ok: true; lufs: number; truePeakDb: number | null; clips: number; scope: 'sequence' | 'project' }
        | { ok: false; error: string }
      >;

      analyzeMotion: (

        filePath: string,

        options?: { jobId?: string; sceneThreshold?: number },

      ) => Promise<MotionAnalysis>;

      analyzeActivity: (

        filePath: string,

        options?: {

          jobId?: string;

          sampleFps?: number;

          /** Fraction of width (0-1) splitting the two regions. */

          splitX?: number;

          width?: number;

        },

      ) => Promise<ActivityAnalysis>;

      analyzeTitleBar: (

        filePath: string,

        options?: {

          jobId?: string;

          sampleFps?: number;

          /** Strip identifying the app, in source pixels. */

          region?: { x: number; y: number; w: number; h: number };

        },

      ) => Promise<TitleBarAnalysis>;

      renderTimeline: (payload: {
        transitions?: RenderTransition[];

        jobId?: string;

        outputPath: string;

        clips: RenderClipSpec[];

        width?: number;

        height?: number;

        fps?: number;

        quality?: number;

        format?: 'mp4' | 'webm' | 'mov';

        encoder?: string;

        keepIntermediates?: boolean;

      }) => Promise<RenderResult>;

      onMediaProgress: (

        handler: (payload: { jobId?: string; message: string; percent?: number }) => void,

      ) => () => void;

      enqueueExportJob?: (payload: {
        transitions?: RenderTransition[];
        id?: string;
        outputPath: string;
        clips: RenderClipSpec[];
        /** Flattened text/card clips drawn over the picture by the export's overlay pass. */
        overlays?: TimelineClip[];
        /**
         * Stills stacked on footage (a logo or watermark). Composited over the
         * finished picture with their transparency, rather than joining the
         * picture run where a still would replace the footage beneath it.
         */
        imageOverlays?: {
          sourcePath: string;
          startSeconds: number;
          durationSeconds: number;
          scale?: number;
          posX?: number;
          posY?: number;
          order?: number;
        }[];
        canvasWidth?: number;
        width?: number;
        height?: number;
        fps?: number;
        /** Rate the clips' frame fields were counted at, when it differs from fps. */
        timelineFps?: number;
        quality?: number;
        format?: 'mp4' | 'webm' | 'mov';
        encoder?: string;
        videoCodec?: ExportVideoCodec;
        /** Set = bitrate mode (VBR target, Mbps); unset = quality mode. */
        videoBitrateMbps?: number;
        audioCodec?: ExportAudioCodec;
        audioBitrateK?: number;
        sampleRate?: 44100 | 48000;
        keepIntermediates?: boolean;
        fileName?: string;
        projectPath?: string;
      }) => Promise<{ ok: boolean; error?: string; job?: ExportJob }>;
      /** Reusable overlay templates shared by every project (built-ins plus the user's own). */
      listTemplates?: () => Promise<{ ok: boolean; templates: TimelineTemplate[]; error?: string }>;
      saveTemplate?: (template: TimelineTemplate) => Promise<{ ok: boolean; template?: TimelineTemplate; error?: string }>;
      deleteTemplate?: (id: string) => Promise<{ ok: boolean; error?: string }>;
      /** Overlay render child only: the clips this hidden window must draw, and the ready signal. */
      overlayPayload?: () => Promise<OverlayRenderPayload | null>;
      overlayReady?: () => void;
      listExportJobs?: (projectPath?: string) => Promise<{ ok: boolean; error?: string; jobs?: ExportJob[] }>;
      dismissExportJob?: (jobId: string) => Promise<{ ok: boolean; error?: string; job?: ExportJob }>;
      /** Stop a running export: kills the encode and clears its notice. */
      cancelExportJob?: (jobId: string) => Promise<{ ok: boolean; error?: string; job?: ExportJob; killed?: number }>;
      dismissProjectExportJobs?: (projectPath: string) => Promise<{ ok: boolean; error?: string }>;
      onExportJob?: (handler: (job: ExportJob) => void) => () => void;
      onExportJobs?: (handler: (jobs: ExportJob[]) => void) => () => void;

      /** Spawns the local engine required by the selected saved voice. */

      ensureVoiceEngine: (voiceId?: string) => Promise<{ ok: boolean; error?: string; backendUrl?: string }>;
      voiceRequest?: (payload: { route: string; method: string; body?: string }) => Promise<{ ok: boolean; error?: string; status?: number; statusText?: string; contentType?: string; bodyBase64?: string }>;

      /** Free GPU voice models before local training or prompt design. */

      releaseVoiceModels: () => Promise<{ ok: boolean }>;

      /** Resume a prompt-design job after this audio request releases the GPU. */

      /**

       * Call after a generation settles. Pass `true` only from the Voice

       * Design studio: it evicts the trained voice from VRAM to hand the GPU

       * back to a paused design job, which is a cold reload for whoever

       * generates next.

       */

      finishVoiceGeneration: (

        resumeDesign?: boolean,

      ) => Promise<{ ok: boolean; resumed?: boolean; error?: string }>;

      cancelVoiceJob?: (jobId: string) => Promise<{ ok: boolean; error?: string }>;
      enqueueVoiceJob?: (payload: {
        id?: string;
        provider?: 'local' | 'elevenlabs';
        projectPath: string;
        sequenceId?: string;
        replaceClipId?: string | null;
        startFrame?: number;
        trackId?: string;
        volume?: number;
        fps?: number;
        text: string;
        voiceId: string;
        voiceName?: string;
        voiceParams?: Record<string, unknown>;
        elevenLabsOptions?: import('./media/elevenLabs').ElevenLabsOptions;
        audioMix?: {
          targetLufs?: number;
          truePeakDb?: number;
          evenDynamics?: boolean;
          enhanceWithAi?: boolean;
          applyOnGenerate?: boolean;
          matchProject?: boolean;
        };
      }) => Promise<{ ok: boolean; error?: string; already?: boolean; job?: {
        id: string;
        status: string;
        statusMessage: string;
        chunksDone: number;
        chunksTotal: number;
        chunksRendered?: number;
        eta: number | null;
        error: string | null;
        createdAt: number;
        startedAt: number;
        projectPath: string;
        replaceClipId: string | null;
        wavPath: string | null;
        placedClipId: string | null;
        resultFile: string | null;
        placed?: {
          asset: MediaAsset;
          clip: TimelineClip;
          replaceClipId: string | null;
          durationSeconds: number;
        } | null;
      } }>;
      listVoiceJobs?: (projectPath?: string) => Promise<Array<{
        id: string;
        status: string;
        statusMessage: string;
        chunksDone: number;
        chunksTotal: number;
        chunksRendered?: number;
        eta: number | null;
        error: string | null;
        createdAt: number;
        startedAt: number;
        projectPath: string;
        replaceClipId: string | null;
        wavPath: string | null;
        placedClipId: string | null;
        resultFile: string | null;
        placed?: {
          asset: MediaAsset;
          clip: TimelineClip;
          replaceClipId: string | null;
          durationSeconds: number;
        } | null;
      }>>;
      onVoiceJob?: (
        handler: (payload: {
          id: string;
          status: string;
          statusMessage: string;
          chunksDone: number;
          chunksTotal: number;
          chunksRendered?: number;
          eta: number | null;
          error: string | null;
          createdAt: number;
          startedAt: number;
          projectPath: string;
          replaceClipId: string | null;
          wavPath: string | null;
          placedClipId: string | null;
          resultFile: string | null;
          placed?: {
            asset: MediaAsset;
            clip: TimelineClip;
            replaceClipId: string | null;
            durationSeconds: number;
          } | null;
        }) => void,
      ) => () => void;

      elevenLabsConnection?: () => Promise<{ connected: boolean; secureStorageAvailable: boolean }>;
      personalPreferences?: () => { provider?: string; elevenLabsPrefs?: Record<string, unknown> };
      elevenLabsSaveKey?: (key: string) => Promise<{ ok: boolean; connected?: boolean; error?: string }>;
      elevenLabsClearKey?: () => Promise<{ connected: boolean; secureStorageAvailable: boolean }>;
      elevenLabsCatalog?: () => Promise<({ ok: true } & import('./media/elevenLabs').ElevenLabsCatalog) | { ok: false; error: string }>;
      elevenLabsUsage?: () => Promise<{ ok: boolean; usage?: import('./media/elevenLabs').ElevenLabsUsage; error?: string }>;
      onNativeKey?: (handler: (payload: import('./ui/shortcutInput').NativeKeyPayload) => void) => () => void;

      onVoiceProgress: (handler: (payload: { message: string }) => void) => () => void;

      /**

       * Load state of the voice engine, which starts warming at app launch so

       * the first generation doesn't pay for the model load.

       */

      voiceEngineState: () => Promise<VoiceEngineState>;

      /** Save a generated take to disk, transcoding WAV to MP3 on the way. */

      /** A cloned voice's own settings: reference clip, respellings, sampling. */

      voiceProfile: (voiceId: string) => Promise<{

        ok: boolean;

        path?: string;

        refPath?: string;

        refText?: string;

        params?: Record<string, number>;

        respell?: Record<string, string>;

        adaptation?: { enabled: boolean; minutes?: number; clips?: number } | null;

        references?: Array<{ path: string; label: string; text: string; note: string; seconds: number | null }>;

        error?: string;

      }>;

      setVoiceProfile: (payload: { voiceId: string; patch: Record<string, unknown> }) => Promise<{

        ok: boolean;

        refPath?: string;

        refText?: string;

        params?: Record<string, number>;

        respell?: Record<string, string>;

        adaptation?: { enabled: boolean; minutes?: number; clips?: number } | null;

        references?: Array<{ path: string; label: string; text: string; note: string; seconds: number | null }>;

        error?: string;

      }>;

      exportVoiceMp3: (payload: { sourceUrl: string; defaultName?: string }) => Promise<{

        ok: boolean;

        cancelled?: boolean;

        path?: string;

        error?: string;

      }>;

      onVoiceEngineState: (handler: (state: VoiceEngineState) => void) => () => void;

      licenseStatus: (refresh?: boolean) => Promise<CueTwinLicenseStatus>;
      activateLicense: (key: string) => Promise<CueTwinLicenseStatus>;
      deactivateLicense: () => Promise<CueTwinLicenseStatus>;
      openSales: () => Promise<void>;
      openBilling: () => Promise<void>;
      installVoiceRuntime?: (opts?: { mode?: 'auto' | 'bootstrap' | 'fresh'; dest?: string }) => Promise<{ ok: boolean; ready?: boolean; root?: string; dest?: string; error?: string; missing?: string[]; modelReady?: boolean; mode?: string }>;
  onVoiceRuntimeInstallProgress?: (fn: (ev: { step: string; message: string }) => void) => () => void;
  voiceRuntimeStatus: () => Promise<{ root: string; ready: boolean; modelReady?: boolean; missing: string[]; portableDefault?: string; legacyOwner?: boolean }>;
      chooseVoiceRuntime: () => Promise<{ cancelled?: boolean; restartRequired?: boolean; root?: string; error?: string }>;
      getAppUpdateStatus: () => Promise<AppUpdateStatus>;
      checkForAppUpdate: () => Promise<{
        ok: boolean;
        ready: boolean;
        inApp?: boolean;
        prompted?: boolean;
        message?: string;
        error?: string;
        update?: AppUpdateInfo | null;
      }>;
      installAppUpdate: () => Promise<{ ok: boolean; error?: string }>;
      onAppUpdate: (handler: (status: AppUpdateStatus) => void) => () => void;
      openAppLink?: (kind: 'website' | 'sales' | 'issues' | 'privacy') => Promise<void>;
      bugReportPrepare?: (draft: BugReportDraft, options: { includeScreenshot: boolean; includeLogs: boolean }) => Promise<BugReportPrepared>;
      bugReportSend?: (id: string) => Promise<BugReportSendResult>;
      bugReportQueue?: () => Promise<Array<{ id: string; queuedAt: string; title: string; error?: string }>>;
      bugReportRetry?: (id: string) => Promise<BugReportSendResult>;
      bugReportDiscard?: (id: string) => Promise<{ ok: boolean }>;
      openBugReportIssue?: (url: string) => Promise<boolean>;
      modelsStatus?: () => Promise<AIModelStoreStatus>;
      modelsDownload?: (id: string) => Promise<{ ok: boolean; error?: string }>;
      modelsPause?: (id: string) => Promise<{ ok: boolean }>;
      modelsDismiss?: () => Promise<{ ok: boolean }>;
      modelsOpenFolder?: () => Promise<void>;
      onModelsProgress?: (handler: (ev: { id: string; status?: string; received?: number; total?: number; error?: string | null }) => void) => () => void;

    };

  }

}
