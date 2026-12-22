/**
 * Titles on the canvas: click to select, drag to move, a corner to resize,
 * double-click to type the words in place.
 *
 * The boxes come from the titles the player actually drew - each one carries
 * `data-text-clip` - measured every animation frame, so a box sits on the
 * words through motion, scale and any change to the text. Moving and resizing
 * write the same posX/posY/scale the Properties panel does (fractions of the
 * canvas; scale about the title's centre), so they export as they look.
 */
import React, { useEffect, useRef, useState } from 'react';
import { useProjectStore } from '../store/projectStore';
import type { TimelineClip } from '../types';
import { clipLocalFrame, sampleTransformAt } from '../edit/transformKeyframes';

/** The transform the canvas shows for a title at the playhead. */
function poseOf(clip: TimelineClip) {
  return sampleTransformAt(clip, clipLocalFrame(clip, useProjectStore.getState().playhead));
}

type Box = {
  left: number;
  top: number;
  width: number;
  height: number;
  /** Font as drawn on screen, so the edit box types at the same size. */
  fontPx: number;
  fontFamily: string;
  fontWeight: string;
  fontStyle: string;
  textAlign: string;
};

type Drag =
  | { kind: 'move'; id: string; startX: number; startY: number; originX: number; originY: number }
  | { kind: 'scale'; id: string; cx: number; cy: number; originScale: number; originRadius: number };

const CORNERS = ['nw', 'ne', 'se', 'sw'] as const;

function sameBoxes(a: Record<string, Box>, b: Record<string, Box>): boolean {
  const ka = Object.keys(a);
  if (ka.length !== Object.keys(b).length) return false;
  for (const k of ka) {
    const x = a[k];
    const y = b[k];
    if (!y) return false;
    if (Math.abs(x.left - y.left) > 0.5 || Math.abs(x.top - y.top) > 0.5) return false;
    if (Math.abs(x.width - y.width) > 0.5 || Math.abs(x.height - y.height) > 0.5) return false;
    if (Math.abs(x.fontPx - y.fontPx) > 0.1) return false;
  }
  return true;
}

export const TextCanvasEditor: React.FC<{
  hostRef: React.RefObject<HTMLDivElement | null>;
  visibleClips: TimelineClip[];
}> = ({ hostRef, visibleClips }) => {
  const playhead = useProjectStore((s) => s.playhead);
  const clips = useProjectStore((s) => s.clips);
  const selectedClipId = useProjectStore((s) => s.selectedClipId);
  const editingId = useProjectStore((s) => s.editingTextClipId);
  const setSelectedClip = useProjectStore((s) => s.setSelectedClip);
  const setClipTransform = useProjectStore((s) => s.setClipTransform);
  const updateClips = useProjectStore((s) => s.updateClips);
  const setEditingTextClip = useProjectStore((s) => s.setEditingTextClip);
  const commit = useProjectStore((s) => s.commit);

  // Titles on screen that the store can address (a title inside a section is
  // drawn from a flattened copy and edited from the section's own tab).
  const texts = visibleClips.filter(
    (c) =>
      c.kind === 'text' &&
      !c.preset &&
      playhead >= c.startFrame &&
      playhead < c.startFrame + c.durationFrames &&
      clips.some((real) => real.id === c.id),
  );
  const textsRef = useRef(texts);
  textsRef.current = texts;
  const hasTexts = texts.length > 0;

  const [boxes, setBoxes] = useState<Record<string, Box>>({});
  const [drag, setDrag] = useState<Drag | null>(null);
  // Undo is recorded when a drag first really moves, so a click or the two
  // clicks of a double-click leave no empty history entries behind.
  const dragCommitted = useRef(false);
  const originalText = useRef<string>('');
  const inputRef = useRef<HTMLTextAreaElement | null>(null);

  // Select the old words once the double-click has fully finished, so typing
  // replaces them. Selecting on focus lost the race with the click's own caret.
  useEffect(() => {
    if (!editingId) return;
    const raf = requestAnimationFrame(() => {
      const input = inputRef.current;
      if (!input) return;
      input.focus();
      input.select();
    });
    return () => cancelAnimationFrame(raf);
  }, [editingId]);

  useEffect(() => {
    // Reading the host rect forces layout for the entire editor. A video-only
    // frame has no text handles to measure, so it needs no animation loop.
    if (!hasTexts) {
      setBoxes((prev) => Object.keys(prev).length ? {} : prev);
      return;
    }
    let raf = 0;
    const tick = () => {
      const host = hostRef.current;
      if (host) {
        const hr = host.getBoundingClientRect();
        const next: Record<string, Box> = {};
        for (const c of textsRef.current) {
          const el = document.querySelector<HTMLElement>(`[data-text-clip="${CSS.escape(c.id)}"]`);
          if (!el) continue;
          const r = el.getBoundingClientRect();
          if (r.width < 1 || r.height < 1) continue;
          // The player scales its composition to fit the frame; the ratio of
          // drawn to laid-out width is that scale.
          const ratio = el.offsetWidth ? r.width / el.offsetWidth : 1;
          const face = el.querySelector<HTMLElement>('span') || el;
          const cs = getComputedStyle(face);
          next[c.id] = {
            left: r.left - hr.left,
            top: r.top - hr.top,
            width: r.width,
            height: r.height,
            fontPx: parseFloat(getComputedStyle(el).fontSize || '16') * ratio,
            fontFamily: cs.fontFamily,
            fontWeight: cs.fontWeight,
            fontStyle: cs.fontStyle,
            textAlign: getComputedStyle(el).textAlign || 'center',
          };
        }
        setBoxes((prev) => (sameBoxes(prev, next) ? prev : next));
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [hostRef, hasTexts]);

  useEffect(() => {
    if (!drag) return;
    const onMove = (e: PointerEvent) => {
      const host = hostRef.current;
      if (!host) return;
      const rect = host.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      if (!dragCommitted.current) {
        if (drag.kind === 'move' && Math.hypot(e.clientX - drag.startX, e.clientY - drag.startY) < 3) return;
        commit(drag.kind === 'move' ? 'Move text' : 'Resize text');
        dragCommitted.current = true;
      }
      if (drag.kind === 'move') {
        setClipTransform(drag.id, {
          posX: drag.originX + (e.clientX - drag.startX) / rect.width,
          posY: drag.originY + (e.clientY - drag.startY) / rect.height,
        });
        return;
      }
      if (drag.originRadius < 1) return;
      const radius = Math.hypot(e.clientX - drag.cx, e.clientY - drag.cy);
      setClipTransform(drag.id, { scale: drag.originScale * (radius / drag.originRadius) });
    };
    const onUp = () => setDrag(null);
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
  }, [drag, hostRef, setClipTransform, commit]);

  // Leaving the clip (playhead moved away, clip deleted) ends the edit.
  useEffect(() => {
    if (editingId && !texts.some((c) => c.id === editingId)) setEditingTextClip(null);
  }, [editingId, texts, setEditingTextClip]);
  useEffect(() => () => setEditingTextClip(null), [setEditingTextClip]);

  const startEdit = (clip: TimelineClip) => {
    originalText.current = clip.text ?? clip.name;
    commit('Edit text');
    setSelectedClip(clip.id);
    setEditingTextClip(clip.id);
  };

  const finishEdit = (cancel: boolean) => {
    const id = useProjectStore.getState().editingTextClipId;
    if (!id) return;
    if (cancel) updateClips([id], { text: originalText.current });
    setEditingTextClip(null);
  };

  return (
    <>
      {texts.map((clip) => {
        const box = boxes[clip.id];
        if (!box) return null;
        const selected = clip.id === selectedClipId;
        const editing = clip.id === editingId;
        const live = clips.find((c) => c.id === clip.id) || clip;
        if (editing) {
          return (
            <textarea
              key={clip.id}
              ref={inputRef}
              className="text-canvas-input"
              autoFocus
              value={live.text ?? live.name}
              spellCheck={false}
              style={{
                pointerEvents: 'auto',
                left: box.left,
                top: box.top,
                width: Math.max(box.width, 80),
                height: Math.max(box.height, box.fontPx * 1.3),
                fontSize: box.fontPx,
                fontFamily: box.fontFamily,
                fontWeight: box.fontWeight as React.CSSProperties['fontWeight'],
                fontStyle: box.fontStyle,
                textAlign: box.textAlign as React.CSSProperties['textAlign'],
              }}
              onChange={(e) => updateClips([clip.id], { text: e.target.value })}
              onPointerDown={(e) => e.stopPropagation()}
              onKeyDown={(e) => {
                // Typing belongs to the box, never to Space-to-play or Delete.
                e.stopPropagation();
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  finishEdit(false);
                } else if (e.key === 'Escape') {
                  e.preventDefault();
                  finishEdit(true);
                }
              }}
              onBlur={() => finishEdit(false)}
            />
          );
        }
        return (
          <div
            key={clip.id}
            className={`text-canvas-box${selected ? ' selected' : ''}`}
            style={{ left: box.left, top: box.top, width: box.width, height: box.height, pointerEvents: 'auto' }}
            title={selected ? 'Drag to move - corners to resize - double-click to edit the words' : 'Click to select - double-click to edit'}
            onPointerDown={(e) => {
              if (e.button !== 0) return;
              e.preventDefault();
              e.stopPropagation();
              setSelectedClip(clip.id);
              dragCommitted.current = false;
              setDrag({
                kind: 'move',
                id: clip.id,
                startX: e.clientX,
                startY: e.clientY,
                // Keyed channels: start from the sampled pose on screen.
                originX: poseOf(live).posX,
                originY: poseOf(live).posY,
              });
            }}
            onDoubleClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              setDrag(null);
              startEdit(live);
            }}
          >
            {selected &&
              CORNERS.map((corner) => (
                <span
                  key={corner}
                  className={`text-canvas-handle ${corner}`}
                  onPointerDown={(e) => {
                    if (e.button !== 0) return;
                    e.preventDefault();
                    e.stopPropagation();
                    const host = hostRef.current?.getBoundingClientRect();
                    if (!host) return;
                    const cx = host.left + box.left + box.width / 2;
                    const cy = host.top + box.top + box.height / 2;
                    dragCommitted.current = false;
                    setDrag({
                      kind: 'scale',
                      id: clip.id,
                      cx,
                      cy,
                      originScale: poseOf(live).scale,
                      originRadius: Math.hypot(e.clientX - cx, e.clientY - cy),
                    });
                  }}
                />
              ))}
          </div>
        );
      })}
    </>
  );
};
