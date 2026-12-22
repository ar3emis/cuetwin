import React, { useCallback, useEffect, useRef, useState } from 'react';
import { v4 as uuid } from 'uuid';
import { useProjectStore } from '../store/projectStore';
import { toast } from '../ui/toast';
import { pickAudioMimeType } from '../media/audioCapture';
import { levelLiveMic, VOICE_MIC_AUDIO } from '../media/micCapture';
import { getAudioMixSettings } from '../media/audioMixSettings';
import { openProjectPath } from '../media/voiceLibrary';
import { registerVoiceRecorderCapture, stopTimelineForRecording } from '../media/recordVoice';
import { scheduleAutoDetectScript } from '../media/autoDetectVoiceScript';
import { isTextEntry } from '../ui/keyboard';
import type { MediaAsset, TimelineClip } from '../types';

interface Props {
  open: boolean;
  onClose: () => void;
}

type Phase = 'idle' | 'recording' | 'paused' | 'saving';

/** Bars in the live spectrum. Enough to read as a spectrum, few enough to stay legible. */
const SPECTRUM_BARS = 28;


function formatElapsed(ms: number): string {
  const total = Math.floor(ms / 1000);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

export const VoiceRecorder: React.FC<Props> = ({ open, onClose }) => {
  const appendClips = useProjectStore((s) => s.appendClips);
  const commit = useProjectStore((s) => s.commit);
  const panelRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<{ px: number; py: number; ox: number; oy: number } | null>(null);
  const [offset, setOffset] = useState({ x: 0, y: 0 });


  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const [deviceId, setDeviceId] = useState<string>('');
  const [phase, setPhase] = useState<Phase>('idle');
  const [elapsed, setElapsed] = useState(0);
  const [level, setLevel] = useState(0);
  const [spectrum, setSpectrum] = useState<number[]>(() => new Array(SPECTRUM_BARS).fill(0));
  const [error, setError] = useState<string | null>(null);
  /**
   * Only set after a sustained stretch of silence. Reacting to a single quiet
   * frame made this flicker between words, and the line appearing and vanishing
   * shoved the whole dialog up and down.
   */
  const [noSignal, setNoSignal] = useState(false);

  const recorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<BlobPart[]>([]);
  const streamRef = useRef<MediaStream | null>(null);
  const startedAtRef = useRef(0);
  /** Milliseconds banked by earlier segments, so pausing does not restart the clock. */
  const accumulatedRef = useRef(0);
  /**
   * The elapsed time as a ref as well as state. `recorder.onstop` is installed
   * once, when recording starts, so it closes over that render's `elapsed` - 
   * which is always 0. Reading the ref instead is what makes the saved clip the
   * length actually recorded.
   */
  const elapsedMsRef = useRef(0);
  const lastSoundRef = useRef(0);
  /** Elapsed ms of the last audible sample (wall clock of the take, not Date.now). */
  const lastSoundElapsedRef = useRef(0);
  /**
   * Frozen when Stop/Cancel is pressed. Measuring again inside onstop adds the
   * MediaRecorder flush delay as fake empty trail on the clip.
   */
  const stoppedElapsedRef = useRef(0);
  const timerRef = useRef<number | undefined>(undefined);
  const rafRef = useRef<number | undefined>(undefined);
  const audioCtxRef = useRef<AudioContext | null>(null);
  /** Set when the user cancels, so the stop handler discards instead of saving. */
  const cancelledRef = useRef(false);

  const teardownStream = useCallback(() => {
    if (rafRef.current !== undefined) cancelAnimationFrame(rafRef.current);
    rafRef.current = undefined;
    window.clearInterval(timerRef.current);
    timerRef.current = undefined;
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    void audioCtxRef.current?.close().catch(() => undefined);
    audioCtxRef.current = null;
    setLevel(0);
  }, []);

  // Enumerate inputs when the window opens. Labels only appear once permission
  // has been granted at least once, so this may show generic names first.
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    void (async () => {
      try {
        const list = await navigator.mediaDevices.enumerateDevices();
        if (cancelled) return;
        const mics = list.filter((d) => d.kind === 'audioinput');
        setDevices(mics);
        setDeviceId((current) => current || mics[0]?.deviceId || '');
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Could not list microphones.');
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [open]);

  const startRecording = useCallback(async () => {
    setError(null);
    cancelledRef.current = false;
    chunksRef.current = [];
    stopTimelineForRecording();
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
          ...VOICE_MIC_AUDIO,
        },
      });
      streamRef.current = stream;

      // Live level meter, so it is obvious the mic is actually picking up sound.
      const ctx = new AudioContext();
      audioCtxRef.current = ctx;
      void ctx.resume().catch(() => undefined);
      const leveled = levelLiveMic(ctx, stream);
      const analyser = leveled.analyser;
      const wave = new Uint8Array(analyser.frequencyBinCount);
      const freq = new Uint8Array(analyser.frequencyBinCount);
      // Speech lives in the bottom of the range; spreading the bars over the
      // whole FFT would leave most of them permanently flat.
      const usableBins = Math.floor(analyser.frequencyBinCount * 0.62);
      const tick = () => {
        analyser.getByteTimeDomainData(wave);
        let peak = 0;
        for (let i = 0; i < wave.length; i++) peak = Math.max(peak, Math.abs(wave[i] - 128));
        setLevel(Math.min(1, peak / 96));

        analyser.getByteFrequencyData(freq);
        const bars = new Array(SPECTRUM_BARS);
        for (let b = 0; b < SPECTRUM_BARS; b++) {
          // Bins per bar grow with frequency, so the low end - where the voice
          // actually is - gets the resolution instead of the empty top octaves.
          const lo = Math.floor(usableBins * (b / SPECTRUM_BARS) ** 1.6);
          const hi = Math.max(lo + 1, Math.floor(usableBins * ((b + 1) / SPECTRUM_BARS) ** 1.6));
          let sum = 0;
          for (let i = lo; i < hi; i++) sum += freq[i];
          bars[b] = Math.min(1, sum / (hi - lo) / 190);
        }
        setSpectrum(bars);

        const now = Date.now();
        if (peak / 96 > 0.015 && recorderRef.current?.state === 'recording') {
          lastSoundRef.current = now;
          lastSoundElapsedRef.current =
            accumulatedRef.current + (Date.now() - startedAtRef.current);
        }
        setNoSignal(now - lastSoundRef.current > 1500);
        rafRef.current = requestAnimationFrame(tick);
      };
      tick();

      const { mimeType, extension } = pickAudioMimeType();
      const recorder = new MediaRecorder(leveled.stream, mimeType ? { mimeType } : undefined);
      recorderRef.current = recorder;

      recorder.ondataavailable = (e) => {
        if (e.data.size > 0) chunksRef.current.push(e.data);
      };

      recorder.onstop = () => {
        const blob = new Blob(chunksRef.current, { type: mimeType || 'audio/webm' });
        chunksRef.current = [];
        teardownStream();
        setSpectrum(new Array(SPECTRUM_BARS).fill(0));
        setLevel(0);
        setNoSignal(false);
        if (cancelledRef.current) {
          setPhase('idle');
          setElapsed(0);
          return;
        }
        // Prefer the elapsed frozen at Stop click. Re-reading Date.now() here
        // includes MediaRecorder flush latency as empty trail on the clip.
        const frozen =
          stoppedElapsedRef.current > 0
            ? stoppedElapsedRef.current
            : Math.max(elapsedMsRef.current, accumulatedRef.current);
        // Crop hush after the last audible sample, but keep a soft pad so
        // quiet endings (s/t/f, decaying vowels) are not cut off.
        const TRAIL_PAD_MS = 280;
        const MIN_TRAIL_CUT_MS = 450;
        const audibleEnd =
          lastSoundElapsedRef.current > 0
            ? lastSoundElapsedRef.current + TRAIL_PAD_MS
            : frozen;
        let measuredMs = frozen;
        if (frozen - audibleEnd > MIN_TRAIL_CUT_MS) {
          measuredMs = Math.max(200, Math.min(frozen, audibleEnd));
        }
        void save(blob, extension, measuredMs);
      };

      recorder.start();
      startedAtRef.current = Date.now();
      accumulatedRef.current = 0;
      elapsedMsRef.current = 0;
      lastSoundElapsedRef.current = 0;
      stoppedElapsedRef.current = 0;
      lastSoundRef.current = Date.now();
      setElapsed(0);
      setPhase('recording');
      timerRef.current = window.setInterval(() => {
        elapsedMsRef.current = accumulatedRef.current + (Date.now() - startedAtRef.current);
        setElapsed(elapsedMsRef.current);
      }, 100);
    } catch (err) {
      teardownStream();
      setPhase('idle');
      setError(
        err instanceof Error
          ? `Could not start recording: ${err.message}`
          : 'Could not start recording.',
      );
    }
    // save is stable enough for this callback; re-creating it would restart the meter.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [deviceId, teardownStream]);

  const save = async (blob: Blob, extension: string, measuredMs: number) => {
    setPhase('saving');
    try {
      // Raw bytes over IPC - base64 was doubling memory and time on long takes.ng memory and time on long takes.
      const data = new Uint8Array(await blob.arrayBuffer());
      const res = await window.cuetwin?.saveRecording({
        data,
        extension,
        projectPath: openProjectPath() || undefined,
        measuredMs,
        skipProbe: true,
      });
      if (!res?.ok || !res.path || !res.url) {
        setPhase('idle');
        setError(res?.error || 'Could not save the recording.');
        return;
      }

      const liveState = useProjectStore.getState();
      const fps = liveState.settings.fps;
      const dropFrame = liveState.playhead;
      // MediaRecorder writes WebM for streaming, so the container carries no
      // Duration element. Wall-clock length is reliable; probe is skipped so
      // the take lands on the timeline immediately.
      const seconds = measuredMs / 1000;
      const durationFrames = Math.max(1, Math.ceil(seconds * fps));

      const assetId = uuid();
      const asset: MediaAsset = {
        id: assetId,
        name: res.name || 'Voice recording',
        kind: 'audio',
        path: res.path,
        url: res.url,
        durationFrames,
        hasAudio: true,
        probed: false,
        thumbColor: '#f0a05a',
      };

      const audioTrack = liveState.tracks.find((t) => t.kind === 'audio');
      const clip: TimelineClip = {
        id: uuid(),
        assetId: asset.id,
        kind: 'audio',
        trackId: audioTrack?.id || '',
        name: asset.name,
        // Drop on the live playhead so parking it while recording still aims the take.
        startFrame: dropFrame,
        durationFrames,
        trimBefore: 0,
        volume: 1,
        src: asset.url,
        color: '#f0a05a',
      };

      commit('Add voice recording');
      useProjectStore.setState((s) => ({ assets: [...s.assets, asset] }));
      const [placed] = appendClips([clip]);
      const placedTrack = useProjectStore.getState().tracks.find((t) => t.id === placed.trackId)!;

      toast(`Added a ${seconds.toFixed(1)}s voice recording to ${placedTrack.name} at ${(dropFrame / fps).toFixed(1)}s.`, 'info');
      // Speech takes need a script for regenerate - detect as soon as the file exists.
      scheduleAutoDetectScript(placed.id, { delayMs: 200 });

      setPhase('idle');
      setElapsed(0);
      onClose();

      // Loudness / enhance used to block place for many seconds. Run it in the
      // background and swap the asset URL when finished.
      const mix = getAudioMixSettings();
      const rawPath = res.path;
      if (mix.applyOnRecord && window.cuetwin?.processAudioFile) {
        void window.cuetwin.processAudioFile(rawPath, {
          targetLufs: mix.targetLufs,
          truePeakDb: mix.truePeakDb,
          evenDynamics: mix.evenDynamics,
          enhanceWithAi: mix.enhanceWithAi,
          startEngine: mix.enhanceWithAi,
          // Land at the level of the voice around it, not the global target.
          matchProject: mix.matchProject,
          projectPath: openProjectPath() || undefined,
          sequenceId: liveState.activeSequenceId,
          nearFrame: dropFrame,
          excludeClipIds: [placed.id],
        }).then((processed) => {
          if (!processed?.ok || !processed.path || !processed.url) return;
          useProjectStore.setState((st) => ({
            assets: st.assets.map((a) =>
              a.id === assetId
                ? {
                    ...a,
                    path: processed.path!,
                    url: processed.url!,
                    name: processed.name || a.name,
                    durationFrames: (() => {
                      if (!(processed.durationSeconds && processed.durationSeconds > 0.05)) {
                        return a.durationFrames;
                      }
                      const next = Math.max(1, Math.ceil(processed.durationSeconds * fps));
                      // Loudness rewrite must not put back the empty trail we cropped at place.
                      return Math.min(next, a.durationFrames);
                    })(),
                    probed: true,
                  }
                : a,
            ),
            clips: st.clips.map((c) =>
              c.assetId === assetId
                ? {
                    ...c,
                    src: processed.url!,
                    name: processed.name || c.name,
                    durationFrames: (() => {
                      if (!(processed.durationSeconds && processed.durationSeconds > 0.05)) {
                        return c.durationFrames;
                      }
                      const next = Math.max(1, Math.ceil(processed.durationSeconds * fps));
                      return Math.min(next, c.durationFrames);
                    })(),
                  }
                : c,
            ),
          }));
          // Loudness rewrite changed the audio bytes - refresh the transcript.
          const live = useProjectStore.getState();
          for (const c of live.clips) {
            if (c.assetId === assetId && c.kind === 'audio') {
              scheduleAutoDetectScript(c.id, { force: true, delayMs: 250 });
            }
          }
        });
      }
    } catch (err) {
      setPhase('idle');
      setError(err instanceof Error ? err.message : 'Could not save the recording.');
    }
  };

  const stopAndSave = useCallback(() => {
    // Checked against the recorder itself, not the `phase` state: a second
    // stop/cancel landing before the first one's onstop has re-rendered would
    // otherwise re-arm cancelledRef and call stop() on an already-inactive
    // recorder, which throws and drops the take silently.
    const recorder = recorderRef.current;
    if (!recorder || recorder.state === 'inactive') return;
    cancelledRef.current = false;
    // Freeze length at the click - not later in onstop after flush delay.
    stoppedElapsedRef.current =
      recorder.state === 'paused'
        ? accumulatedRef.current
        : accumulatedRef.current + (Date.now() - startedAtRef.current);
    elapsedMsRef.current = stoppedElapsedRef.current;
    // A paused recorder still has to be resumed before stop() will flush the
    // last segment, otherwise the tail of the take is dropped.
    if (recorder.state === 'paused') recorder.resume();
    recorder.stop();
  }, []);

  /** Discard the take but stay open so the user can go again. */
  const cancelRecording = useCallback(() => {
    const recorder = recorderRef.current;
    if (!recorder || recorder.state === 'inactive') return false;
    cancelledRef.current = true;
    stoppedElapsedRef.current =
      recorder.state === 'paused'
        ? accumulatedRef.current
        : accumulatedRef.current + (Date.now() - startedAtRef.current);
    if (recorder.state === 'paused') recorder.resume();
    recorder.stop();
    return true;
  }, []);

  /**
   * Pause banks the elapsed time and stops the encoder; resuming picks the take
   * up where it left off, so both halves land in one continuous recording
   * rather than two clips the user has to join.
   */
  const togglePause = useCallback(() => {
    const recorder = recorderRef.current;
    if (!recorder) return;
    if (phase === 'recording' && recorder.state === 'recording') {
      recorder.pause();
      accumulatedRef.current += Date.now() - startedAtRef.current;
      elapsedMsRef.current = accumulatedRef.current;
      window.clearInterval(timerRef.current);
      timerRef.current = undefined;
      setPhase('paused');
      return;
    }
    if (phase === 'paused' && recorder.state === 'paused') {
      recorder.resume();
      startedAtRef.current = Date.now();
      lastSoundRef.current = Date.now();
      timerRef.current = window.setInterval(() => {
        elapsedMsRef.current = accumulatedRef.current + (Date.now() - startedAtRef.current);
        setElapsed(elapsedMsRef.current);
      }, 100);
      setPhase('recording');
    }
  }, [phase]);

  const toggle = useCallback(() => {
    if (phase === 'idle') void startRecording();
    else if (phase === 'recording' || phase === 'paused') stopAndSave();
  }, [phase, startRecording, stopAndSave]);

  // Shortcuts while this panel is open: Space starts/stops the take. Play
  // is suppressed so Space cannot drive the timeline clock.
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      // Script boxes are contenteditable, not textareas - typing there is text.
      if (isTextEntry(e.target)) return;

      if ((e.key === 'p' || e.key === 'P') && (phase === 'recording' || phase === 'paused')) {
        e.preventDefault();
        togglePause();
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        // Escape always closes the window - it used to just discard a live
        // take and leave the dialog open, which looked like Escape did
        // nothing. Discard first so the mic never gets left hot.
        cancelRecording();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, cancelRecording, onClose, phase, togglePause]);

  useEffect(() => {
    if (!open) return;
    return registerVoiceRecorderCapture(() => {
      if (phase === 'saving') return;
      toggle();
    });
  }, [open, phase, toggle]);

  // The clock stays stopped for the whole take, so a stray Play cannot move
  // the playhead the take drops on or run the picture under the mic.
  const takeLive = phase === 'recording' || phase === 'paused';
  useEffect(() => {
    if (!takeLive) return;
    stopTimelineForRecording();
    return useProjectStore.subscribe((s) => {
      if (s.isPlaying) stopTimelineForRecording();
    });
  }, [takeLive]);

  // Never leave the microphone hot.
  useEffect(() => {
    if (open) return;
    if (recorderRef.current && (phase === 'recording' || phase === 'paused')) {
      cancelledRef.current = true;
      if (recorderRef.current.state === 'paused') recorderRef.current.resume();
      recorderRef.current.stop();
    }
    teardownStream();
    setPhase('idle');
    setElapsed(0);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  useEffect(() => teardownStream, [teardownStream]);

  if (!open) return null;

  const recording = phase === 'recording';
  const paused = phase === 'paused';
  const live = recording || paused;

  const onDragPointerDown = (e: React.PointerEvent<HTMLElement>) => {
    if ((e.target as HTMLElement).closest('button, select, input, textarea')) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    dragRef.current = { px: e.clientX, py: e.clientY, ox: offset.x, oy: offset.y };
  };
  const onDragPointerMove = (e: React.PointerEvent<HTMLElement>) => {
    const drag = dragRef.current;
    if (!drag) return;
    setOffset({ x: drag.ox + (e.clientX - drag.px), y: drag.oy + (e.clientY - drag.py) });
  };
  const onDragPointerUp = () => {
    dragRef.current = null;
  };

  return (
    <div
      ref={panelRef}
      className={`voice-recorder-float recorder${live ? ' is-live' : ''}`}
      role="dialog"
      aria-label="Voice recording"
      style={{ transform: `translate(calc(-50% + ${offset.x}px), ${offset.y}px)` }}
    >
      <h2
        className="voice-recorder-handle"
        onPointerDown={onDragPointerDown}
        onPointerMove={onDragPointerMove}
        onPointerUp={onDragPointerUp}
        onPointerCancel={onDragPointerUp}
      >
        Voice recording
      </h2>

        <div className="field" style={{ marginBottom: 14 }}>
          <label>Microphone</label>
          <select
            value={deviceId}
            disabled={live || phase === 'saving'}
            onChange={(e) => setDeviceId(e.target.value)}
          >
            {devices.length === 0 && <option value="">Default microphone</option>}
            {devices.map((d, i) => (
              <option key={d.deviceId || i} value={d.deviceId}>
                {d.label || `Microphone ${i + 1}`}
              </option>
            ))}
          </select>
        </div>

        <div className="recorder-stage">
          <button
            type="button"
            className={`record-button ${recording ? 'is-recording' : ''} ${paused ? 'is-paused' : ''}`}
            onClick={toggle}
            disabled={phase === 'saving'}
            title={live ? 'Stop and add to timeline (Space)' : 'Start recording (Space)'}
            aria-label={live ? 'Stop recording' : 'Start recording'}
          >
            <span className={live ? 'record-square' : 'record-dot'} />
          </button>

          <div
            className="record-level"
            style={{ transform: `scale(${1 + (recording ? level * 0.6 : 0)})` }}
            aria-hidden
          />
        </div>

        {/* Live spectrum. Shown whenever the mic is hot so it is obvious the
            input is working before committing to a long take. */}
        <div className={`recorder-spectrum ${recording ? 'live' : ''}`} aria-hidden>
          {spectrum.map((v, i) => (
            <span
              key={i}
              className="recorder-bar"
              style={{ height: `${Math.max(2, (recording ? v : 0) * 100)}%` }}
            />
          ))}
        </div>
        {/* Always rendered, only faded. A line that comes and goes with the
            signal resizes the dialog on every pause for breath. */}
        <p className={`recorder-warn ${recording && noSignal ? 'show' : ''}`} aria-live="polite">
          No signal from this microphone - check it is the right input and unmuted.
        </p>

        <div className="recorder-readout">
          <span className={`recorder-time ${recording ? 'live' : ''} ${paused ? 'paused' : ''}`}>
            {formatElapsed(elapsed)}
          </span>
          <span className="recorder-hint">
            {phase === 'saving'
              ? 'Saving...'
              : paused
                ? 'Paused - Space stops and adds the take - timeline audio is muted'
                : recording
                  ? 'Recording - Space stops and adds the take. Timeline audio is muted.'
                  : 'The editor stays open. Space starts and stops the take. Project audio stays muted while this window is open.'}
          </span>
        </div>

        {error && <p className="recorder-error">{error}</p>}

        <div className="modal-actions">
          <button
            className="btn"
            onClick={() => (live ? cancelRecording() : onClose())}
            disabled={phase === 'saving'}
          >
            {live ? 'Cancel take' : 'Close'}
          </button>
          {live && (
            <button className="btn" onClick={togglePause} title="Pause / resume (P)">
 {paused ? ' Resume' : ' Pause'}
            </button>
          )}
          <button className="btn primary" onClick={toggle} disabled={phase === 'saving'}>
            {live ? 'Stop & add' : 'Record'}
          </button>
        </div>
    </div>
  );
};
