import React, { useMemo, useState, useSyncExternalStore } from 'react';
import { toast } from '../ui/toast';
import {
  getTrimSilenceSettings,
  setTrimSilenceSettings,
  subscribeTrimSilenceSettings,
} from '../media/trimSilenceSettings';
import { useProjectStore } from '../store/projectStore';

/**
 * Global dead-air settings. The Trim button applies them to the current
 * selection; right-click Trim silence uses the same values.
 */
export const TrimSilenceControls: React.FC<{ clipIds: string[] }> = ({ clipIds }) => {
  const settings = useSyncExternalStore(
    subscribeTrimSilenceSettings,
    getTrimSilenceSettings,
    getTrimSilenceSettings,
  );
  const trimSilenceOnClips = useProjectStore((s) => s.trimSilenceOnClips);
  const [trimming, setTrimming] = useState(false);
  const canTrim = clipIds.length > 0;

  const runTrim = async () => {
    if (!canTrim || trimming) return;
    setTrimming(true);
    try {
      const result = await trimSilenceOnClips(clipIds, settings);
      const clipWord = (result.clips || clipIds.length) === 1 ? 'clip' : 'clips';
      toast(
        result.ok
          ? `Trimmed silence on ${result.clips} ${clipWord} - ${result.pieces} take${result.pieces === 1 ? '' : 's'}, ${result.removedSeconds}s of dead air removed.`
          : `Could not trim silence: ${result.error}`,
        result.ok ? 'info' : 'error',
      );
    } finally {
      setTrimming(false);
    }
  };

  const summary = useMemo(
    () =>
      `${settings.thresholdDb} dB - ${settings.minSilenceSeconds}s silence - ${settings.padSeconds}s pad`,
    [settings],
  );

  return (
    <section className="prop-group">
      <h5 className="prop-heading">Trim silence</h5>
      <p className="prop-note">
        Cuts mid-clip dead air and edge hush, leftover hiss, and short clicks or pops.
        Pad keeps a little sound around speech so soft endings are not clipped; internal
        gaps use a tighter pad so flat silence still splits into separate pieces.
        These settings apply to every trim, including the timeline button and right-click Trim silence.
      </p>
      <label className="prop-row">
        <input
          type="checkbox"
          checked={settings.speechAware}
          onChange={(e) => setTrimSilenceSettings({ speechAware: e.target.checked })}
        />
        <span>Detect breaths too (slower)</span>
      </label>
      <div className="prop-row">
        <span className="prop-label">Threshold</span>
        <span className="prop-value">
          <input
            className="prop-slider"
            type="range"
            min={-60}
            max={-8}
            step={1}
            value={settings.thresholdDb}
            onChange={(e) => setTrimSilenceSettings({ thresholdDb: Number(e.target.value) })}
            aria-label="Silence threshold in decibels"
          />
          <span className="prop-dim">{settings.thresholdDb} dB</span>
        </span>
      </div>
      <div className="prop-row">
        <span className="prop-label">Min silence</span>
        <span className="prop-value">
          <input
            className="prop-number"
            type="number"
            min={0.1}
            max={4}
            step={0.05}
            value={settings.minSilenceSeconds}
            onChange={(e) => setTrimSilenceSettings({ minSilenceSeconds: Number(e.target.value) })}
            aria-label="Minimum silence length in seconds"
          />
          <span className="prop-dim"> s</span>
        </span>
      </div>
      <div className="prop-row">
        <span className="prop-label">Pad</span>
        <span className="prop-value">
          <input
            className="prop-number"
            type="number"
            min={0}
            max={1}
            step={0.01}
            value={settings.padSeconds}
            onChange={(e) => setTrimSilenceSettings({ padSeconds: Number(e.target.value) })}
            aria-label="Pad kept around speech in seconds"
          />
          <span className="prop-dim"> s</span>
        </span>
      </div>
      <div className="prop-row">
        <span className="prop-label">Gap after cut</span>
        <span className="prop-value">
          <input
            className="prop-number"
            type="number"
            min={0}
            max={2}
            step={0.05}
            value={settings.breatherSeconds}
            onChange={(e) => setTrimSilenceSettings({ breatherSeconds: Number(e.target.value) })}
            aria-label="Breath gap left between trimmed pieces"
          />
          <span className="prop-dim"> s</span>
        </span>
      </div>
      <button
        type="button"
        className="btn"
        disabled={!canTrim || trimming}
        onClick={() => void runTrim()}
        title={canTrim ? `Trim using ${summary}` : 'Select audio or video clips to trim'}
      >
        {trimming ? 'Trimming...' : canTrim ? `Trim${clipIds.length > 1 ? ` (${clipIds.length})` : ''}` : 'Trim'}
      </button>
    </section>
  );
};
