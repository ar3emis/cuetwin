import React, { useEffect, useMemo, useRef, useState } from 'react';

export type StudioSelectOption = {
  value: string;
  label: string;
  hint?: string;
};

interface Props {
  label?: string;
  value: string;
  options: StudioSelectOption[];
  onChange: (value: string) => void;
  disabled?: boolean;
  placeholder?: string;
  ariaLabel?: string;
  leading?: React.ReactNode;
}

export const StudioSelect: React.FC<Props> = ({
  label,
  value,
  options,
  onChange,
  disabled,
  placeholder = 'Select',
  ariaLabel,
  leading,
}) => {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const selected = useMemo(
    () => options.find((option) => option.value === value),
    [options, value],
  );

  useEffect(() => {
    if (!open) return undefined;
    const onPointer = (event: MouseEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onPointer);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onPointer);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  useEffect(() => {
    if (disabled) setOpen(false);
  }, [disabled]);

  const control = (
    <div className={`studio-select${open ? ' open' : ''}${disabled ? ' disabled' : ''}`} ref={root}>
      <button
        type="button"
        className="studio-select-trigger"
        disabled={disabled}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={ariaLabel || label || placeholder}
        onClick={() => setOpen((current) => !current)}
      >
        {leading}
        <span className="studio-select-copy">
          <span className="studio-select-value">{selected?.label || placeholder}</span>
          {selected?.hint && <small>{selected.hint}</small>}
        </span>
        <span className="studio-select-caret" aria-hidden>
 
        </span>
      </button>
      {open && (
        <ul className="studio-select-menu" role="listbox">
          {options.map((option) => (
            <li key={option.value || 'default'}>
              <button
                type="button"
                role="option"
                aria-selected={option.value === value}
                className={option.value === value ? 'active' : undefined}
                onClick={() => {
                  onChange(option.value);
                  setOpen(false);
                }}
              >
                <span>{option.label}</span>
                {option.hint && <small>{option.hint}</small>}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );

  if (!label) return control;
  return (
    <label className="studio-field studio-select-field">
      {label}
      {control}
    </label>
  );
};
