import React, { useEffect, useMemo, useState } from 'react';
import { useProjectStore } from '../store/projectStore';
import type { KeyEase, TimelineClip } from '../types';
import { KEY_EASES } from '../edit/easing';
import {
  autoZoomFromCursor,
  normalizeZoomRegion,
  zoomRegionOverlaps,
  zoomRegionsOf,
  ZOOM_LIMITS,
  type CursorSample,
  type ZoomRegion,
} from '../edit/zoomRegions';
import { toast } from '../ui/toast';

const TARGETS: [number, number][] = [
  [0.2, 0.2], [0.5, 0.2], [0.8, 0.2],
  [0.2, 0.5], [0.5, 0.5], [0.8, 0.5],
  [0.2, 0.8], [0.5, 0.8], [0.8, 0.8],
];

const secs = (frames: number, fps: number) => (frames / fps).toFixed(2);

/** Seconds field that applies on Enter / blur, so half-typed numbers never move the zoom. */
const SecondsField: React.FC<{ label: string; frames: number; fps: number; step: number; onCommit: (frames: number) => void }> = ({
  label, frames, fps, step, onCommit,
}) => {
  const [text, setText] = useState(secs(frames, fps));
  useEffect(() => setText(secs(frames, fps)), [frames, fps]);
  const apply = () => {
    const v = Number(text);
    if (Number.isFinite(v) && v >= 0) onCommit(Math.round(v * fps));
    else setText(secs(frames, fps));
  };
  return (
    <label>
      {label}
      <input type="number" step={step} min={0} value={text} onChange={(e) => setText(e.target.value)} onBlur={apply}
        onKeyDown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); }} />
    </label>
  );
};

/**
 * Zoom regions on one picture clip: add at the playhead, edit zoom / target /
 * timing / easing, or generate them from the recording's cursor track.
 * Regions are keyframes underneath, so preview and export draw them alike.
 */
export const ZoomRegionsPanel: React.FC<{ clip: TimelineClip }> = ({ clip }) => {
  const fps = useProjectStore((s) => s.settings.fps) || 30;
  const assets = useProjectStore((s) => s.assets);
  const playhead = useProjectStore((s) => s.playhead);
  const addZoomRegion = useProjectStore((s) => s.addZoomRegion);
  const updateZoomRegion = useProjectStore((s) => s.updateZoomRegion);
  const removeZoomRegion = useProjectStore((s) => s.removeZoomRegion);
  const setZoomRegions = useProjectStore((s) => s.setZoomRegions);
  const setPlayhead = useProjectStore((s) => s.setPlayhead);
  const regions = useMemo(() => zoomRegionsOf(clip), [clip]);
  const asset = assets.find((a) => a.id === clip.assetId);
  const [cursor, setCursor] = useState<CursorSample[] | null>(null);

  useEffect(() => {
    let alive = true;
    setCursor(null);
    const path = asset?.path;
    if (!path || clip.kind !== 'video' || !window.cuetwin?.cursorTrack) return;
    window.cuetwin
      .cursorTrack(path)
      .then((res) => {
        if (alive && res?.ok && res.track && res.track.samples.length > 1) setCursor(res.track.samples);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [asset?.path, clip.kind]);

  const edit = (r: ZoomRegion, patch: Partial<ZoomRegion>) => {
    const next = normalizeZoomRegion({ ...r, ...patch }, clip.durationFrames);
    if (zoomRegionOverlaps(clip, next.start, next.end, r.id)) {
      toast('Zoom regions cannot overlap.', 'info');
      return;
    }
    updateZoomRegion(clip.id, next);
  };

  const add = () => {
    const res = addZoomRegion(clip.id);
    if (!res.ok) toast(res.error, 'info');
  };

  const auto = () => {
    if (!cursor) return;
    const generated = autoZoomFromCursor(cursor, clip, { fps, maxRegions: 40 });
    if (!generated.length) {
      toast('The cursor never settled long enough to zoom (it needs ~1 s in one spot).', 'info');
      return;
    }
    setZoomRegions(clip.id, generated, 'Auto zoom from cursor');
    toast(`Added ${generated.length} zoom region${generated.length === 1 ? '' : 's'} from the cursor.`, 'success');
  };

  const onClip = playhead >= clip.startFrame && playhead < clip.startFrame + clip.durationFrames;

  return (
    <section className="prop-group zoom-panel">
      <h5 className="prop-heading">Zoom regions</h5>
      <div className="zoom-actions">
        <button type="button" className="btn" onClick={add} title={onClip ? 'Zoom in from the playhead' : 'Zoom in from the start of the clip'}>
          + Add zoom
        </button>
        {cursor ? (
          <button type="button" className="btn ghost" onClick={auto} title="Zoom where the cursor settles in this recording (replaces this clip's zoom regions)">
            Auto zoom from cursor
          </button>
        ) : null}
      </div>
      {regions.length === 0 ? (
        <p className="prop-note">
          Zoom in on part of the picture for a stretch of the clip, then back out.
          {clip.kind === 'video' && !cursor ? ' New whole-screen recordings also save the cursor, for automatic zooms.' : ''}
        </p>
      ) : null}
      {regions.map((r, i) => (
        <div key={r.id} className="zoom-region">
          <div className="zoom-region-head">
            <button type="button" className="btn ghost zoom-goto" onClick={() => setPlayhead(clip.startFrame + r.start)} title="Move the playhead to this zoom">
              Zoom {i + 1}: {secs(r.start, fps)}s - {secs(r.end, fps)}s
            </button>
            <button type="button" className="btn ghost danger zoom-remove" onClick={() => removeZoomRegion(clip.id, r.id)} aria-label={`Remove zoom ${i + 1}`} title="Remove this zoom">
              x
            </button>
          </div>
          <label className="zoom-field">
            <span>Zoom {r.zoom.toFixed(2)}x</span>
            <input className="prop-slider" type="range" min={ZOOM_LIMITS.min} max={ZOOM_LIMITS.max} step={0.05} value={r.zoom}
              onChange={(e) => edit(r, { zoom: Number(e.target.value) })} aria-label="Zoom level" />
          </label>
          <div className="zoom-target">
            <div className="zoom-target-grid" role="group" aria-label="Zoom target">
              {TARGETS.map(([x, y]) => (
                <button key={`${x}-${y}`} type="button"
                  className={`zoom-target-cell${Math.abs(r.x - x) < 0.05 && Math.abs(r.y - y) < 0.05 ? ' is-on' : ''}`}
                  onClick={() => edit(r, { x, y })} aria-label={`Target ${Math.round(x * 100)}% ${Math.round(y * 100)}%`} />
              ))}
            </div>
            <div className="zoom-target-sliders">
              <label className="zoom-field"><span>X {Math.round(r.x * 100)}%</span>
                <input className="prop-slider" type="range" min={0} max={1} step={0.01} value={r.x} onChange={(e) => edit(r, { x: Number(e.target.value) })} aria-label="Target X" />
              </label>
              <label className="zoom-field"><span>Y {Math.round(r.y * 100)}%</span>
                <input className="prop-slider" type="range" min={0} max={1} step={0.01} value={r.y} onChange={(e) => edit(r, { y: Number(e.target.value) })} aria-label="Target Y" />
              </label>
            </div>
          </div>
          <div className="zoom-timing">
            <SecondsField label="Start" frames={r.start} fps={fps} step={0.1} onCommit={(f) => edit(r, { start: f })} />
            <SecondsField label="End" frames={r.end} fps={fps} step={0.1} onCommit={(f) => edit(r, { end: f })} />
            <SecondsField label="In" frames={r.easeIn} fps={fps} step={0.05} onCommit={(f) => edit(r, { easeIn: f })} />
            <SecondsField label="Out" frames={r.easeOut} fps={fps} step={0.05} onCommit={(f) => edit(r, { easeOut: f })} />
            <label>Curve
              <select value={r.ease} onChange={(e) => edit(r, { ease: e.target.value as KeyEase })}>
                {KEY_EASES.map((k) => <option key={k.id} value={k.id}>{k.label}</option>)}
              </select>
            </label>
          </div>
        </div>
      ))}
    </section>
  );
};
