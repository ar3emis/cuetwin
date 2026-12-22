import React, { useEffect, useMemo, useState } from 'react';
import { useProjectStore } from '../store/projectStore';
import { TIMELINE_FPS_CHOICES } from '../edit/timelineFps';
import { preferredTimelineFps, projectVideoAssets, useFrameRateVersion } from '../media/mediaFrameRate';

/** Timeline frame rate picker. Changing it converts every frame position. */
export const TimelineFpsSelect: React.FC<{ className?: string }> = ({ className = 'btn' }) => {
  const fps = useProjectStore((s) => s.settings.fps);
  const setFps = useProjectStore((s) => s.setFps);
  const choices: number[] = [...TIMELINE_FPS_CHOICES];
  if (!choices.includes(fps)) choices.push(fps);
  choices.sort((a, b) => a - b);
  return (
    <select
      className={className}
      value={fps}
      onChange={(e) => setFps(Number(e.target.value), { manual: true })}
      title="Timeline frame rate. Clips keep their timing; export can follow this or the source video."
      aria-label="Timeline frame rate"
    >
      {choices.map((r) => (
        <option key={r} value={r}>
          {r} fps
        </option>
      ))}
    </select>
  );
};

/**
 * "Media is 60 fps" nudge for a timeline running slower than its footage -
 * shown, never applied on its own, so saved projects keep their rate.
 */
export const TimelineFpsHint: React.FC = () => {
  const fps = useProjectStore((s) => s.settings.fps);
  const manual = useProjectStore((s) => s.settings.fpsManual);
  const clips = useProjectStore((s) => s.clips);
  const sequences = useProjectStore((s) => s.sequences);
  const assets = useProjectStore((s) => s.assets);
  const activeSequenceId = useProjectStore((s) => s.activeSequenceId);
  const setFps = useProjectStore((s) => s.setFps);
  const version = useFrameRateVersion();
  const [dismissed, setDismissed] = useState<string | null>(null);
  const videoAssets = useMemo(
    () => projectVideoAssets(clips, sequences, assets, activeSequenceId).slice(0, 48),
    [clips, sequences, assets, activeSequenceId],
  );
  const [wanted, setWanted] = useState<number | null>(null);
  useEffect(() => {
    setWanted(preferredTimelineFps(videoAssets));
  }, [videoAssets, version]);
  const key = `${fps}->${wanted}`;
  if (manual || !wanted || wanted <= fps || dismissed === key) return null;
  return (
    <span className="fps-hint" role="status">
      <button
        className="btn"
        onClick={() => setFps(wanted, { manual: true })}
        title={`Your footage was recorded at ${wanted} fps but the timeline runs at ${fps} fps, so the preview and frame-accurate edits only see ${fps} of every ${wanted} frames. Switching keeps every clip's timing.`}
      >
        {wanted} fps media - use {wanted} fps
      </button>
      <button className="btn fps-hint-close" onClick={() => setDismissed(key)} title="Keep the timeline rate" aria-label="Dismiss">
        x
      </button>
    </span>
  );
};
