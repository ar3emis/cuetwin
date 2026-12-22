import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  clampPause,
  formatPause,
  hasPauseToken,
  insertPauseAt,
  parseScript,
  PAUSE_MAX,
  PAUSE_MIN,
} from '../media/scriptPauses';

/**
 * A voice script box that shows `[P 0.5]` pause tokens as violet chips.
 *
 * The value stays plain text. Right-click (native menu, see main.cjs) offers
 * Add pause 0.5 / 1 / 1.5 / 2 s at the caret. Drag a chip sideways to change
 * it by 0.1 s steps; click it to type a value.
 */

type Props = {
  value: string;
  onChange?: (next: string) => void;
  className?: string;
  placeholder?: string;
  ariaLabel?: string;
  rows?: number;
  readOnly?: boolean;
  autoFocus?: boolean;
  onFocus?: () => void;
  onBlur?: () => void;
  dataAttrs?: Record<string, string>;
};

/** Horizontal pixels per 0.1 s while dragging a chip. */
const DRAG_PX_PER_STEP = 8;

const editors = new Set<ScriptEditorHandle>();
let lastEditor: ScriptEditorHandle | null = null;
let menuHooked = false;

type ScriptEditorHandle = { el: HTMLElement; insertPause: (seconds: number) => void };

/** One listener for the whole app: the native menu's Add pause goes to the box it was opened on. */
function hookMenu() {
  if (menuHooked || typeof window === 'undefined') return;
  const on = window.cuetwin?.onMenuAction;
  if (!on) return;
  menuHooked = true;
  on((payload) => {
    if (payload.action !== 'script-add-pause') return;
    const target = lastEditor && editors.has(lastEditor) ? lastEditor : null;
    target?.insertPause(Number(payload.seconds));
  });
}

function makeChip(seconds: number, interactive: boolean): HTMLElement {
  const chip = document.createElement('span');
  chip.className = 'script-pause';
  chip.contentEditable = 'false';
  chip.dataset.pause = String(clampPause(seconds));
  chip.textContent = formatPause(seconds);
  if (interactive) chip.title = 'Pause - drag sideways to change, click to type a value';
  return chip;
}

function render(el: HTMLElement, value: string, interactive: boolean) {
  const nodes: Node[] = parseScript(value).map((part) =>
    part.kind === 'text' ? document.createTextNode(part.text) : makeChip(part.seconds, interactive),
  );
  // A trailing newline only shows as a line once something follows it.
  if (value.endsWith('\n')) {
    const tail = document.createElement('br');
    tail.dataset.tail = '1';
    nodes.push(tail);
  }
  el.replaceChildren(...nodes);
}

function serialize(node: Node): string {
  let out = '';
  node.childNodes.forEach((child) => {
    if (child.nodeType === Node.TEXT_NODE) {
      // Chromium uses NBSP for a trailing contenteditable space. Store it as
      // an ordinary word separator so scripts remain plain text.
      out += (child.nodeValue || '').replace(/\u00a0/g, ' ');
      return;
    }
    if (!(child instanceof HTMLElement)) return;
    if (child.dataset.pause) {
      out += formatPause(Number(child.dataset.pause));
    } else if (child.tagName === 'BR') {
      if (!child.dataset.tail) out += '\n';
    } else {
      // Chromium wraps new lines in <div> when it does its own line breaks.
      if (/^(DIV|P)$/.test(child.tagName) && out && !out.endsWith('\n')) out += '\n';
      out += serialize(child);
    }
  });
  return out;
}

/** Caret position as an offset into the serialized text. */
function caretOffset(el: HTMLElement): number | null {
  const sel = window.getSelection();
  if (!sel || !sel.rangeCount) return null;
  const caret = sel.getRangeAt(0);
  if (!el.contains(caret.endContainer)) return null;
  const range = document.createRange();
  range.selectNodeContents(el);
  range.setEnd(caret.endContainer, caret.endOffset);
  const box = document.createElement('div');
  box.appendChild(range.cloneContents());
  return serialize(box).length;
}

/** Put the caret at a serialized-text offset (the editor is flat after render). */
function placeCaret(el: HTMLElement, offset: number) {
  const sel = window.getSelection();
  if (!sel) return;
  const range = document.createRange();
  let left = Math.max(0, offset);
  for (const child of Array.from(el.childNodes)) {
    if (child.nodeType === Node.TEXT_NODE) {
      const len = (child.nodeValue || '').length;
      if (left <= len) {
        range.setStart(child, left);
        range.collapse(true);
        sel.removeAllRanges();
        sel.addRange(range);
        return;
      }
      left -= len;
    } else if (child instanceof HTMLElement) {
      const len = child.dataset.pause ? formatPause(Number(child.dataset.pause)).length : child.dataset.tail ? 0 : 1;
      if (left < len || (left === 0 && len === 0)) {
        range.setStartBefore(child);
        range.collapse(true);
        sel.removeAllRanges();
        sel.addRange(range);
        return;
      }
      left -= len;
    }
  }
  range.selectNodeContents(el);
  range.collapse(false);
  sel.removeAllRanges();
  sel.addRange(range);
}

export const ScriptEditor: React.FC<Props> = ({
  value,
  onChange,
  className,
  placeholder,
  ariaLabel,
  rows = 6,
  readOnly = false,
  autoFocus,
  onFocus,
  onBlur,
  dataAttrs,
}) => {
  const ref = useRef<HTMLDivElement>(null);
  const shownRef = useRef<string | null>(null);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const [edit, setEdit] = useState<{ chip: HTMLElement; left: number; top: number; text: string } | null>(null);

  const emit = useCallback((next: string) => {
    shownRef.current = next;
    onChangeRef.current?.(next);
  }, []);

  // Outside changes (another clip selected, a new draft) replace the content.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || shownRef.current === value) return;
    const focused = document.activeElement === el;
    // Clip metadata stores a trimmed script. Its read-back must not eat the
    // space the user just typed before the next word.
    if (focused && shownRef.current?.trimEnd() === value) return;
    render(el, value, !readOnly);
    shownRef.current = value;
    if (focused) placeCaret(el, value.length);
  }, [value, readOnly]);

  useEffect(() => {
    if (autoFocus && !readOnly) ref.current?.focus();
  }, [autoFocus, readOnly]);

  const insertPause = useCallback(
    (seconds: number) => {
      const el = ref.current;
      if (!el || readOnly) return;
      const text = serialize(el);
      const at = caretOffset(el) ?? text.length;
      const next = insertPauseAt(text, at, seconds);
      render(el, next.text, true);
      el.focus();
      placeCaret(el, next.caret);
      emit(next.text);
    },
    [emit, readOnly],
  );

  useEffect(() => {
    const el = ref.current;
    if (!el || readOnly) return;
    const handle: ScriptEditorHandle = { el, insertPause };
    editors.add(handle);
    hookMenu();
    const mark = () => {
      lastEditor = handle;
    };
    el.addEventListener('contextmenu', mark);
    el.addEventListener('focus', mark);
    return () => {
      el.removeEventListener('contextmenu', mark);
      el.removeEventListener('focus', mark);
      editors.delete(handle);
      if (lastEditor === handle) lastEditor = null;
    };
  }, [insertPause, readOnly]);

  const onInput = () => {
    const el = ref.current;
    if (!el) return;
    let text = serialize(el);
    // Clearing the box leaves Chromium's placeholder <br>: that is empty, not a blank line.
    if (/^\n*$/.test(el.textContent || '') && !el.querySelector('.script-pause')) {
      if (el.childNodes.length) el.replaceChildren();
      text = '';
    }
    // A token typed or pasted as text becomes a chip; keep the caret where it was.
    const rawToken = Array.from(el.childNodes).some(
      (n) => n.nodeType === Node.TEXT_NODE && hasPauseToken(n.nodeValue || ''),
    );
    const needsTail = text.endsWith('\n') !== !!el.querySelector('br[data-tail]');
    if (rawToken || needsTail) {
      const at = caretOffset(el);
      render(el, text, true);
      if (at != null) placeCaret(el, at);
      text = serialize(el);
    }
    emit(text);
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
      // A plain newline instead of Chromium's <div> blocks.
      e.preventDefault();
      document.execCommand('insertText', false, '\n');
    }
  };

  const onPaste = (e: React.ClipboardEvent<HTMLDivElement>) => {
    e.preventDefault();
    document.execCommand('insertText', false, e.clipboardData.getData('text/plain'));
  };

  const commitChip = (chip: HTMLElement, seconds: number) => {
    const v = clampPause(seconds);
    chip.dataset.pause = String(v);
    chip.textContent = formatPause(v);
    const el = ref.current;
    if (el) emit(serialize(el));
  };

  // Drag a chip sideways to change it; a click without movement opens the field.
  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    const chip = (e.target as HTMLElement).closest<HTMLElement>('.script-pause');
    if (!chip || readOnly || e.button !== 0) return;
    e.preventDefault();
    const start = Number(chip.dataset.pause) || PAUSE_MIN;
    const x0 = e.clientX;
    let moved = false;
    chip.setPointerCapture(e.pointerId);
    chip.classList.add('dragging');
    const move = (ev: PointerEvent) => {
      const steps = Math.round((ev.clientX - x0) / DRAG_PX_PER_STEP);
      if (!moved && Math.abs(ev.clientX - x0) < 3) return;
      moved = true;
      const v = clampPause(start + steps * 0.1);
      chip.dataset.pause = String(v);
      chip.textContent = formatPause(v);
    };
    const up = () => {
      chip.removeEventListener('pointermove', move);
      chip.removeEventListener('pointerup', up);
      chip.removeEventListener('pointercancel', up);
      chip.classList.remove('dragging');
      if (moved) {
        commitChip(chip, Number(chip.dataset.pause));
        return;
      }
      const box = chip.getBoundingClientRect();
      setEdit({ chip, left: box.left, top: box.top, text: String(start) });
    };
    chip.addEventListener('pointermove', move);
    chip.addEventListener('pointerup', up);
    chip.addEventListener('pointercancel', up);
  };

  const closeEdit = (apply: boolean) => {
    if (!edit) return;
    if (apply) {
      const n = Number(edit.text.replace(',', '.'));
      if (Number.isFinite(n) && n > 0) commitChip(edit.chip, n);
    }
    setEdit(null);
    ref.current?.focus();
  };

  const attrs: Record<string, string> = {};
  for (const [k, v] of Object.entries(dataAttrs || {})) attrs[`data-${k}`] = v;

  return (
    <>
      <div
        ref={ref}
        {...attrs}
        data-script-editor=""
        className={`script-editor${readOnly ? ' read-only' : ''}${className ? ` ${className}` : ''}`}
        contentEditable={!readOnly}
        suppressContentEditableWarning
        spellCheck={!readOnly}
        role="textbox"
        aria-multiline="true"
        aria-label={ariaLabel}
        aria-readonly={readOnly || undefined}
        data-placeholder={placeholder || ''}
        style={{ minHeight: `calc(${rows} * 1.45em + 20px)` }}
        onInput={onInput}
        onKeyDown={onKeyDown}
        onPaste={onPaste}
        onPointerDown={onPointerDown}
        onFocus={onFocus}
        onBlur={onBlur}
      />
      {edit && (
        <input
          className="script-pause-input"
          type="number"
          min={PAUSE_MIN}
          max={PAUSE_MAX}
          step={0.1}
          autoFocus
          aria-label="Pause length in seconds"
          style={{ left: edit.left, top: edit.top }}
          value={edit.text}
          onChange={(e) => setEdit({ ...edit, text: e.target.value })}
          onFocus={(e) => e.target.select()}
          onBlur={() => closeEdit(true)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              closeEdit(true);
            } else if (e.key === 'Escape') {
              e.preventDefault();
              e.stopPropagation();
              closeEdit(false);
            }
          }}
        />
      )}
    </>
  );
};
