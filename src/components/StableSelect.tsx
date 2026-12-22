import React, { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

type Option = { value: string; label: string; disabled: boolean };
type Props = {
  value: string;
  onChange: (value: string) => void;
  children: React.ReactNode;
  className?: string;
  menuClassName?: string;
  title?: string;
  disabled?: boolean;
};

function textOf(node: React.ReactNode): string {
  return React.Children.toArray(node).map(child => React.isValidElement(child)
    ? textOf(child.props.children) : String(child)).join('');
}

/** A DOM menu stays open when async model/voice discovery updates the parent. */
export function StableSelect({ value, onChange, children, className, menuClassName, title, disabled }: Props) {
  const options = React.Children.toArray(children).filter(React.isValidElement).map(child => {
    const option = child as React.ReactElement<React.OptionHTMLAttributes<HTMLOptionElement>>;
    return { value: String(option.props.value ?? ''), label: textOf(option.props.children), disabled: !!option.props.disabled };
  });
  const [shown, setShown] = useState<Option[] | null>(null);
  const [active, setActive] = useState(-1);
  const [position, setPosition] = useState<React.CSSProperties>({});
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLUListElement>(null);
  const search = useRef({ text: '', at: 0 });
  const menuId = useId();
  const open = shown !== null;

  const close = () => setShown(null);
  const show = () => {
    if (disabled) return;
    // Freeze the visible list until dismissal. Background discovery must not
    // move the option under the pointer or replace an open native popup.
    setShown(options);
    const selected = options.findIndex(o => o.value === value && !o.disabled);
    setActive(selected >= 0 ? selected : options.findIndex(o => !o.disabled));
  };
  const choose = (option: Option) => {
    // A removed/disabled model may still be in the snapshot; never select it.
    if (options.some(o => o.value === option.value && !o.disabled)) onChange(option.value);
    close();
    trigger.current?.focus({ preventScroll: true });
  };

  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const rect = trigger.current?.getBoundingClientRect();
      if (!rect) return;
      const below = window.innerHeight - rect.bottom - 12;
      const above = rect.top - 12;
      const upwards = below < 180 && above > below;
      const width = Math.min(Math.max(rect.width, 180), window.innerWidth - 16);
      setPosition({ position: 'fixed', width, left: Math.max(8, Math.min(rect.left, window.innerWidth - width - 8)),
        top: upwards ? undefined : rect.bottom + 4, bottom: upwards ? window.innerHeight - rect.top + 4 : undefined,
        maxHeight: Math.max(40, Math.min(280, upwards ? above : below)) });
    };
    place();
    window.addEventListener('resize', place);
    // Reposition on parent scroll; scrolling the menu itself needs no update.
    const onScroll = (event: Event) => { if (!menu.current?.contains(event.target as Node)) place(); };
    window.addEventListener('scroll', onScroll, true);
    const observer = new ResizeObserver(place);
    if (trigger.current) observer.observe(trigger.current);
    return () => { observer.disconnect(); window.removeEventListener('resize', place); window.removeEventListener('scroll', onScroll, true); };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!trigger.current?.contains(target) && !menu.current?.contains(target)) close();
    };
    document.addEventListener('pointerdown', outside, true);
    return () => document.removeEventListener('pointerdown', outside, true);
  }, [open]);

  useEffect(() => { if (disabled) close(); }, [disabled]);
  useEffect(() => {
    if (open && active >= 0) menu.current?.children[active]?.scrollIntoView({ block: 'nearest' });
  }, [open, active]);

  const onKeyDown = (event: React.KeyboardEvent) => {
    if (event.key === 'Tab') { close(); return; }
    if (open) event.stopPropagation();
    if (event.key === 'Escape') { if (open) { event.preventDefault(); event.stopPropagation(); close(); } return; }
    if (shown && event.key.length === 1 && event.key !== ' ' && !event.ctrlKey && !event.metaKey && !event.altKey) {
      event.preventDefault();
      const now = Date.now();
      search.current = { text: (now - search.current.at < 700 ? search.current.text : '') + event.key.toLowerCase(), at: now };
      const match = shown.findIndex(o => !o.disabled && o.label.toLowerCase().startsWith(search.current.text));
      if (match >= 0) setActive(match);
      return;
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End', 'Enter', ' '].includes(event.key)) return;
    event.preventDefault();
    event.stopPropagation();
    if (!shown) { show(); return; }
    if (event.key === 'Enter' || event.key === ' ') { if (shown[active] && !shown[active].disabled) choose(shown[active]); return; }
    const enabled = shown.map((o, i) => o.disabled ? -1 : i).filter(i => i >= 0);
    if (!enabled.length) return;
    const current = enabled.indexOf(active);
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? enabled.length - 1
      : (current + (event.key === 'ArrowDown' ? 1 : -1) + enabled.length) % enabled.length;
    setActive(enabled[next]);
  };

  return <div className="stable-select">
    <button ref={trigger} type="button" className={`${className || ''} stable-select-trigger`} title={title}
      disabled={disabled} role="combobox" aria-label={title} aria-haspopup="listbox" aria-expanded={open}
      aria-controls={open ? menuId : undefined} aria-activedescendant={open && active >= 0 ? `${menuId}-${active}` : undefined}
      onKeyDown={onKeyDown} onClick={() => open ? close() : show()}>
      <span>{options.find(o => o.value === value)?.label || value || 'Select'}</span><span aria-hidden>▾</span>
    </button>
    {shown && createPortal(<ul ref={menu} id={menuId} className={`stable-select-menu${menuClassName ? ` ${menuClassName}` : ''}`} role="listbox" aria-label={title} style={position}
      onPointerDown={event => { if ((event.target as Element).closest('li')) event.preventDefault(); }}>
      {shown.map((option, index) => <li key={option.value} id={`${menuId}-${index}`} role="option"
        aria-selected={option.value === value} aria-disabled={option.disabled}
        className={index === active ? 'active' : undefined}
        onPointerMove={() => { if (!option.disabled) setActive(index); }}
        onClick={event => { event.stopPropagation(); if (!option.disabled) choose(option); }}>
        {option.label}
      </li>)}
    </ul>, document.body)}
  </div>;
}
