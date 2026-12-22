import React, { useEffect, useMemo } from 'react';
import { useProjectStore } from '../store/projectStore';
import { takesEffects } from '../effects/catalog';
import { MASK_SHAPES, defaultMask } from '../effects/mask';
import type { ClipMask } from '../types';

type Slider = {
  key: keyof ClipMask;
  label: string;
  min: number;
  max: number;
  step: number;
  /** Mask value -> number shown. */
  show: (v: number) => number;
  /** Number shown -> mask value. */
  store: (v: number) => number;
  unit: string;
  only?: (m: ClipMask) => boolean;
};

const pct = { show: (v: number) => Math.round(v * 1000) / 10, store: (v: number) => v / 100, unit: '%' };

const SLIDERS: Slider[] = [
  { key: 'x', label: 'Position X', min: -100, max: 100, step: 0.5, ...pct },
  { key: 'y', label: 'Position Y', min: -100, max: 100, step: 0.5, ...pct },
  { key: 'width', label: 'Width', min: 1, max: 200, step: 0.5, ...pct },
  { key: 'height', label: 'Height', min: 1, max: 200, step: 0.5, ...pct },
  { key: 'rotation', label: 'Rotation', min: -180, max: 180, step: 1, show: (v) => Math.round(v), store: (v) => v, unit: '°' },
  { key: 'radius', label: 'Corner radius', min: 0, max: 50, step: 0.5, ...pct, only: (m) => m.shape === 'rectangle' },
  { key: 'feather', label: 'Feather', min: 0, max: 10, step: 0.1, ...pct },
  { key: 'opacity', label: 'Opacity', min: 0, max: 100, step: 1, ...pct, only: (m) => m.outside === 'hide' },
  { key: 'blur', label: 'Blur strength', min: 0, max: 10, step: 0.1, ...pct, only: (m) => m.outside === 'blur' },
];

/**
 * The Mask tab - Filmora's mask: a rectangle or circle over the selected
 * clips' picture, moved and resized here or by dragging it in the preview,
 * with feather, invert, and a hidden or blurred outside.
 */
export const MaskPanel: React.FC = () => {
  const clips = useProjectStore((s) => s.clips);
  const selectedClipIds = useProjectStore((s) => s.selectedClipIds);
  const settings = useProjectStore((s) => s.settings);
  const setClipMask = useProjectStore((s) => s.setClipMask);
  const patchClipMask = useProjectStore((s) => s.patchClipMask);
  const setMaskEditing = useProjectStore((s) => s.setMaskEditing);
  const commit = useProjectStore((s) => s.commit);

  // The preview swaps its transform box for mask handles while this tab is open.
  useEffect(() => {
    setMaskEditing(true);
    return () => setMaskEditing(false);
  }, [setMaskEditing]);

  const targets = useMemo(
    () => clips.filter((c) => selectedClipIds.includes(c.id) && takesEffects(c)),
    [clips, selectedClipIds],
  );
  const ids = targets.map((c) => c.id);
  const mask = targets.find((c) => c.mask)?.mask;
  const aspect = settings.width / Math.max(1, settings.height);

  if (!targets.length) {
    return (
      <div className="mask-panel">
        <p className="panel-hint">
          Select a video or image clip on the timeline to mask it. A mask keeps part of the picture - a rectangle or a
          circle you can move, resize, rotate and feather - and hides or blurs the rest.
        </p>
      </div>
    );
  }

  const set = (patch: Partial<ClipMask>, label: string) => {
    commit(label);
    patchClipMask(ids, patch);
  };

  return (
    <div className="mask-panel">
      <h4 className="prop-title">{targets.length > 1 ? `${targets.length} clips` : targets[0].name}</h4>
      <div className="mask-shapes" role="radiogroup" aria-label="Mask shape">
        <button
          type="button"
          className={`mask-shape${!mask ? ' active' : ''}`}
          role="radio"
          aria-checked={!mask}
          onClick={() => mask && setClipMask(ids, undefined)}
        >
          <span className="mask-shape-glyph none" />
          None
        </button>
        {MASK_SHAPES.map(({ shape, label }) => (
          <button
            key={shape}
            type="button"
            className={`mask-shape${mask?.shape === shape ? ' active' : ''}`}
            role="radio"
            aria-checked={mask?.shape === shape}
            onClick={() => {
              if (mask?.shape === shape) return;
              // Switching shape keeps where the mask was and how it behaves.
              const fresh = defaultMask(shape, aspect);
              setClipMask(ids, mask
                ? { ...fresh, x: mask.x, y: mask.y, feather: mask.feather, opacity: mask.opacity, invert: mask.invert, outside: mask.outside, blur: mask.blur }
                : fresh);
            }}
          >
            <span className={`mask-shape-glyph ${shape}`} />
            {label}
          </button>
        ))}
      </div>

      {mask && (
        <>
          <div className="mask-toggle-row">
            <button
              type="button"
              className={`btn${mask.outside === 'hide' ? ' active' : ''}`}
              onClick={() => mask.outside !== 'hide' && set({ outside: 'hide' }, 'Mask: hide outside')}
              title="Hide the picture outside the shape"
            >
              Hide outside
            </button>
            <button
              type="button"
              className={`btn${mask.outside === 'blur' ? ' active' : ''}`}
              onClick={() => mask.outside !== 'blur' && set({ outside: 'blur' }, 'Mask: blur background')}
              title="Keep the whole picture, blurred outside the shape"
            >
              Blur background
            </button>
            <button
              type="button"
              className={`btn${mask.invert ? ' active' : ''}`}
              aria-pressed={mask.invert}
              onClick={() => set({ invert: !mask.invert }, mask.invert ? 'Mask: normal' : 'Mask: invert')}
              title="Swap inside and outside"
            >
              Invert
            </button>
          </div>

          {SLIDERS.filter((s) => !s.only || s.only(mask)).map((s) => {
            const value = s.show(Number(mask[s.key]) || 0);
            return (
              <div key={s.key} className="prop-row mask-slider-row">
                <label className="prop-label" htmlFor={`mask-${s.key}`}>
                  {s.label}
                  <span className="prop-dim"> {value}{s.unit}</span>
                </label>
                <input
                  id={`mask-${s.key}`}
                  className="prop-slider"
                  type="range"
                  min={s.min}
                  max={s.max}
                  step={s.step}
                  value={value}
                  onPointerDown={() => commit(`Mask ${s.label.toLowerCase()}`)}
                  onKeyDown={(e) => {
                    if (e.key.startsWith('Arrow') || e.key === 'Home' || e.key === 'End') commit(`Mask ${s.label.toLowerCase()}`);
                  }}
                  onChange={(e) => patchClipMask(ids, { [s.key]: s.store(Number(e.target.value)) } as Partial<ClipMask>)}
                />
              </div>
            );
          })}

          <div className="mask-toggle-row">
            <button
              type="button"
              className="btn"
              onClick={() => setClipMask(ids, { ...defaultMask(mask.shape, aspect), outside: mask.outside, invert: mask.invert })}
            >
              Reset shape
            </button>
            <button type="button" className="btn" onClick={() => setClipMask(ids, undefined)}>
              Remove mask
            </button>
          </div>
          <p className="panel-hint">
            Drag the dashed shape in the preview to move it. Squares resize it, the round handle rotates it.
          </p>
        </>
      )}
    </div>
  );
};
