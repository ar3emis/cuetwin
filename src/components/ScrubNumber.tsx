import React, { useEffect, useRef, useState } from 'react';

type Props = {
  value: number;
  onChange: (value: number) => void;
  /** Called once before the first mutation of a drag or text edit. */
  onGestureStart?: () => void;
  min?: number;
  max?: number;
  /** How much one pixel of horizontal drag changes the value. */
  step?: number;
  decimals?: number;
  disabled?: boolean;
  /**
   * Selected clips disagree on this field. Show "Multiple" until the user
   * types or scrubs a shared value.
   */
  mixed?: boolean;
  'aria-label'?: string;
};

function clamp(n: number, min?: number, max?: number) {
  let v = n;
  if (min != null && v < min) v = min;
  if (max != null && v > max) v = max;
  return v;
}

function format(n: number, decimals: number) {
  if (!Number.isFinite(n)) return '';
  return n.toFixed(decimals);
}

/**
 * Unreal-style numeric field: click-drag horizontally to scrub, click to type.
 * No spinner arrows. One history commit per gesture, not per pixel.
 * Typed values commit on Enter/blur so multi-select re-renders cannot steal
 * the caret mid-keystroke (live apply is only for drag).
 */
export const ScrubNumber: React.FC<Props> = ({
  value,
  onChange,
  onGestureStart,
  min,
  max,
  step = 0.1,
  decimals = 2,
  disabled,
  mixed = false,
  'aria-label': ariaLabel,
}) => {
  const [text, setText] = useState(() => (mixed ? '' : format(value, decimals)));
  const [editing, setEditing] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const gesture = useRef({
    armed: false,
    dragging: false,
    started: false,
    x: 0,
    origin: 0,
  });

  useEffect(() => {
    if (!editing) setText(mixed ? '' : format(value, decimals));
  }, [value, decimals, editing, mixed]);

  const emit = (next: number) => {
    const v = clamp(next, min, max);
    if (!Number.isFinite(v)) return;
    if (!gesture.current.started && !mixed && Math.abs(v - value) < 1e-9) return;
    if (!gesture.current.started) {
      gesture.current.started = true;
      onGestureStart?.();
    }
    onChange(v);
  };

  const endGesture = () => {
    gesture.current.armed = false;
    gesture.current.dragging = false;
    gesture.current.started = false;
  };

  const parseCommit = () => {
    const raw = String(text).trim();
    if (raw === '' || /^multiple$/i.test(raw)) {
      setText(mixed ? '' : format(value, decimals));
      setEditing(false);
      endGesture();
      return;
    }
    const n = Number(raw.replace(/[^\d.eE+-]/g, ''));
    if (Number.isFinite(n)) emit(n);
    else setText(mixed ? '' : format(value, decimals));
    setEditing(false);
    endGesture();
  };

  const display = editing ? text : mixed ? 'Multiple' : format(value, decimals);

  return (
    <input
      ref={inputRef}
      className={`prop-number prop-scrub${mixed && !editing ? ' is-mixed' : ''}`}
      inputMode="decimal"
      autoComplete="off"
      spellCheck={false}
      draggable={false}
      aria-label={ariaLabel}
      title="Drag left or right to change. Shift for finer steps. Click to type."
      disabled={disabled}
      value={display}
      placeholder={mixed ? 'Multiple' : undefined}
      onFocus={() => {
        setEditing(true);
        setText(mixed ? '' : format(value, decimals));
        requestAnimationFrame(() => inputRef.current?.select());
      }}
      onBlur={parseCommit}
      onChange={(e) => {
        setEditing(true);
        setText(e.target.value);
        // Do not apply on every keystroke - multi-select store updates were
        // stealing focus before the user finished typing.
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          e.currentTarget.blur();
          return;
        }
        if (e.key === 'Escape') {
          setText(mixed ? '' : format(value, decimals));
          setEditing(false);
          gesture.current.started = false;
          e.currentTarget.blur();
        }
      }}
      onPointerDown={(e) => {
        if (e.button !== 0 || disabled) return;
        if (document.activeElement === e.currentTarget) return;
        e.preventDefault();
        gesture.current = {
          armed: true,
          dragging: false,
          started: false,
          x: e.clientX,
          origin: value,
        };
        e.currentTarget.setPointerCapture(e.pointerId);
      }}
      onPointerMove={(e) => {
        const g = gesture.current;
        if (!g.armed) return;
        const dx = e.clientX - g.x;
        if (!g.dragging && Math.abs(dx) < 3) return;
        g.dragging = true;
        e.preventDefault();
        const fine = e.shiftKey ? 0.1 : 1;
        emit(g.origin + dx * step * fine);
      }}
      onPointerUp={(e) => {
        const wasDrag = gesture.current.dragging;
        try {
          e.currentTarget.releasePointerCapture(e.pointerId);
        } catch {
          /* already released */
        }
        endGesture();
        if (!wasDrag && !disabled) {
          inputRef.current?.focus();
          inputRef.current?.select();
        }
      }}
      onPointerCancel={endGesture}
    />
  );
};
