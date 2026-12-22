import React, { useMemo } from 'react';
import { useProjectStore } from '../store/projectStore';
import { FILTERS, VFX, takesEffects, type EffectSpec } from '../effects/catalog';
import { LookLayer } from '../effects/LookLayer';
import { beginEffectDrag, endLookDrag } from '../effects/effectDrag';
import { toast } from '../ui/toast';

/** Tile size the looks are drawn at; blur and colour split scale from it. */
const TILE_W = 160;
const TILE_H = 90;

/**
 * A small daylight scene for the tiles when the project has no footage yet:
 * sky, sun, hills and water, so every colour look has something to change.
 */
const SAMPLE_SCENE =
  'data:image/svg+xml;charset=utf-8,' +
  encodeURIComponent(
    "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 160 90'>" +
      "<defs><linearGradient id='s' x1='0' y1='0' x2='0' y2='1'><stop offset='0' stop-color='#4fa8e0'/><stop offset='1' stop-color='#f6d7a7'/></linearGradient>" +
      "<linearGradient id='w' x1='0' y1='0' x2='0' y2='1'><stop offset='0' stop-color='#2d7fa8'/><stop offset='1' stop-color='#123c55'/></linearGradient></defs>" +
      "<rect width='160' height='90' fill='url(#s)'/><circle cx='118' cy='30' r='12' fill='#ffd35c'/>" +
      "<path d='M0 58 L30 34 L52 50 L80 26 L112 54 L140 38 L160 50 L160 90 L0 90Z' fill='#3b6e8f'/>" +
      "<path d='M0 66 Q40 52 80 62 T160 60 L160 90 L0 90Z' fill='#4f9a4a'/>" +
      "<rect y='72' width='160' height='18' fill='url(#w)'/>" +
      "<rect x='22' y='50' width='16' height='14' fill='#c0392b'/><path d='M20 51 L30 43 L40 51Z' fill='#7b241c'/>" +
      "</svg>",
  );

/**
 * The Filters and VFX tabs: every tile is the real effect drawn over a frame
 * of your own footage (the selected clip, else the first picture in the bin),
 * so what a tile shows is what the clip will look like.
 */
export const EffectsPanel: React.FC<{ kind: 'filter' | 'vfx' }> = ({ kind }) => {
  const clips = useProjectStore((s) => s.clips);
  const assets = useProjectStore((s) => s.assets);
  const selectedClipIds = useProjectStore((s) => s.selectedClipIds);
  const applyEffect = useProjectStore((s) => s.applyEffect);

  const selected = useMemo(
    () => clips.filter((c) => selectedClipIds.includes(c.id) && takesEffects(c)),
    [clips, selectedClipIds],
  );
  const sample = useMemo(() => {
    const fromSelection = selected
      .map((c) => assets.find((a) => a.id === c.assetId)?.thumbnailUrl)
      .find(Boolean);
    const fromBin = assets.find((a) => (a.kind === 'video' || a.kind === 'image') && a.thumbnailUrl)?.thumbnailUrl;
    return fromSelection || fromBin || SAMPLE_SCENE;
  }, [selected, assets]);
  const onSelection = useMemo(() => {
    const ids = new Set<string>();
    for (const c of selected) for (const e of c.effects || []) ids.add(e.id);
    return ids;
  }, [selected]);

  const specs = kind === 'filter' ? FILTERS : VFX;

  const applyToSelection = (spec: EffectSpec) => {
    if (!selected.length) {
      toast('Select a video or image clip first, or drag the tile onto one.', 'info');
      return;
    }
    const n = applyEffect(selected.map((c) => c.id), spec.id);
    if (n) toast(`${spec.label} on ${n === 1 ? selected[0].name : `${n} clips`}.`, 'success');
  };

  return (
    <div className="transitions-panel effects-panel">
      <p className="panel-hint">
        {kind === 'filter'
          ? 'Drag a filter onto a clip on the timeline or onto the preview. A clip has one filter; a new one replaces it.'
          : 'Drag an effect onto a clip on the timeline or onto the preview. Effects stack; strengths are in Properties.'}{' '}
        Double-click applies to the selected clips.
      </p>
      <div className="effect-grid">
        {specs.map((spec) => (
          <div
            key={spec.id}
            className={`effect-tile${onSelection.has(spec.id) ? ' is-on' : ''}`}
            draggable
            title={spec.describe}
            onDragStart={(e) => beginEffectDrag(e, spec.id)}
            onDragEnd={endLookDrag}
            onDoubleClick={() => applyToSelection(spec)}
          >
            <div className="effect-thumb">
              <LookLayer clip={{ effects: [{ id: spec.id, amount: spec.defaultAmount }] }} width={TILE_W} height={TILE_H}>
                <img src={sample} alt="" draggable={false} className="effect-thumb-img" />
              </LookLayer>
            </div>
            <span className="effect-label">{spec.label}</span>
          </div>
        ))}
      </div>
    </div>
  );
};
