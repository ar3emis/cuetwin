import React, { useEffect, useMemo, useRef, useState } from 'react';
import { blobToBase64, pickAudioMimeType } from '../media/audioCapture';
import { StudioSelect } from './StudioSelect';

const MicGlyph: React.FC = () => (
  <svg className="studio-select-leading" viewBox="0 0 24 24" width="16" height="16" aria-hidden focusable="false">
    <path d="M12 3a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3z" fill="currentColor" />
    <path d="M5 11a1 1 0 0 1 2 0 5 5 0 0 0 10 0 1 1 0 1 1 2 0 7 7 0 0 1-6 6.93V20h2a1 1 0 1 1 0 2H9a1 1 0 1 1 0-2h2v-2.07A7 7 0 0 1 5 11z" fill="currentColor" />
  </svg>
);

export type VoiceSample = { name: string; path: string; url?: string; seconds?: number };
type Phase = 'idle' | 'opening' | 'recording' | 'saving' | 'retry';

/** Records clone references only; never inserts clips into the editor timeline. */
export const VoiceSampleRecorder: React.FC<{
  disabled: boolean;
  onSample: (sample: VoiceSample) => void;
  onBusyChange: (busy: boolean) => void;
  /** Optional line to read while recording (Professional Clone). */
  prompt?: string;
  /** Reject takes shorter than this (seconds). */
  minSeconds?: number;
}> = ({ disabled, onSample, onBusyChange, prompt, minSeconds = 0 }) => {
  const [phase, setPhase] = useState<Phase>('idle');
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const [deviceId, setDeviceId] = useState('');
  const [seconds, setSeconds] = useState(0);
  const [level, setLevel] = useState(0);
  const [error, setError] = useState('');
  const mounted = useRef(false);
  const recorder = useRef<MediaRecorder | null>(null);
  const stream = useRef<MediaStream | null>(null);
  const context = useRef<AudioContext | null>(null);
  const timer = useRef<number>();
  const cancelled = useRef(false);
  const locked = useRef(false);
  const pending = useRef<{ blob: Blob; extension: string; seconds: number } | null>(null);
  const peakRef = useRef(0);
  const callbacks = useRef({ onSample, onBusyChange });
  callbacks.current = { onSample, onBusyChange };

  const release = () => {
    window.clearInterval(timer.current);
    stream.current?.getTracks().forEach((track) => { track.onended = null; track.stop(); });
    stream.current = null;
    void context.current?.close().catch(() => undefined);
    context.current = null;
  };
  const idle = () => {
    locked.current = false;
    setPhase('idle');
    setLevel(0);
    callbacks.current.onBusyChange(false);
  };

  useEffect(() => {
    mounted.current = true;
    const list = async () => {
      try {
        const all = await navigator.mediaDevices.enumerateDevices();
        if (mounted.current) setDevices(all.filter((device) => device.kind === 'audioinput'));
      } catch { /* Recording reports actionable device/permission errors. */ }
    };
    void list();
    navigator.mediaDevices?.addEventListener('devicechange', list);
    return () => {
      mounted.current = false;
      cancelled.current = true;
      if (recorder.current?.state !== 'inactive') recorder.current?.stop();
      release();
      navigator.mediaDevices?.removeEventListener('devicechange', list);
      callbacks.current.onBusyChange(false);
    };
  }, []);

  const save = async () => {
    const take = pending.current;
    if (!take) return;
    if (minSeconds > 0 && take.seconds < minSeconds) {
      setError(`Hold for at least ${minSeconds}s so this line has enough speech.`);
      setPhase('retry');
      return;
    }
    if (peakRef.current < 0.04) {
      setError('That take was too quiet. Move closer to the mic and try again.');
      setPhase('retry');
      return;
    }
    setPhase('saving');
    setError('');
    try {
      const result = await window.cuetwin?.saveRecording({
        dataBase64: await blobToBase64(take.blob), extension: take.extension,
      });
      if (!result?.ok || !result.path || !result.url) throw new Error(result?.error || 'Could not save this sample.');
      if (!mounted.current) return;
      callbacks.current.onSample({
        name: `Mic sample ${new Date().toLocaleTimeString()}`,
        path: result.path, url: result.url, seconds: take.seconds,
      });
      pending.current = null;
      idle();
    } catch (err) {
      if (!mounted.current) return;
      setError(`${err instanceof Error ? err.message : 'Could not save this sample.'} Your take is still available. Retry saving or discard it.`);
      setPhase('retry');
    }
  };

  const start = async () => {
    if (locked.current || disabled) return;
    locked.current = true;
    peakRef.current = 0;
    cancelled.current = false;
    callbacks.current.onBusyChange(true);
    setPhase('opening');
    setError('');
    setSeconds(0);
    try {
      const input = await navigator.mediaDevices.getUserMedia({
        audio: deviceId ? { deviceId: { exact: deviceId } } : true,
        video: false,
      });
      if (!mounted.current || cancelled.current) {
        input.getTracks().forEach((track) => track.stop());
        if (mounted.current) idle();
        return;
      }
      stream.current = input;
      void navigator.mediaDevices.enumerateDevices().then((all) => {
        if (mounted.current) setDevices(all.filter((device) => device.kind === 'audioinput'));
      }).catch(() => undefined);
      const format = pickAudioMimeType();
      const rec = new MediaRecorder(input, format.mimeType ? { mimeType: format.mimeType } : undefined);
      recorder.current = rec;
      const chunks: BlobPart[] = [];
      const started = performance.now();
      let stopped = 0;
      rec.ondataavailable = (event) => { if (event.data.size) chunks.push(event.data); };
      rec.onstop = () => {
        release();
        recorder.current = null;
        if (!mounted.current) return;
        if (cancelled.current) { idle(); return; }
        const duration = ((stopped || performance.now()) - started) / 1000;
        const blob = new Blob(chunks, { type: rec.mimeType || format.mimeType || 'audio/webm' });
        if (!blob.size || duration < 1) {
          setError('Sample too short. Record at least a full sentence, then stop.');
          idle();
          return;
        }
        pending.current = { blob, extension: format.extension, seconds: duration };
        void save();
      };
      rec.onerror = () => {
        cancelled.current = true;
        setError('Microphone recording failed. Check your input and try again.');
        if (rec.state !== 'inactive') rec.stop();
        release();
        idle();
      };
      input.getAudioTracks().forEach((track) => {
        track.onended = () => {
          if (rec.state !== 'inactive') {
            stopped = performance.now();
            setError('Microphone disconnected. Saving the captured sample.');
            rec.stop();
          }
        };
      });
      let analyser: AnalyserNode | undefined;
      try {
        const ctx = new AudioContext();
        context.current = ctx;
        analyser = ctx.createAnalyser();
        analyser.fftSize = 256;
        ctx.createMediaStreamSource(input).connect(analyser);
        void ctx.resume().catch(() => undefined);
      } catch { /* Record without a meter. */ }
      const wave = new Uint8Array(256);
      rec.start(1000);
      setPhase('recording');
      timer.current = window.setInterval(() => {
        setSeconds((performance.now() - started) / 1000);
        if (analyser) {
          analyser.getByteTimeDomainData(wave);
          const next = Math.min(1, Math.max(...wave.map((value) => Math.abs(value - 128))) / 96);
          peakRef.current = Math.max(peakRef.current, next);
          setLevel(next);
        }
      }, 100);
    } catch (err) {
      release();
      if (!mounted.current) return;
      const name = err instanceof Error ? err.name : '';
      setError(name === 'NotAllowedError'
        ? 'Microphone access denied. Allow microphone access in Windows Settings  ->  Privacy & security  ->  Microphone, then retry.'
        : name === 'NotFoundError' || name === 'OverconstrainedError'
          ? 'Microphone unavailable. Connect a microphone or choose a different input.'
          : `Could not start recording: ${err instanceof Error ? err.message : 'Check your microphone.'}`);
      idle();
    }
  };

  const discard = () => {
    cancelled.current = true;
    pending.current = null;
    if (recorder.current && recorder.current.state !== 'inactive') recorder.current.stop();
    release();
    if (phase !== 'opening') idle();
  };

  const micOptions = useMemo(() => {
    const listed = devices.filter((device) => device.deviceId && device.deviceId !== 'default');
    return [
      { value: '', label: 'System default microphone' },
      ...listed.map((device, index) => ({
        value: device.deviceId,
        label: device.label || `Microphone ${index + 1}`,
      })),
    ];
  }, [devices]);

  const clock = `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`;

  return <div className="voice-sample-recorder">
    <div className="voice-sample-heading">
      <strong>Record voice samples</strong>
      <p>Record a complete sentence in a quiet room. Add as many takes as you like, then listen and remove any you don't want.</p>
    </div>
    {prompt ? (
      <p className="voice-sample-prompt" aria-live="polite">
        <strong>Read aloud:</strong> {prompt}
      </p>
    ) : null}
    <StudioSelect
      label="Microphone"
      ariaLabel="Sample microphone"
      value={deviceId}
      disabled={disabled || phase !== 'idle'}
      onChange={setDeviceId}
      leading={<MicGlyph />}
      options={micOptions}
    />
    <div className="voice-sample-controls">
      {phase === 'idle' && <button type="button" className="btn" disabled={disabled} onClick={() => void start()}>Record sample</button>}
      {phase === 'opening' && <span role="status">Opening microphone...</span>}
      {phase === 'recording' && <>
        <button type="button" className="btn primary" onClick={() => { setPhase('saving'); recorder.current?.stop(); }}>Stop &amp; add sample</button>
        <span className="voice-sample-clock" role="status">Recording - {clock}</span>
        <div className="studio-level" role="meter" aria-label="Microphone level" aria-valuemin={0} aria-valuemax={1} aria-valuenow={Number(level.toFixed(2))}>
          <i style={{ width: `${Math.max(6, Math.round(level * 100))}%` }} />
        </div>
      </>}
      {phase === 'saving' && <span role="status">Saving sample...</span>}
      {phase === 'retry' && <button type="button" className="btn" onClick={() => void save()}>Retry saving</button>}
      {(phase === 'recording' || phase === 'retry') && <button type="button" className="btn ghost" onClick={discard}>Discard take</button>}
    </div>
    {error && <p role="alert" className="voice-sample-error">{error}</p>}
  </div>;
};
