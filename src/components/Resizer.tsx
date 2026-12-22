import React, { useRef } from 'react';
import { useProjectStore } from '../store/projectStore';
import { useEffect } from 'react';

/**
 * A drag handle between two layout regions.
 *
 * Reports raw pointer delta via `onDrag` on every move (so the caller can
 * clamp and apply it immediately, keeping the drag feeling attached to the
 * cursor) and fires `onDragEnd` once when the gesture finishes, which is
 * where a caller should persist the final size - writing to localStorage on
 * every pointermove would mean dozens of writes per second for no benefit.
 *
 * While the gesture is active the preview is put into `scrubbing` so Remotion
 * pauses its single audio path. Resizing the shell remounts layout children;
 * without this pause a second player/audio graph can start mid-VO and echo.
 */
export const Resizer: React.FC<{
  orientation: 'vertical' | 'horizontal';
  onDrag: (deltaPx: number) => void;
  onDragEnd?: () => void;
  title?: string;
}> = ({ orientation, onDrag, onDragEnd, title }) => {
  const originRef = useRef(0);
  const pointerRef = useRef<number | null>(null);
  const pendingRef = useRef(0);
  const rafRef = useRef<number | null>(null);
  const callbacks = useRef({ onDrag, onDragEnd });
  callbacks.current = { onDrag, onDragEnd };
  const setScrubbing = useProjectStore((s) => s.setScrubbing);

  const flush = () => {
    if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
    rafRef.current = null;
    const delta = pendingRef.current;
    pendingRef.current = 0;
    if (delta) callbacks.current.onDrag(delta);
  };
  const finish = () => {
    if (pointerRef.current === null) return;
    pointerRef.current = null;
    flush();
    document.body.classList.remove('gesture-active');
    setScrubbing(false);
    callbacks.current.onDragEnd?.();
  };
  useEffect(() => {
    window.addEventListener('pointermove', onPointerMove, true);
    window.addEventListener('blur', finish);
    window.addEventListener('pointerup', finish);
    return () => {
      window.removeEventListener('pointermove', onPointerMove, true);
      window.removeEventListener('blur', finish);
      window.removeEventListener('pointerup', finish);
      finish();
    };
  }, []);

  const onPointerDown = (e: React.PointerEvent) => {
    if (e.button !== 0 || pointerRef.current !== null) return;
    e.preventDefault();
    pointerRef.current = e.pointerId;
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    originRef.current = orientation === 'vertical' ? e.clientX : e.clientY;
    document.body.classList.add('gesture-active');
    // Hold the Remotion player (single audio path). Never unmute V1 here.
    setScrubbing(true);
  };

  const onPointerMove = (e: PointerEvent) => {
    if (pointerRef.current !== e.pointerId) return;
    if (e.buttons === 0) { finish(); return; }
    const pos = orientation === 'vertical' ? e.clientX : e.clientY;
    const delta = pos - originRef.current;
    originRef.current = pos;
    pendingRef.current += delta;
    if (rafRef.current === null) rafRef.current = requestAnimationFrame(flush);
  };

  return (
    <div
      className={`resizer resizer-${orientation}`}
      onPointerDown={onPointerDown}
      onPointerUp={finish}
      onPointerCancel={finish}
      onLostPointerCapture={finish}
      tabIndex={0}
      aria-label={title || 'Resize panels'}
      onKeyDown={(e) => {
        const backward = orientation === 'vertical' ? 'ArrowLeft' : 'ArrowUp';
        const forward = orientation === 'vertical' ? 'ArrowRight' : 'ArrowDown';
        if (e.key !== backward && e.key !== forward) return;
        e.preventDefault(); e.stopPropagation();
        onDrag((e.key === backward ? -1 : 1) * (e.shiftKey ? 1 : 10));
        onDragEnd?.();
      }}
      title={title}
      role="separator"
      aria-orientation={orientation === 'vertical' ? 'vertical' : 'horizontal'}
    />
  );
};
