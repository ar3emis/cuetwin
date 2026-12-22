import React, { useCallback, useEffect, useState } from 'react';
import {
  DEFAULT_CAPTURE_SETTINGS,
  loadCaptureSettings,
  pauseResumeRecording,
  saveCaptureSettings,
  subscribeRecorder,
  type RecorderState,
} from '../media/recorderController';
import { formatElapsed, formatSize, type CaptureSource } from '../media/screenCapture';
import type { CaptureSettings } from '../media/screenCapture';

interface Props {
  open: boolean;
  onClose: () => void;
}

const HEIGHTS = [
  { value: 0, label: 'Native' },
  { value: 2160, label: '4K - 2160p' },
  { value: 1440, label: '1440p' },
  { value: 1080, label: '1080p' },
  { value: 720, label: '720p' },
];
const RATES = [24, 30, 60];

/**
 * Recording settings.
 *
 * This window chooses *what* gets recorded; the toolbar button starts and stops
 * it. That split is why the capture itself lives in recorderController rather
 * than here - a recording has to survive this window being closed, and closing
 * the settings mid-take must not end the take.
 *
 * Two source kinds, the way OBS splits them: a whole monitor, or one window - 
 * the latter is what covers a game, since a game running windowed or borderless
 * shows up in the window list. A game in exclusive fullscreen is recorded by
 * picking its monitor instead, which the UI says rather than leaving to be
 * discovered.
 */
export const ScreenRecorder: React.FC<Props> = ({ open, onClose }) => {
  const [sources, setSources] = useState<CaptureSource[]>([]);
  const [kind, setKind] = useState<'screen' | 'window'>('screen');
  const [settings, setSettings] = useState<CaptureSettings>(() => loadCaptureSettings());
  const [mics, setMics] = useState<MediaDeviceInfo[]>([]);
  const [rec, setRec] = useState<RecorderState>({
    phase: 'idle', elapsed: 0, bytes: 0, sourceName: '', error: null, notice: null, level: 0, previewStill: null,
  });
  const [listError, setListError] = useState<string | null>(null);

  const live = rec.phase === 'recording' || rec.phase === 'paused';

  useEffect(() => subscribeRecorder(setRec), []);

  // Escape closes the panel. It only chooses settings now, so there is nothing
  // here that a stray Escape could interrupt.
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  // Every change is remembered, because the toolbar button records with these
  // settings without opening this window.
  const update = useCallback((patch: Partial<CaptureSettings>) => {
    setSettings((current) => {
      const next = { ...current, ...patch };
      saveCaptureSettings(next);
      return next;
    });
  }, []);

  const loadSources = useCallback(async () => {
    const res = await window.cuetwin?.captureSources?.();
    if (!res?.ok) {
      setListError(res?.error || 'Could not list the screens and windows to record.');
      return;
    }
    setListError(null);
    setSources(res.sources);
    setSettings((current) => {
      if (current.sourceId && res.sources.some((s) => s.id === current.sourceId)) return current;
      const first = res.sources.find((s) => s.kind === kind) || res.sources[0];
      if (!first) return current;
      const next = { ...current, sourceId: first.id, sourceLabel: first.name };
      saveCaptureSettings(next);
      return next;
    });
  }, [kind]);

  useEffect(() => {
    if (!open) return;
    void loadSources();
    void navigator.mediaDevices
      .enumerateDevices()
      .then((all) => setMics(all.filter((d) => d.kind === 'audioinput')))
      .catch(() => undefined);
  }, [open, loadSources]);

  // Window titles change as the user works, so the list refreshes while the
  // picker is open - but never mid-recording, where re-enumerating costs frames.
  useEffect(() => {
    if (!open || live) return;
    const timer = setInterval(() => void loadSources(), 4000);
    return () => clearInterval(timer);
  }, [open, live, loadSources]);

  if (!open) return null;

  const shown = sources.filter((s) => s.kind === kind);

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal recorder-modal" onClick={(e) => e.stopPropagation()}>
        <h2>Recording settings</h2>

        <div className="capture-kind" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={kind === 'screen'}
            className={`btn ${kind === 'screen' ? 'primary' : 'ghost'}`}
            disabled={live}
            onClick={() => setKind('screen')}
          >
            Display
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={kind === 'window'}
            className={`btn ${kind === 'window' ? 'primary' : 'ghost'}`}
            disabled={live}
            onClick={() => setKind('window')}
          >
            Window / Game
          </button>
          <button type="button" className="btn ghost" disabled={live} onClick={() => void loadSources()}>
            Refresh
          </button>
        </div>

        {kind === 'window' && (
          <p className="voice-clone-hint">
            Pick the game's window. A game running in exclusive fullscreen will not
            appear here - record its <b>Display</b> instead.
          </p>
        )}

        <div className="capture-sources">
          {listError && <p className="recorder-error">{listError}</p>}
          {!listError && shown.length === 0 && (
            <p className="recorder-error">No {kind === 'screen' ? 'displays' : 'windows'} found.</p>
          )}
          {shown.map((s) => (
            <button
              key={s.id}
              type="button"
              className={`capture-source${s.id === settings.sourceId ? ' active' : ''}`}
              disabled={live}
              onClick={() => update({ sourceId: s.id, sourceLabel: s.name })}
              title={s.name}
            >
              {s.thumbnail ? <img src={s.thumbnail} alt="" /> : <div className="capture-source-blank" />}
              <span className="capture-source-name">
                {s.icon && <img className="capture-source-icon" src={s.icon} alt="" />}
                {s.name}
              </span>
              {s.width && s.height && (
                <span className="capture-source-dim">
                  {s.width} x {s.height}{s.primary ? ' - primary' : ''}
                </span>
              )}
            </button>
          ))}
        </div>

        <div className="form-grid">
          <div className="field">
            <label>Resolution</label>
            <select className="voice-picker" value={settings.maxHeight} disabled={live}
              onChange={(e) => update({ maxHeight: Number(e.target.value) })}>
              {HEIGHTS.map((h) => <option key={h.value} value={h.value}>{h.label}</option>)}
            </select>
          </div>
          <div className="field">
            <label>Frame rate</label>
            <select className="voice-picker" value={settings.fps} disabled={live}
              onChange={(e) => update({ fps: Number(e.target.value) })}>
              {RATES.map((r) => <option key={r} value={r}>{r} fps</option>)}
            </select>
          </div>
          <div className="field">
            <label>Quality</label>
            <select
              className="voice-picker"
              value={settings.quality}
              disabled={live}
              onChange={(e) => update({ quality: e.target.value as CaptureSettings['quality'] })}
              title="Higher quality means a bigger file. Recordings are encoded on the GPU, so the cost is disk rather than frames."
            >
              <option value="balanced">Balanced - smallest file</option>
              <option value="high">High</option>
              <option value="max">Maximum - archival</option>
            </select>
          </div>
          <div className="field">
            <label>Microphone</label>
            <select className="voice-picker" value={settings.micDeviceId || ''} disabled={live}
              onChange={(e) => update({ micDeviceId: e.target.value || null })}>
              <option value="">None</option>
              {mics.map((m, i) => (
                <option key={m.deviceId} value={m.deviceId}>{m.label || `Microphone ${i + 1}`}</option>
              ))}
            </select>
          </div>
          <div className="field">
            <label>
              <input type="checkbox" checked={settings.systemAudio} disabled={live}
                onChange={(e) => update({ systemAudio: e.target.checked })} style={{ marginRight: 6 }} />
              Record desktop sound
            </label>
          </div>
        </div>

{/* While a take runs, the picture is on the main canvas; what is useful
            here is the part the canvas cannot show - how much has been written,
            and whether the microphone is actually hearing anything. */}
        {live && (
          <div className="capture-hud inline">
            <span className={`capture-dot${rec.phase === 'recording' ? ' on' : ''}`} />
            {formatElapsed(rec.elapsed)} - {formatSize(rec.bytes)}
            <span className="capture-level"><i style={{ width: `${Math.round(rec.level * 100)}%` }} /></span>
          </div>
        )}

        {rec.notice && <p className="voice-clone-hint">{rec.notice}</p>}
        {rec.error && <p className="recorder-error">{rec.error}</p>}

{/* Starting and stopping live on the Record button, so this panel only
            decides what gets captured. Pause is kept because it is the one
            control with nowhere else to be, and only while a take is running. */}
        {live && (
          <footer className="modal-actions">
            <button className="btn" onClick={pauseResumeRecording}>
              {rec.phase === 'paused' ? 'Resume' : 'Pause'}
            </button>
          </footer>
        )}
        <p className="voice-clone-hint">
          Recordings are written into this project's <b>recordings</b> folder as they
          happen, so a crash keeps everything up to that moment. <b>Record</b> or
          <b>Alt+Right</b> starts and stops (works even when CueTwin is in the background);
          <b>Alt+P</b> pauses or resumes; the gear closes this panel again.
        </p>
      </div>
    </div>
  );
};

export { DEFAULT_CAPTURE_SETTINGS };
