/**
 * The recording itself, owned outside the React tree.
 *
 * The settings window used to own the MediaRecorder, which meant recording
 * could only run while that window was open. A recorder has to keep running
 * while you work - closing the panel, switching tabs, opening a dialog - so the
 * capture lives in a module singleton and components subscribe to its state.
 *
 * Chunks go straight to disk through the main process as they arrive rather
 * than accumulating in memory: a crash then costs the last second, not the
 * whole take. See electron/capture.cjs for the recovery side.
 *
 * Finalize (WebM -> MP4) runs async after stop. The Record button returns to idle
 * immediately so another take can start while the previous one is still
 * converting; the media-bin thumbnail carries the "Saving..." state instead.
 */
import {
  bitrateFor,
  openCaptureStream,
  pickVideoMimeType,
  type CaptureSettings,
} from './screenCapture';
import {
  clearInflight,
  getInflight,
  registerInflight,
  updateInflight,
} from './inflightRecordings';

export {
  clearInflight,
  getInflight,
  isDiscardedCapture,
  listAllInflight,
  listInflightForProject,
  pinRecordingFolderId,
  registerInflight,
  updateInflight,
  type InflightRecording,
  type InflightStatus,
} from './inflightRecordings';

export type RecorderPhase = 'idle' | 'arming' | 'recording' | 'paused';

export interface RecorderState {
  phase: RecorderPhase;
  /** Milliseconds of recorded material, pauses excluded. */
  elapsed: number;
  bytes: number;
  sourceName: string;
  error: string | null;
  notice: string | null;
  /** Live microphone level, 0..1, or null when no mic is being recorded. */
  level: number;
  /**
   * Low-rate JPEG of the capture for the viewport badge.
   * A live <video> of the same stream while encoding (and especially while
   * capturing the monitor CueTwin sits on) pegs the GPU; stills avoid that.
   */
  previewStill: string | null;
}

export interface FinishedRecording {
  path: string;
  name: string;
  durationSeconds?: number;
  width?: number;
  height?: number;
  recovered?: boolean;
  /** Matches the capture id from beginCapture / onRecordingStarted. */
  captureId?: string;
  /** Project this take was started under. */
  projectPath?: string;
}

export interface ActiveRecordingInfo {
  captureId: string;
  name: string;
  sourceName: string;
  /** Path of the in-progress .part.webm, when known. */
  partPath?: string;
  /** Project file this take belongs to - survives tab switches. */
  projectPath?: string;
  /** Media-bin folder selected when Record was pressed. */
  folderId?: string | null;
}

const SETTINGS_KEY = 'cuetwin_capture_settings';

export const DEFAULT_CAPTURE_SETTINGS: CaptureSettings = {
  sourceId: '',
  sourceLabel: '',
  maxHeight: 1080,
  fps: 30,
  systemAudio: true,
  micDeviceId: null,
  micGain: 1,
  quality: 'balanced',
};

/**
 * The settings a plain Record click uses. Persisted so the button can start
 * immediately with what was chosen last, which is the whole point of splitting
 * the button from its settings window.
 */
export function loadCaptureSettings(): CaptureSettings {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (!raw) return { ...DEFAULT_CAPTURE_SETTINGS };
    return { ...DEFAULT_CAPTURE_SETTINGS, ...(JSON.parse(raw) as Partial<CaptureSettings>) };
  } catch {
    return { ...DEFAULT_CAPTURE_SETTINGS };
  }
}

export function saveCaptureSettings(settings: CaptureSettings): void {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  } catch {
    // A settings write failure must not stop a recording from starting.
  }
}

const state: RecorderState = {
  phase: 'idle',
  elapsed: 0,
  bytes: 0,
  sourceName: '',
  error: null,
  notice: null,
  level: 0,
  previewStill: null,
};

type Listener = (s: RecorderState) => void;
const listeners = new Set<Listener>();

/**
 * Milliseconds between forced keyframes in a take.
 *
 * Verified honoured on this Electron (34.5.8 / Chromium 132): a canvas capture
 * recorded with it held a steady 2.04s between keyframes, against an irregular
 * 3.3-4.9s without. Chromium ignores dictionary members it does not know, so on
 * a runtime without the option this is inert rather than an error.
 */
const RECORD_KEYFRAME_MS = 2000;

/**
 * MediaRecorder's key frame controls, which lib.dom does not declare yet.
 * Chromium has shipped them since 112; see RECORD_KEYFRAME_MS.
 */
type KeyFramedRecorderOptions = MediaRecorderOptions & {
  videoKeyFrameIntervalDuration?: number;
};

let recorder: MediaRecorder | null = null;
let cleanup: (() => void) | null = null;
let readLevel: (() => number) | null = null;
let captureId: string | null = null;
let startedAt = 0;
let pausedMs = 0;
let ticker: ReturnType<typeof setInterval> | undefined;
let onFinished: ((rec: FinishedRecording) => void) | null = null;
let onStarted: ((info: ActiveRecordingInfo) => void) | null = null;
let onThumb: ((info: { captureId: string; dataUrl: string }) => void) | null = null;
let onSaving: ((info: { captureId: string }) => void) | null = null;
let onFailed: ((info: { captureId: string; error: string }) => void) | null = null;
/** The stream, kept so the preview in the viewport / media thumb can show it. */
let currentStream: MediaStream | null = null;
/** In-flight finalize promises, keyed by capture id - multiple saves OK. */
const inFlight = new Map<string, Promise<FinishedRecording | null>>();
let thumbTimer: ReturnType<typeof setInterval> | undefined;
let thumbVideo: HTMLVideoElement | null = null;
/** Chunk writes for the current take. Stop must wait for this before finish. */
let chunkChain: Promise<void> = Promise.resolve();

function emit(patch: Partial<RecorderState> = {}) {
  Object.assign(state, patch);
  for (const fn of [...listeners]) {
    try {
      fn({ ...state });
    } catch {
      // One bad subscriber must not stop the others being told.
    }
  }
}

export function subscribeRecorder(fn: Listener): () => void {
  listeners.add(fn);
  fn({ ...state });
  return () => listeners.delete(fn);
}

export function getRecorderState(): RecorderState {
  return { ...state };
}

export function getRecorderStream(): MediaStream | null {
  return currentStream;
}

/** Called with each finished recording, so the app can put it on the timeline. */
export function onRecordingFinished(fn: ((rec: FinishedRecording) => void) | null): void {
  onFinished = fn;
}

/** Fired the moment a take is armed and writing - media bin inserts a live thumb. */
export function onRecordingStarted(fn: ((info: ActiveRecordingInfo) => void) | null): void {
  onStarted = fn;
}

/** Periodic stills from the live capture stream for the media-bin placeholder. */
export function onRecordingThumb(fn: ((info: { captureId: string; dataUrl: string }) => void) | null): void {
  onThumb = fn;
}

/** Fired when capture stops and finalize begins - thumb shows Saving..., button is idle. */
export function onRecordingSaving(fn: ((info: { captureId: string }) => void) | null): void {
  onSaving = fn;
}

export function onRecordingFailed(fn: ((info: { captureId: string; error: string }) => void) | null): void {
  onFailed = fn;
}

export function isRecording(): boolean {
  return state.phase === 'recording' || state.phase === 'paused';
}

export function pendingFinalizeCount(): number {
  return inFlight.size;
}

function stopTicker() {
  if (ticker !== undefined) clearInterval(ticker);
  ticker = undefined;
}

function stopThumbLoop() {
  if (thumbTimer !== undefined) clearInterval(thumbTimer);
  thumbTimer = undefined;
  if (thumbVideo) {
    try {
      thumbVideo.pause();
      thumbVideo.srcObject = null;
    } catch {
      /* ignore */
    }
    thumbVideo = null;
  }
}

function startThumbLoop(id: string, stream: MediaStream) {
  stopThumbLoop();
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  // Keep this element off-document and tiny in intent: it only feeds stills.
  video.width = 320;
  video.height = 180;
  video.srcObject = stream;
  void video.play().catch(() => undefined);
  thumbVideo = video;

  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d', { alpha: false });

  const snap = () => {
    if (!captureId || captureId !== id) return;
    if (!ctx || video.videoWidth < 2 || video.videoHeight < 2) return;
    try {
      const w = 320;
      const h = Math.max(1, Math.round((video.videoHeight / video.videoWidth) * w));
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
      }
      ctx.drawImage(video, 0, 0, w, h);
      const dataUrl = canvas.toDataURL('image/jpeg', 0.62);
      emit({ previewStill: dataUrl });
      onThumb?.({ captureId: id, dataUrl });
    } catch {
      // A missed still is fine; the next tick will try again.
    }
  };

  // First frame as soon as metadata is ready, then every 1.5s (media bin +
  // viewport share this; faster than that re-taxes the encoder for no gain).
  video.addEventListener('loadeddata', () => snap(), { once: true });
  thumbTimer = setInterval(snap, 1500);
}

function teardown() {
  stopTicker();
  stopThumbLoop();
  cleanup?.();
  cleanup = null;
  readLevel = null;
  recorder = null;
  currentStream = null;
}

export async function startRecording(
  settings: CaptureSettings,
  projectPath: string,
  sourceName: string,
  folderId?: string | null,
): Promise<{ ok: boolean; error?: string }> {
  if (isRecording() || state.phase === 'arming') return { ok: false, error: 'Already recording.' };
  const bridge = window.cuetwin;
  if (!bridge?.beginCapture) return { ok: false, error: 'Recording needs the desktop app.' };
  if (!settings.sourceId) return { ok: false, error: 'Choose what to record first.' };

  emit({ phase: 'arming', error: null, notice: null, elapsed: 0, bytes: 0, sourceName, level: 0, previewStill: null });
  try {
    const opened = await openCaptureStream(settings);
    cleanup = opened.cleanup;
    readLevel = opened.micLevel;
    currentStream = opened.stream;

    const { mimeType, extension } = pickVideoMimeType();
    const begun = await bridge.beginCapture({
      projectPath,
      name: sourceName || 'recording',
      container: extension,
      fps: settings.fps,
      quality: settings.quality,
      folderId: folderId ?? null,
      sourceId: settings.sourceId,
    });
    if (!begun?.ok || !begun.id) {
      teardown();
      emit({ phase: 'idle', error: begun?.error || 'Could not open the recording file.', previewStill: null });
      return { ok: false, error: state.error || undefined };
    }
    const takeId = begun.id;
    captureId = takeId;

    try {
      registerInflight({
        captureId: takeId,
        projectPath: projectPath || '',
        name: sourceName || 'recording',
        sourceName,
        partPath: begun.file,
        status: 'recording',
        folderId: folderId ?? null,
      });
      onStarted?.({
        captureId: takeId,
        name: sourceName || 'recording',
        sourceName,
        partPath: begun.file,
        projectPath: projectPath || '',
        folderId: folderId ?? null,
      });
    } catch {
      // UI placeholder failure must not abort the take.
    }

    const track = opened.stream.getVideoTracks()[0];
    const height = track.getSettings().height || settings.maxHeight || 1080;
    const rec = new MediaRecorder(opened.stream, {
      ...(mimeType ? { mimeType } : {}),
      videoBitsPerSecond: bitrateFor(height, settings.fps, settings.quality),
      audioBitsPerSecond: 192_000,
      // Keyframe every 2s, the OBS default. Left to itself Chromium spaces
      // keyframes by how much the picture changes, and a screen recording
      // barely changes: a real take measured 20-23s between keyframes. To show
      // any frame the decoder must then run from the keyframe before it, so
      // seeking 4K footage decoded ~600 frames and the monitor showed the
      // half-built picture - blocky colour smear. At 2s that worst case is ~60
      // frames. Costs nothing in file size (videoBitsPerSecond caps the rate),
      // only a little detail between keyframes, which screen content hides.
      videoKeyFrameIntervalDuration: RECORD_KEYFRAME_MS,
    } as KeyFramedRecorderOptions);

    chunkChain = Promise.resolve();
    rec.ondataavailable = (e) => {
      if (!e.data || !e.data.size) return;
      emit({ bytes: state.bytes + e.data.size });
      const blob = e.data;
      chunkChain = chunkChain
        .then(async () => {
          // Pass the ArrayBuffer, not a Uint8Array wrapper. contextBridge used
          // to clone typed arrays as `{0: byte, length: n}`, and rebuilding
          // that on every 1s chunk made Stop wait on the whole take.
          const buffer = await blob.arrayBuffer();
          window.cuetwin?.captureChunk?.({ id: takeId, buffer });
        })
        .catch((err) => {
          console.warn('[capture] chunk dropped', err);
        });
    };

    // The "Stop sharing ?? bar, or closing the captured window, ends the track.
    // Finish the file rather than leaving a recorder against a dead source.
    track.onended = () => void stopRecording();

    rec.onstop = () => void complete();
    // One second per chunk: small enough that a crash costs a second, large
    // enough that the IPC hop stays negligible.
    rec.start(1000);
    recorder = rec;
    startedAt = Date.now();
    pausedMs = 0;

    startThumbLoop(takeId, opened.stream);

    stopTicker();
    ticker = setInterval(() => {
      emit({
        elapsed: Date.now() - startedAt - pausedMs,
        level: readLevel ? readLevel() : 0,
      });
    }, 200);

    emit({
      phase: 'recording',
      notice: settings.systemAudio && !opened.systemAudioOn
        ? 'Desktop sound was refused by the audio driver, so this is recording the microphone only.'
        : null,
    });
    return { ok: true };
  } catch (err) {
    teardown();
    const message = err instanceof Error ? err.message : 'Could not start the recording.';
    emit({ phase: 'idle', error: message, previewStill: null });
    return { ok: false, error: message };
  }
}

export function pauseResumeRecording(): void {
  if (!recorder) return;
  if (recorder.state === 'recording') {
    recorder.pause();
    pausedMs -= Date.now();
    if (captureId) window.cuetwin?.captureCursorPause?.({ id: captureId, paused: true });
    emit({ phase: 'paused' });
  } else if (recorder.state === 'paused') {
    recorder.resume();
    pausedMs += Date.now();
    if (captureId) window.cuetwin?.captureCursorPause?.({ id: captureId, paused: false });
    emit({ phase: 'recording' });
  }
}

export function stopRecording(): void {
  if (recorder && recorder.state !== 'inactive') {
    // Do not put the global phase into "saving" - that used to lock the Record
    // button. Finalize runs in the background; the media thumb shows Saving....
    recorder.stop();
  }
}

/**
 * Stop and wait until the take is finalized to disk (or fails).
 * Used by the quit dialog so "Stop & save, then quit" actually saves first.
 * Also waits for any other in-flight finalizes from earlier takes.
 */
export function stopAndWaitRecording(): Promise<FinishedRecording | null> {
  if (!isRecording() && state.phase !== 'arming' && inFlight.size === 0) {
    return Promise.resolve(null);
  }

  return new Promise((resolve) => {
    let last: FinishedRecording | null = null;
    const prev = onFinished;
    let waitingCurrent = isRecording() || state.phase === 'arming';

    const settle = async () => {
      try {
        const results = await Promise.all([...inFlight.values()]);
        for (const r of results) {
          if (r) last = r;
        }
      } catch {
        /* still quit */
      }
      onFinished = prev;
      resolve(last);
    };

    onFinished = (rec) => {
      last = rec;
      try {
        prev?.(rec);
      } catch {
        /* keep quit flow moving */
      }
      waitingCurrent = false;
      void settle();
    };

    if (recorder && recorder.state !== 'inactive') {
      recorder.stop();
    } else if (state.phase === 'arming') {
      teardown();
      captureId = null;
      emit({ phase: 'idle', previewStill: null });
      waitingCurrent = false;
      void settle();
    } else if (!waitingCurrent) {
      void settle();
    }
    // else already saving via inFlight - wait for onFinished / settle
  });
}

async function complete() {
  const id = captureId;
  const elapsedSec = Math.max(0.05, (Date.now() - startedAt - pausedMs) / 1000);
  let width: number | undefined;
  let height: number | undefined;
  try {
    const settings = currentStream?.getVideoTracks()[0]?.getSettings();
    if (settings?.width) width = Math.round(settings.width);
    if (settings?.height) height = Math.round(settings.height);
  } catch {
    /* wall-clock duration is enough */
  }
  captureId = null;
  teardown();
  if (!id) {
    emit({ phase: 'idle', previewStill: null });
    return;
  }

  // Free the Record button immediately - finalize continues in the background.
  emit({ phase: 'idle', elapsed: 0, bytes: 0, error: null, level: 0, previewStill: null });
  try {
    updateInflight(id, { status: 'saving' });
    onSaving?.({ captureId: id });
  } catch {
    /* ignore */
  }

  const work = (async (): Promise<FinishedRecording | null> => {
    try {
      await chunkChain;
      await window.cuetwin?.flushCapture?.();
      const res = await window.cuetwin?.finishCapture?.({
        id,
        durationSeconds: elapsedSec,
        width,
        height,
      });
      if (!res?.ok || !res.path) {
        const error = res?.error || 'Could not save the recording.';
        emit({ error });
        try {
          onFailed?.({ captureId: id, error });
        } catch {
          /* ignore */
        }
        return null;
      }
      const owned = getInflight(id);
      const finished: FinishedRecording = {
        captureId: id,
        path: res.path,
        name: res.name || 'recording.mp4',
        durationSeconds:
          Number(res.durationSeconds) > 0.05
            ? res.durationSeconds
            : Math.max(0, (Date.now() - startedAt - pausedMs) / 1000),
        width: res.width,
        height: res.height,
        recovered: res.recovered,
        projectPath: owned?.projectPath || res.projectPath,
      };
      try {
        onFinished?.(finished);
      } catch {
        /* ignore */
      }
      return finished;
    } catch (err) {
      const error = err instanceof Error ? err.message : 'Could not save the recording.';
      emit({ error });
      try {
        onFailed?.({ captureId: id, error });
      } catch {
        /* ignore */
      }
      return null;
    } finally {
      inFlight.delete(id);
      clearInflight(id);
    }
  })();

  inFlight.set(id, work);
  await work;
}

/** Start if idle, stop if running. What the Record button and Alt+Right do. */
export async function toggleRecording(
  settings: CaptureSettings,
  projectPath: string,
  sourceName: string,
  folderId?: string | null,
): Promise<{ ok: boolean; error?: string; started?: boolean }> {
  if (isRecording()) {
    stopRecording();
    return { ok: true, started: false };
  }
  const res = await startRecording(settings, projectPath, sourceName, folderId);
  return { ...res, started: res.ok };
}

export function clearRecorderError(): void {
  emit({ error: null, notice: null });
}
