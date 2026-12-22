/**
 * Direct manipulation layer over the preview.
 *
 * Sits on top of the Remotion player and turns the picture itself into
 * something you can click, drag and resize - the way an NLE viewport behaves - 
 * instead of only being able to reach a clip through the timeline.
 *
 * It never renders the video; it only draws a selection frame and translates
 * pointer gestures into `setClipTransform`. Geometry is computed from the
 * clip's own scale/position so the box always sits exactly where the
 * composition painted the picture.
 *
 * Hit-testing is done in screen pixels against the frame box's bounding rect
 * (post-transform). Corner zones are intentionally large and checked before
 * edges/body so resize cursors always win near a corner - DOM handle knobs
 * alone are unreliable because `.player-frame` clips overflow and the box
 * itself carries `cursor: move`.
 */
import React, { useEffect, useRef, useState } from 'react';
import { useProjectStore } from '../store/projectStore';
import type { TimelineClip } from '../types';
import { clipLocalFrame, sampleTransformAt } from '../edit/transformKeyframes';
import { TextCanvasEditor } from './TextCanvasEditor';

/** Corner / edge handles, and which way each one grows. */
const HANDLES = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'] as const;
type Corner = (typeof HANDLES)[number];

/** Screen-space hit radius. Corners are larger so they always beat body/move. */
const CORNER_HIT_PX = 16;
const EDGE_HIT_PX = 10;

const CURSOR_FOR: Record<Corner | 'move', string> = {
  nw: 'nw-resize',
  ne: 'ne-resize',
  se: 'se-resize',
  sw: 'sw-resize',
  n: 'n-resize',
  s: 's-resize',
  e: 'e-resize',
  w: 'w-resize',
  move: 'move',
};

type Drag =
  | { kind: 'move'; clipId: string; startX: number; startY: number; originX: number; originY: number }
  | {
      kind: 'scale';
      clipId: string;
      corner: Corner;
      startX: number;
      startY: number;
      originScale: number;
      /** Distance from the box centre to the pointer when the drag began. */
      originRadius: number;
    };

interface Props {
  /** Clips currently on screen, already flattened and track-filtered. */
  visibleClips: TimelineClip[];
}

/**
 * Pick a handle from a screen point vs the frame box's AABB.
 * Corners are tested first (and with a larger radius) so they always win
 * over edge/body when the pointer is near a corner.
 */
function hitTestHandle(
  clientX: number,
  clientY: number,
  box: DOMRect,
): Corner | 'move' | null {
  const { left, top, right, bottom } = box;
  if (clientX < left - CORNER_HIT_PX || clientX > right + CORNER_HIT_PX) return null;
  if (clientY < top - CORNER_HIT_PX || clientY > bottom + CORNER_HIT_PX) return null;

  const dl = clientX - left;
  const dr = right - clientX;
  const dt = clientY - top;
  const db = bottom - clientY;

  const nearL = dl >= -CORNER_HIT_PX && dl <= CORNER_HIT_PX;
  const nearR = dr >= -CORNER_HIT_PX && dr <= CORNER_HIT_PX;
  const nearT = dt >= -CORNER_HIT_PX && dt <= CORNER_HIT_PX;
  const nearB = db >= -CORNER_HIT_PX && db <= CORNER_HIT_PX;

  // Corners first - always beat body/move and edges.
  if (nearT && nearL) return 'nw';
  if (nearT && nearR) return 'ne';
  if (nearB && nearR) return 'se';
  if (nearB && nearL) return 'sw';

  const insideX = clientX >= left && clientX <= right;
  const insideY = clientY >= top && clientY <= bottom;

  // Edges (slightly tighter than corners).
  const edgeL = dl >= -EDGE_HIT_PX && dl <= EDGE_HIT_PX;
  const edgeR = dr >= -EDGE_HIT_PX && dr <= EDGE_HIT_PX;
  const edgeT = dt >= -EDGE_HIT_PX && dt <= EDGE_HIT_PX;
  const edgeB = db >= -EDGE_HIT_PX && db <= EDGE_HIT_PX;

  if (edgeT && insideX) return 'n';
  if (edgeB && insideX) return 's';
  if (edgeR && insideY) return 'e';
  if (edgeL && insideY) return 'w';

  if (insideX && insideY) return 'move';
  return null;
}


export const PreviewOverlay: React.FC<Props> = ({ visibleClips }) => {
  const playhead = useProjectStore((s) => s.playhead);
  const selectedClipId = useProjectStore((s) => s.selectedClipId);
  const setSelectedClip = useProjectStore((s) => s.setSelectedClip);
  const setClipTransform = useProjectStore((s) => s.setClipTransform);
  const commit = useProjectStore((s) => s.commit);
  const clips = useProjectStore((s) => s.clips);

  const hostRef = useRef<HTMLDivElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const [drag, setDrag] = useState<Drag | null>(null);
  const [hoverCursor, setHoverCursor] = useState<string>('move');

  /**
   * What the pointer is over, topmost first.
   *
   * The composition paints in track order, so the last visible clip at this
   * frame is the one on top - that is what a click should select, matching
   * what the user can actually see.
   */
  const atPlayhead = visibleClips.filter(
    (c) =>
      (c.kind === 'video' || c.kind === 'image' || c.kind === 'compound') &&
      playhead >= c.startFrame &&
      playhead < c.startFrame + c.durationFrames,
  );

  /**
   * The clip the box is drawn around. A flattened compound child carries a
   * synthetic `parent:child` id that no store action can address, so selection
   * only tracks clips that really exist on the open timeline.
   */
  const selectable = atPlayhead.filter((c) => clips.some((real) => real.id === c.id));
  const active =
    selectable.find((c) => c.id === selectedClipId) || selectable[selectable.length - 1] || null;

  useEffect(() => {
    if (!drag) return;

    const onMove = (e: PointerEvent) => {
      const host = hostRef.current;
      if (!host) return;
      const rect = host.getBoundingClientRect();
      if (!rect.width || !rect.height) return;

      if (drag.kind === 'move') {
        // Pointer travel is in screen pixels; position is a fraction of the
        // frame, so divide by the on-screen frame size rather than the canvas
        // resolution - that keeps dragging 1:1 with the cursor at any zoom.
        setClipTransform(drag.clipId, {
          posX: drag.originX + (e.clientX - drag.startX) / rect.width,
          posY: drag.originY + (e.clientY - drag.startY) / rect.height,
        });
        return;
      }

      // Scale from the box centre: the new radius over the original one is the
      // factor to apply, so the grabbed corner tracks the pointer. Read the
      // clip live - its position may have been dragged since this began.
      // Keyed position is sampled at the playhead, as the preview draws it.
      const st = useProjectStore.getState();
      const live = st.clips.find((c) => c.id === drag.clipId);
      const at = live ? sampleTransformAt(live, clipLocalFrame(live, st.playhead)) : null;
      const cx = rect.left + rect.width / 2 + (at?.posX ?? 0) * rect.width;
      const cy = rect.top + rect.height / 2 + (at?.posY ?? 0) * rect.height;
      const radius = Math.hypot(e.clientX - cx, e.clientY - cy);
      if (drag.originRadius < 1) return;
      setClipTransform(drag.clipId, {
        scale: drag.originScale * (radius / drag.originRadius),
      });
    };

    const onUp = () => setDrag(null);
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
  }, [drag, setClipTransform]);

  // No picture under the playhead: clicks fall through to the player, but
  // titles on screen can still be selected, moved and edited.
  if (!active) {
    return (
      <div className="preview-overlay" ref={hostRef} style={{ pointerEvents: 'none' }}>
        <div style={{ position: 'absolute', inset: 0, pointerEvents: 'none' }}>
          <TextCanvasEditor hostRef={hostRef} visibleClips={visibleClips} />
        </div>
      </div>
    );
  }

  // Prefer the live store clip so every setClipTransform tick moves the box
  // (flattened visibleClips can trail by a render). Sample keyframes at the
  // playhead so the selection box tracks an animated transform.
  const live = clips.find((c) => c.id === active.id) || active;
  const sampled = sampleTransformAt(live, clipLocalFrame(live, playhead));
  const scale = sampled.scale;
  const posX = sampled.posX;
  const posY = sampled.posY;
  // Layout box matching Composition framingStyle (scale about centre, then
  // translate). Avoid CSS transform on this node so handles stay axis-aligned
  // at the picture corners under .player-frame { overflow:hidden }.
  const boxLeft = (0.5 + posX - scale / 2) * 100;
  const boxTop = (0.5 + posY - scale / 2) * 100;
  const boxSize = scale * 100;
  const isSelected = active.id === selectedClipId;

  const updateHover = (clientX: number, clientY: number) => {
    // While dragging, keep the cursor that started the gesture (resize vs move).
    if (drag) return;
    if (!isSelected) {
      setHoverCursor('move');
      return;
    }
    const box = boxRef.current?.getBoundingClientRect();
    if (!box) return;
    const hit = hitTestHandle(clientX, clientY, box);
    setHoverCursor(hit ? CURSOR_FOR[hit] : 'move');
  };

  const beginFromHit = (e: React.PointerEvent) => {
    e.preventDefault();
    setSelectedClip(active.id);

    const box = boxRef.current?.getBoundingClientRect();
    const host = hostRef.current;
    if (!box || !host) return;

    const hit = isSelected ? hitTestHandle(e.clientX, e.clientY, box) : 'move';

    if (hit && hit !== 'move') {
      const cx = box.left + box.width / 2;
      const cy = box.top + box.height / 2;
      commit('Scale in frame');
      setDrag({
        kind: 'scale',
        clipId: active.id,
        corner: hit,
        startX: e.clientX,
        startY: e.clientY,
        // Start from what is on screen (keyed channels are sampled), not the
        // static rest value, so the first drag tick does not jump.
        originScale: scale,
        originRadius: Math.hypot(e.clientX - cx, e.clientY - cy),
      });
      setHoverCursor(CURSOR_FOR[hit]);
      return;
    }

    commit('Move in frame');
    setDrag({
      kind: 'move',
      clipId: active.id,
      startX: e.clientX,
      startY: e.clientY,
      originX: posX,
      originY: posY,
    });
    setHoverCursor('move');
  };

  return (
    <div
      className="preview-overlay"
      ref={hostRef}
      onPointerDown={(e) => {
        // A click on empty canvas still selects what is under the playhead - 
        // the picture fills the frame by default, so "clicking the video"
        // and "clicking the stage" are the same gesture until it is scaled down.
        if (e.target === e.currentTarget) setSelectedClip(active.id);
      }}
    >
      <div
        ref={boxRef}
        className={`preview-frame-box ${isSelected ? 'selected' : ''}`}
        style={{
          left: `${boxLeft}%`,
          top: `${boxTop}%`,
          width: `${boxSize}%`,
          height: `${boxSize}%`,
          right: 'auto',
          bottom: 'auto',
          cursor: isSelected ? hoverCursor : 'move',
        }}
        onPointerMove={(e) => updateHover(e.clientX, e.clientY)}
        onPointerLeave={() => {
          if (!drag) setHoverCursor('move');
        }}
        onPointerDown={beginFromHit}
        title={isSelected ? 'Drag to reposition - corners to scale' : 'Click to select'}
      >
        {isSelected &&
          HANDLES.map((corner) => (
            <span
              key={corner}
              className={`preview-handle ${corner}`}
              // Visual affordance only - hit-testing is done on the frame box
              // in screen space so corners stay reliable under overflow/scale.
              style={{ pointerEvents: 'none' }}
            />
          ))}
      </div>
      {/* Titles sit above the picture, so their boxes do too. */}
      <TextCanvasEditor hostRef={hostRef} visibleClips={visibleClips} />
    </div>
  );
};
