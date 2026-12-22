/**
 * Screen and window capture in the renderer.
 *
 * Chromium does the grabbing rather than ffmpeg for one reason: system audio.
 * ffmpeg on Windows cannot record what the speakers are playing without a
 * virtual loopback device, and this machine has only microphones. Chromium's
 * `chromeMediaSource: 'desktop'` gives loopback audio, and the same constraint
 * shape captures a whole monitor or a single window, so games (windowed or
 * borderless) and the desktop share one code path.
 */

export interface CaptureSource {
  id: string;
  name: string;
  kind: 'screen' | 'window';
  thumbnail: string | null;
  icon: string | null;
  width: number | null;
  height: number | null;
  primary: boolean;
}

export interface CaptureSettings {
  sourceId: string;
  /** Display name of the chosen screen/window - used for take labels. */
  sourceLabel?: string;
  /** Longest edge of the recording; the source is scaled down to fit. 0 = native. */
  maxHeight: number;
  fps: number;
  systemAudio: boolean;
  micDeviceId: string | null;
  /** 0..1, applied to the microphone before it is mixed with system audio. */
  micGain: number;
  quality: 'balanced' | 'high' | 'max';
}

/**
 * Container and codec MediaRecorder will actually produce.
 *
 * H.264 first: Chromium hands it to the GPU encoder, which is what keeps a
 * 1440p60 game capture from stealing frames from the game. VP9 and VP8 are
 * software on most machines and are only a fallback.
 */
export function pickVideoMimeType(): { mimeType?: string; extension: string } {
  const candidates: Array<{ mimeType: string; extension: string }> = [
    // MP4/H.264 first: stop is a rename, not a remux.
    { mimeType: 'video/mp4;codecs=avc1,mp4a.40.2', extension: 'mp4' },
    { mimeType: 'video/mp4;codecs=h264,aac', extension: 'mp4' },
    { mimeType: 'video/mp4', extension: 'mp4' },
    { mimeType: 'video/webm;codecs=h264,opus', extension: 'webm' },
    { mimeType: 'video/webm;codecs=h264', extension: 'webm' },
    { mimeType: 'video/webm;codecs=vp9,opus', extension: 'webm' },
    { mimeType: 'video/webm;codecs=vp8,opus', extension: 'webm' },
    { mimeType: 'video/webm', extension: 'webm' },
  ];
  for (const c of candidates) {
    if (typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(c.mimeType)) return c;
  }
  return { extension: 'webm' };
}

/** Video bitrate for a given frame size and quality tier, in bits per second. */
export function bitrateFor(height: number, fps: number, quality: CaptureSettings['quality']): number {
  const perPixel = quality === 'max' ? 0.13 : quality === 'high' ? 0.09 : 0.055;
  const width = Math.round((height * 16) / 9);
  const raw = width * height * fps * perPixel;
  return Math.round(Math.min(Math.max(raw, 2_000_000), 90_000_000));
}

interface DesktopConstraint {
  mandatory: {
    chromeMediaSource: 'desktop';
    chromeMediaSourceId?: string;
    maxFrameRate?: number;
    maxHeight?: number;
    maxWidth?: number;
  };
}

/**
 * Open the capture stream.
 *
 * The microphone is a separate getUserMedia call and is mixed with the system
 * audio through WebAudio: one getUserMedia cannot take video from a desktop
 * source and audio from a hardware device at the same time, and mixing here
 * means the recording carries a single track that every editor can read.
 *
 * Returns the stream plus a `cleanup` that closes the AudioContext and stops
 * every underlying track - a capture left running holds the GPU encoder and
 * shows the "sharing your screen" state until the app quits.
 */
export async function openCaptureStream(settings: CaptureSettings): Promise<{
  stream: MediaStream;
  micLevel: (() => number) | null;
  systemAudioOn: boolean;
  cleanup: () => void;
}> {
  const video: DesktopConstraint = {
    mandatory: {
      chromeMediaSource: 'desktop',
      chromeMediaSourceId: settings.sourceId,
      maxFrameRate: settings.fps,
    },
  };
  if (settings.maxHeight > 0) {
    // Height only. Pinning maxWidth to 16:9 makes Chromium allocate a 16:9
    // canvas and pillarbox any source that is not exactly that ratio - even
    // a 16:9 monitor after DPI scaling.
    video.mandatory.maxHeight = settings.maxHeight;
  }

  let desktop: MediaStream;
  let systemAudioOn = settings.systemAudio;
  try {
    desktop = await navigator.mediaDevices.getUserMedia({
      audio: settings.systemAudio
        ? ({ mandatory: { chromeMediaSource: 'desktop' } } as unknown as MediaTrackConstraints)
        : false,
      video: video as unknown as MediaTrackConstraints,
    });
  } catch (err) {
    if (!settings.systemAudio) throw err;
    // Loopback audio is refused on some audio drivers. A recording without
    // desktop sound beats no recording, so drop it and say so.
    desktop = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: video as unknown as MediaTrackConstraints,
    });
    systemAudioOn = false;
  }

  const videoTrack = desktop.getVideoTracks()[0];
  if (!videoTrack) {
    desktop.getTracks().forEach((t) => t.stop());
    throw new Error('That source did not return any picture.');
  }

  let mic: MediaStream | null = null;
  if (settings.micDeviceId) {
    try {
      mic = await navigator.mediaDevices.getUserMedia({
        audio: {
          deviceId: { exact: settings.micDeviceId },
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
        },
      });
    } catch {
      // A missing or busy microphone must not abort a screen recording.
      mic = null;
    }
  }

  const desktopAudio = desktop.getAudioTracks();
  let ctx: AudioContext | null = null;
  let analyser: AnalyserNode | null = null;
  let mixedTrack: MediaStreamTrack | null = null;

  if (mic || desktopAudio.length) {
    ctx = new AudioContext();
    const destination = ctx.createMediaStreamDestination();
    if (desktopAudio.length) {
      ctx.createMediaStreamSource(new MediaStream(desktopAudio)).connect(destination);
    }
    if (mic) {
      const src = ctx.createMediaStreamSource(mic);
      const gain = ctx.createGain();
      gain.gain.value = settings.micGain;
      analyser = ctx.createAnalyser();
      analyser.fftSize = 1024;
      src.connect(gain);
      gain.connect(analyser);
      gain.connect(destination);
    }
    mixedTrack = destination.stream.getAudioTracks()[0] || null;
  }

  const stream = new MediaStream(mixedTrack ? [videoTrack, mixedTrack] : [videoTrack]);

  const buffer = analyser ? new Float32Array(analyser.fftSize) : null;
  const micLevel = analyser && buffer
    ? () => {
        analyser.getFloatTimeDomainData(buffer);
        let sum = 0;
        for (let i = 0; i < buffer.length; i++) sum += buffer[i] * buffer[i];
        return Math.min(1, Math.sqrt(sum / buffer.length) * 4);
      }
    : null;

  const cleanup = () => {
    desktop.getTracks().forEach((t) => t.stop());
    mic?.getTracks().forEach((t) => t.stop());
    stream.getTracks().forEach((t) => t.stop());
    void ctx?.close().catch(() => undefined);
  };

  return { stream, micLevel, systemAudioOn, cleanup };
}

/**
 * A recording crosses to the main process as base64 over IPC, which cannot be
 * done in one `String.fromCharCode` spread - a multi-megabyte array overflows
 * the argument stack. Chunked, and yielding between chunks so a long capture
 * does not freeze the window while it encodes.
 */
export async function blobToBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const CHUNK = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
    if (i % (CHUNK * 64) === 0) await new Promise((r) => setTimeout(r, 0));
  }
  return btoa(binary);
}

export function formatElapsed(ms: number): string {
  const total = Math.floor(ms / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h > 0
    ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
    : `${m}:${String(s).padStart(2, '0')}`;
}

export function formatSize(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(0)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}
