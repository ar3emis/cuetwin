import React, { useEffect, useMemo, useState } from 'react';
import { applyTrackFlags, flattenCompounds, useProjectStore } from '../store/projectStore';
import type { AspectPreset, ExportCapabilities, ResolutionPreset } from '../types';
import { timelineExportPayload } from '../media/timelineExport';
import { exportTransitionsForRender } from '../edit/exportTransitions';
import {
  BITRATE_PRESETS_MBPS,
  EXPORT_FORMATS,
  EXPORT_FPS_CHOICES,
  audioOptionsFor,
  availableFormats,
  loadExportPrefs,
  proresApproxMbps,
  recommendedBitrateMbps,
  resolveExportFps,
  saveExportPrefs,
  type ExportFpsChoice,
  type ExportPrefs,
  type RateMode,
} from '../media/exportOptions';
import { clipSourceRates, formatRate, useFrameRateVersion } from '../media/mediaFrameRate';

interface Props {
  open: boolean;
  onClose: () => void;
  projectPath?: string;
}

function qualityLabel(q: number) {
  if (q >= 100) return 'Max';
  if (q >= 85) return 'High';
  if (q >= 50) return 'Good';
  return 'Draft';
}

function withExt(filePath: string, format: string) {
  const ext = `.${format}`;
  if (!filePath) return filePath;
  return filePath.replace(/\.[^./\\]+$/i, '') + ext;
}

function qualityFill(q: number) {
  return `${((q - 10) / 90) * 100}%`;
}

function joinExportPath(folder: string, fileName: string, format: string) {
  const stem = (fileName || 'export').replace(/[<>:"/\\|?*\u0000-\u001f]/g, ' ').trim() || 'export';
  const base = folder.replace(/[/\\]+$/, '');
  const sep = base.includes('\\') ? '\\' : '/';
  return `${base}${sep}${stem}.${format}`;
}

function splitExportPath(full: string) {
  const normalized = full.replace(/\\/g, '/');
  const i = normalized.lastIndexOf('/');
  if (i < 0) return { folder: '', fileName: full.replace(/\.[^./]+$/i, '') };
  const folder = full.slice(0, i);
  const base = full.slice(i + 1);
  return { folder, fileName: base.replace(/\.[^./\\]+$/i, '') };
}

export const ExportModal: React.FC<Props> = ({ open, onClose, projectPath }) => {
  const settings = useProjectStore((s) => s.settings);
  const setAspect = useProjectStore((s) => s.setAspect);
  const setResolution = useProjectStore((s) => s.setResolution);
  const exportJob = useProjectStore((s) => s.exportJob);
  const allClips = useProjectStore((s) => s.clips);
  const transitions = useProjectStore((s) => s.transitions);
  const tracks = useProjectStore((s) => s.tracks);
  const assets = useProjectStore((s) => s.assets);
  const sequences = useProjectStore((s) => s.sequences);
  const activeSequenceId = useProjectStore((s) => s.activeSequenceId);
  // Last-used export settings, restored on every open.
  const [prefs, setPrefs] = useState<ExportPrefs>(() => loadExportPrefs());
  const updatePrefs = (patch: Partial<ExportPrefs>) => setPrefs((p) => ({ ...p, ...patch }));
  useEffect(() => saveExportPrefs(prefs), [prefs]);
  const [caps, setCaps] = useState<ExportCapabilities | null>(null);
  useEffect(() => {
    if (!open || caps) return;
    const probe = window.cuetwin?.exportCapabilities;
    if (!probe) {
      setCaps({ ok: false, error: 'This build cannot report encoders.' });
      return;
    }
    void probe().then(setCaps).catch(() => setCaps({ ok: false }));
  }, [open, caps]);
  const formatChoices = availableFormats(caps);
  const chosenFormat =
    formatChoices.find((f) => f.option.id === prefs.formatId && f.available !== false)?.option || EXPORT_FORMATS[0];
  const format = chosenFormat.container;
  const videoCodec = chosenFormat.codec;
  const quality = prefs.quality;
  const audioChoices = audioOptionsFor(format, caps);
  const audioChoice = audioChoices.find((a) => a.id === prefs.audioCodec) || audioChoices[0];
  const audioBitrate = audioChoice && audioChoice.bitrates.length
    ? (audioChoice.bitrates.includes(prefs.audioBitrateK) ? prefs.audioBitrateK : audioChoice.defaultBitrate || audioChoice.bitrates[0])
    : undefined;
  const frameRateVersion = useFrameRateVersion();
  const [folderPath, setFolderPath] = useState('');
  const [fileName, setFileName] = useState('');
  const [formError, setFormError] = useState('');
  const [license, setLicense] = useState<CueTwinLicenseStatus>();
  useEffect(() => {
    if (!open) return;
    const refresh = () => { void window.cuetwin?.licenseStatus().then(setLicense).catch(() => setLicense(undefined)); };
    refresh();
    window.addEventListener('cuetwin:license-changed', refresh);
    return () => window.removeEventListener('cuetwin:license-changed', refresh);
  }, [open]);
  const paidResolution = Math.min(settings.width, settings.height) > 1080 || Math.max(settings.width, settings.height) > 2560;
  const needsCreator = paidResolution && license?.tier !== 'creator';

  const timelineName = useMemo(() => {
    const seq = sequences.find((s) => s.id === activeSequenceId);
    return (seq?.name || 'Timeline').trim() || 'Timeline';
  }, [sequences, activeSequenceId]);

  const clips = applyTrackFlags(flattenCompounds(allClips, sequences, 0, tracks), tracks);
  // Recorded rates of the video on this export, for "Same as video".
  const source = useMemo(
    () => (open ? clipSourceRates(clips, assets) : { rates: [], unknown: 0 }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [open, allClips, sequences, tracks, assets, frameRateVersion],
  );
  const resolvedFps = resolveExportFps(prefs.fps, source.rates, settings.fps);
  const exportFps = resolvedFps.fps;
  const autoMbps = recommendedBitrateMbps(settings.width, settings.height, exportFps, videoCodec);
  const isProres = videoCodec === 'prores';
  const bitrateMbps: number | undefined = isProres || prefs.rateMode === 'quality'
    ? undefined
    : prefs.rateMode === 'auto'
      ? autoMbps
      : prefs.rateMode === 'preset'
        ? prefs.presetMbps
        : Math.min(400, Math.max(0.5, Number(prefs.customMbps) || autoMbps));

  const outputPath = useMemo(
    () => (folderPath && fileName ? joinExportPath(folderPath, fileName, format) : ''),
    [folderPath, fileName, format],
  );

  useEffect(() => {
    if (!open) return;
    const bridge = window.cuetwin;
    void bridge?.warmExportEncoder?.();
    void bridge
      ?.suggestExportPath?.({
        projectPath,
        format,
        fileName: timelineName,
        timelineName,
      })
      .then((res) => {
        if (!res?.ok || !res.path) return;
        if (res.folder && res.fileName) {
          setFolderPath(res.folder);
          setFileName(res.fileName);
          return;
        }
        const parts = splitExportPath(res.path);
        setFolderPath(parts.folder);
        setFileName(parts.fileName || timelineName);
      });
  }, [open, projectPath, format, timelineName]);

  const spedCount = useMemo(
    () => clips.filter((c) => (c.playbackRate || 1) !== 1).length,
    [clips],
  );

  if (!open) return null;

  const exporting = ['queued', 'preparing', 'rendering'].includes(exportJob.status);

  const pickPath = async () => {
    const bridge = window.cuetwin;
    if (!bridge?.saveExport) return;
    const target = await bridge.saveExport({
      projectPath,
      format,
      fileName: fileName || timelineName,
      defaultPath: outputPath || undefined,
    });
    if (!target) return;
    const next = withExt(target, format);
    const parts = splitExportPath(next);
    setFolderPath(parts.folder);
    setFileName(parts.fileName);
  };

  const runExport = async () => {
    if (needsCreator) {
      setFormError('Choose 1080p or 720p for free export, or activate a Creator license in Free · Setup.');
      return;
    }
    const bridge = window.cuetwin;
    if (!bridge?.enqueueExportJob) {
      setFormError('Export needs the desktop app.');
      return;
    }

    let target = outputPath;
    if (!target) {
      const picked = await bridge.saveExport?.({
        projectPath,
        format,
        fileName: fileName || timelineName,
      });
      target = picked || '';
      if (target) {
        const parts = splitExportPath(withExt(target, format));
        setFolderPath(parts.folder);
        setFileName(parts.fileName);
      }
    }
    if (!target) {
      setFormError('');
      return;
    }
    target = withExt(target, format);

    let payload;
    try {
      payload = timelineExportPayload(clips, assets, tracks, settings.fps,
        exportTransitionsForRender(allClips, transitions, sequences, clips), sequences);
    } catch (error) {
      setFormError(error instanceof Error ? error.message : 'Could not prepare the export.');
      return;
    }
    setFormError('');
    const queued = await bridge.enqueueExportJob({
      outputPath: target,
      ...payload,
      canvasWidth: settings.width,
      width: settings.width,
      height: settings.height,
      // Clip frames are counted at the timeline rate; the renderer maps them
      // onto the export rate (no resampling when they match).
      timelineFps: settings.fps,
      fps: exportFps,
      quality,
      format,
      videoCodec,
      videoBitrateMbps: bitrateMbps,
      audioCodec: audioChoice?.id,
      audioBitrateK: audioBitrate,
      sampleRate: audioChoice?.id === 'opus' ? 48000 : prefs.sampleRate,
      projectPath,
    });
    if (!queued?.ok) {
      setFormError(queued?.error || 'Could not start the export.');
      return;
    }
    onClose();
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal export-modal" onClick={(e) => e.stopPropagation()}>
        <h2>Export</h2>
        <p>{license?.tier === 'creator' ? 'Creator: all export resolutions unlocked.' : 'Free: export through 1080p. Higher resolutions require Creator.'}</p>
        {needsCreator && <p role="status">This resolution requires Creator. <button className="btn" onClick={() => setResolution('1080p')}>Use free 1080p</button></p>}
        <p>
          {settings.width}x{settings.height} @ {formatRate(exportFps)} fps
          {Math.abs(exportFps - settings.fps) > 1e-9 ? ` (timeline ${settings.fps} fps)` : ''}. Original media is encoded - preview
          proxies are not used.
        </p>
        <div className="form-grid">
          <div className="field">
            <label>Aspect</label>
            <select value={settings.aspect} onChange={(e) => setAspect(e.target.value as AspectPreset)}>
              {(['16:9', '9:16', '1:1', '4:5', '21:9'] as AspectPreset[]).map((a) => (
                <option key={a} value={a}>
                  {a}
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label>Resolution</label>
            <select
              value={settings.resolution}
              onChange={(e) => setResolution(e.target.value as ResolutionPreset)}
            >
              {(['720p', '1080p', '1440p', '4K'] as ResolutionPreset[]).map((r) => (
                <option key={r} value={r}>
                  {r}{r === '1440p' || r === '4K' ? ' · Creator' : ' · Free'}
                </option>
              ))}
            </select>
          </div>
          <div className="field span-2">
            <label>Format / video codec</label>
            <select
              value={chosenFormat.id}
              onChange={(e) => updatePrefs({ formatId: e.target.value })}
            >
              {formatChoices.map(({ option, available }) => (
                <option key={option.id} value={option.id} disabled={available === false}>
                  {option.label}
                  {available === null ? ' (checking...)' : available === false ? ' (not available in this ffmpeg)' : ''}
                </option>
              ))}
            </select>
            {caps?.ok && caps.video?.[videoCodec]?.encoder && (
              <p className="export-note">Encoder: {caps.video[videoCodec].encoder}</p>
            )}
          </div>
          <div className="field">
            <label>Frame rate</label>
            <select
              value={String(prefs.fps)}
              onChange={(e) => updatePrefs({ fps: (e.target.value === 'same' ? 'same' : Number(e.target.value)) as ExportFpsChoice })}
            >
              <option value="same">
                Same as video{resolvedFps.fromSource ? ` (${formatRate(exportFps)} fps)` : ''}
              </option>
              {EXPORT_FPS_CHOICES.map((r) => (
                <option key={r} value={r}>
                  {r} fps
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label>Video bitrate</label>
            {isProres ? (
              <select disabled value="prores">
                <option value="prores">Fixed by ProRes 422 HQ (~{proresApproxMbps(settings.width, settings.height, exportFps)} Mbps)</option>
              </select>
            ) : (
              <select
                value={prefs.rateMode === 'preset' ? `preset:${prefs.presetMbps}` : prefs.rateMode}
                onChange={(e) => {
                  const v = e.target.value;
                  if (v.startsWith('preset:')) updatePrefs({ rateMode: 'preset', presetMbps: Number(v.slice(7)) });
                  else updatePrefs({ rateMode: v as RateMode });
                }}
              >
                <option value="auto">Auto - {autoMbps} Mbps (recommended)</option>
                {BITRATE_PRESETS_MBPS.map((m) => (
                  <option key={m} value={`preset:${m}`}>
                    {m} Mbps
                  </option>
                ))}
                <option value="custom">Custom...</option>
                <option value="quality">Constant quality (no fixed bitrate)</option>
              </select>
            )}
            {!isProres && prefs.rateMode === 'custom' && (
              <div className="export-custom-mbps">
                <input
                  type="number"
                  min={0.5}
                  max={400}
                  step={0.5}
                  value={prefs.customMbps}
                  onChange={(e) => updatePrefs({ customMbps: Number(e.target.value) })}
                />
                <span>Mbps</span>
              </div>
            )}
          </div>
        </div>
        {(() => {
          const mixedNote = prefs.fps === 'same' && resolvedFps.mixed
            ? `Clips on this timeline were recorded at ${source.rates.map(formatRate).join(', ')} fps. One file can only run at one constant rate, so it exports at ${formatRate(exportFps)} fps: the ${formatRate(exportFps)} fps footage keeps every frame, slower clips play at normal speed with each frame held a little longer (repeated, never dropped).`
            : prefs.fps === 'same' && resolvedFps.fromSource
              ? `Every clip is ${formatRate(exportFps)} fps, so it exports at exactly that rate - no frames added or dropped.`
              : prefs.fps === 'same'
                ? (source.unknown ? 'Reading the clips\' frame rates...' : `No video frame rate found; using the timeline rate (${settings.fps} fps).`)
                : source.rates.some((r) => r > exportFps + 0.01)
                  ? `Some footage is ${formatRate(Math.max(...source.rates))} fps; exporting at ${exportFps} fps drops frames from it.`
                  : '';
          return mixedNote ? <p className="export-note">{mixedNote}</p> : null;
        })()}
        {!isProres && prefs.rateMode === 'quality' && (
        <div className="field export-quality">
          <label>
            Quality - {quality === 100 ? 'Max' : quality} ({qualityLabel(quality)})
          </label>
          <input
            className="export-quality-slider"
            type="range"
            min={10}
            max={100}
            step={5}
            value={quality}
            style={{ ['--range-fill' as string]: qualityFill(quality) }}
            onChange={(e) => updatePrefs({ quality: Number(e.target.value) })}
          />
        </div>
        )}
        <div className="form-grid">
          <div className="field">
            <label>Audio codec</label>
            <select
              value={audioChoice?.id || ''}
              disabled={!audioChoices.length}
              onChange={(e) => updatePrefs({ audioCodec: e.target.value as ExportPrefs['audioCodec'] })}
            >
              {audioChoices.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.label}
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label>Audio bitrate / sample rate</label>
            <div className="export-custom-mbps" style={{ marginTop: 0 }}>
              {audioChoice && audioChoice.bitrates.length > 0 && (
                <select value={audioBitrate} onChange={(e) => updatePrefs({ audioBitrateK: Number(e.target.value) })}>
                  {audioChoice.bitrates.map((k) => (
                    <option key={k} value={k}>
                      {k} kbps
                    </option>
                  ))}
                </select>
              )}
              <select
                value={audioChoice?.id === 'opus' ? 48000 : prefs.sampleRate}
                disabled={audioChoice?.id === 'opus'}
                onChange={(e) => updatePrefs({ sampleRate: Number(e.target.value) === 44100 ? 44100 : 48000 })}
                title={audioChoice?.id === 'opus' ? 'Opus always runs at 48 kHz' : 'Sample rate'}
              >
                <option value={48000}>48 kHz</option>
                <option value={44100}>44.1 kHz</option>
              </select>
            </div>
          </div>
        </div>
        <div className="field export-filename">
          <label>Filename</label>
          <div className="export-filename-row">
            <input
              type="text"
              value={fileName}
              placeholder={timelineName}
              spellCheck={false}
              onChange={(e) => setFileName(e.target.value)}
              onBlur={() => {
                if (!fileName.trim()) setFileName(timelineName);
              }}
            />
            <span className="export-filename-ext">.{format}</span>
          </div>
        </div>
        <div className="field export-dest">
          <label>Folder</label>
          <div className="export-dest-row">
            <input
              type="text"
              readOnly
              value={folderPath}
              title={folderPath}
              placeholder="Project exports folder..."
            />
            <button className="btn" type="button" onClick={() => void pickPath()}>
              Browse
            </button>
          </div>
          <p className="export-dest-hint">
            Defaults to this project&apos;s exports folder; filename defaults to the timeline name.
          </p>
        </div>
        <p style={{ marginTop: 0, opacity: 0.75 }}>
          {clips.length} clip{clips.length === 1 ? '' : 's'}
          {spedCount > 0 && ` - ${spedCount} speed-ramped`} - hardware encoder used when available.
        </p>
        {exporting && (
          <p style={{ marginTop: 0, opacity: 0.8 }}>
            An export is already running in the toolbar. Start another and it runs alongside it; keep
            editing, or close CueTwin - it keeps encoding. Closing a notice with its cross stops that export.
          </p>
        )}
        {formError && <p style={{ marginTop: 0, color: 'var(--danger)' }}>{formError}</p>}
        <div className="toolbar" style={{ justifyContent: 'flex-end' }}>
          <button className="btn" onClick={onClose}>
            Close
          </button>
          <button className="btn primary" onClick={() => void runExport()}>
            Start Export
          </button>
        </div>
      </div>
    </div>
  );
};
