/**
 * Mask handles over the preview, shown while the Mask tab is open.
 *
 * The dashed shape is drawn from the same numbers the mask renders from: the
 * clip's picture layer (centre offset posX/posY, size `scale`, exactly as
 * Composition's framing transform places it) and, inside it, the mask centre,
 * size and rotation. Dragging the body moves the mask; squares resize it
 * about its centre in its own rotated frame, so a turned rectangle resizes
 * along its own sides; the round handle rotates it.
 */
import React, { useEffect, useRef, useState } from 'react';
import { useProjectStore } from '../store/projectStore';
import type { TimelineClip } from '../types';
import { clipLocalFrame, sampleTransformAt } from '../edit/transformKeyframes';
import { takesEffects } from '../effects/catalog';

type Drag =
  | { kind: 'move'; startX: number; startY: number; originX: number; originY: number }
  | { kind: 'size'; axis: 'x' | 'y' | 'both' }
  | { kind: 'rotate' };

const HANDLES: Array<{ key: string; x: number; y: number; axis: 'x' | 'y' | 'both'; cursor: string }> = [
  { key: 'nw', x: 0, y: 0, axis: 'both', cursor: 'nwse-resize' },
  { key: 'ne', x: 1, y: 0, axis: 'both', cursor: 'nesw-resize' },
  { key: 'se', x: 1, y: 1, axis: 'both', cursor: 'nwse-resize' },
  { key: 'sw', x: 0, y: 1, axis: 'both', cursor: 'nesw-resize' },
  { key: 'n', x: 0.5, y: 0, axis: 'y', cursor: 'ns-resize' },
  { key: 's', x: 0.5, y: 1, axis: 'y', cursor: 'ns-resize' },
  { key: 'e', x: 1, y: 0.5, axis: 'x', cursor: 'ew-resize' },
  { key: 'w', x: 0, y: 0.5, axis: 'x', cursor: 'ew-resize' },
];

export const MaskOverlay: React.FC<{ visibleClips: TimelineClip[] }> = ({ visibleClips }) => {
  const playhead = useProjectStore((s) => s.playhead);
  const selectedClipId = useProjectStore((s) => s.selectedClipId);
  const clips = useProjectStore((s) => s.clips);
  const patchClipMask = useProjectStore((s) => s.patchClipMask);
  const commit = useProjectStore((s) => s.commit);
  const hostRef = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const [drag, setDrag] = useState<Drag | null>(null);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const measure = () => {
      const r = host.getBoundingClientRect();
      setSize((cur) => (cur.w === r.width && cur.h === r.height ? cur : { w: r.width, h: r.height }));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(host);
    return () => ro.disconnect();
  }, []);

  const clip = clips.find(
    (c) =>
      c.id === selectedClipId &&
      c.mask &&
      takesEffects(c) &&
      playhead >= c.startFrame &&
      playhead < c.startFrame + c.durationFrames &&
      visibleClips.some((v) => v.id === c.id),
  );

  const activeId = clip?.id;
  useEffect(() => {
    if (!drag || !activeId) return;
    const clipId = activeId;
    const onMove = (e: PointerEvent) => {
      const host = hostRef.current;
      const live = useProjectStore.getState().clips.find((c) => c.id === clipId);
      if (!host || !live?.mask) return;
      const rect = host.getBoundingClientRect();
      const t = sampleTransformAt(live, clipLocalFrame(live, useProjectStore.getState().playhead));
      const layerW = rect.width * t.scale;
      const layerH = rect.height * t.scale;
      if (layerW < 1 || layerH < 1) return;
      if (drag.kind === 'move') {
        patchClipMask([clipId], {
          x: drag.originX + (e.clientX - drag.startX) / layerW,
          y: drag.originY + (e.clientY - drag.startY) / layerH,
        });
        return;
      }
      const m = live.mask;
      const cx = rect.left + rect.width * (0.5 + t.posX) + m.x * layerW;
      const cy = rect.top + rect.height * (0.5 + t.posY) + m.y * layerH;
      const dx = e.clientX - cx;
      const dy = e.clientY - cy;
      if (drag.kind === 'rotate') {
        let deg = (Math.atan2(dy, dx) * 180) / Math.PI + 90;
        if (deg > 180) deg -= 360;
        // Shift snaps to 15 degrees, the way most editors do.
        if (e.shiftKey) deg = Math.round(deg / 15) * 15;
        patchClipMask([clipId], { rotation: Math.round(deg * 10) / 10 });
        return;
      }
      const a = (-m.rotation * Math.PI) / 180;
      const lx = dx * Math.cos(a) - dy * Math.sin(a);
      const ly = dx * Math.sin(a) + dy * Math.cos(a);
      const patch: { width?: number; height?: number } = {};
      if (drag.axis !== 'y') patch.width = Math.max(0.01, (2 * Math.abs(lx)) / layerW);
      if (drag.axis !== 'x') patch.height = Math.max(0.01, (2 * Math.abs(ly)) / layerH);
      patchClipMask([clipId], patch);
    };
    const onUp = () => setDrag(null);
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
  }, [drag, activeId, patchClipMask]);

  if (!clip?.mask || !size.w || !size.h) {
    return <div className="preview-overlay mask-edit-layer" ref={hostRef} />;
  }

  const mask = clip.mask;
  const t = sampleTransformAt(clip, clipLocalFrame(clip, playhead));
  const layerW = size.w * t.scale;
  const layerH = size.h * t.scale;
  const w = Math.max(2, mask.width * layerW);
  const h = Math.max(2, mask.height * layerH);
  const cx = size.w * (0.5 + t.posX) + mask.x * layerW;
  const cy = size.h * (0.5 + t.posY) + mask.y * layerH;
  const radius = mask.shape === 'circle' ? '50%' : `${Math.min(w, h) * mask.radius}px`;

  const start = (make: (e: React.PointerEvent) => Drag, label: string) => (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    commit(label);
    setDrag(make(e));
  };

  return (
    <div className="preview-overlay mask-edit-layer" ref={hostRef}>
      <div
        className="mask-edit-shape"
        style={{
          left: cx,
          top: cy,
          width: w,
          height: h,
          borderRadius: radius,
          transform: `translate(-50%, -50%) rotate(${mask.rotation}deg)`,
        }}
        title="Drag to move the mask"
        onPointerDown={start(
          (e) => ({ kind: 'move', startX: e.clientX, startY: e.clientY, originX: mask.x, originY: mask.y }),
          'Move mask',
        )}
        onPointerCancel={() => setDrag(null)}
      >
        {HANDLES.map((hd) => (
          <span
            key={hd.key}
            className="mask-edit-handle"
            style={{ left: `${hd.x * 100}%`, top: `${hd.y * 100}%`, cursor: hd.cursor }}
            onPointerDown={start(() => ({ kind: 'size', axis: hd.axis }), 'Resize mask')}
          />
        ))}
        <span
          className="mask-edit-rotate"
          style={{ left: '50%', top: -22 }}
          title="Drag to rotate - hold Shift for 15 degree steps"
          onPointerDown={start(() => ({ kind: 'rotate' }), 'Rotate mask')}
        />
      </div>
    </div>
  );
};
