import React, { useEffect, useMemo, useState } from 'react';
import {
  SHORTCUT_ACTIONS,
  addShortcutBinding,
  bindingsFor,
  comboFromEvent,
  conflictFor,
  formatCombo,
  isModifierKey,
  removeShortcutBinding,
  resetAllShortcuts,
  resetShortcut,
  setShortcutCapture,
  type KeyCombo,
  type ShortcutId,
} from '../ui/shortcuts';

function comboFromHeld(event: KeyboardEvent): KeyCombo | null {
  if (isModifierKey(event.key)) return null;
  return comboFromEvent(event);
}

function holdingPreview(event: KeyboardEvent): string {
  const parts: string[] = [];
  if (event.ctrlKey || event.metaKey) parts.push('Ctrl');
  if (event.altKey) parts.push('Alt');
  if (event.shiftKey) parts.push('Shift');
  if (!isModifierKey(event.key) && event.key) {
    const combo = comboFromEvent(event);
    return formatCombo(combo);
  }
  return parts.length ? `${parts.join('+')}+...` : 'Hold keys...';
}

export const ShortcutsDialog: React.FC<{ open: boolean; onClose: () => void }> = ({ open, onClose }) => {
  const [query, setQuery] = useState('');
  const [capturing, setCapturing] = useState<ShortcutId | null>(null);
  const [held, setHeld] = useState('Hold keys...');
  const [tick, setTick] = useState(0);

  useEffect(() => {
    if (!open) {
      setCapturing(null);
      setShortcutCapture(false);
      return;
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !capturing) {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, capturing, onClose]);

  useEffect(() => {
    setShortcutCapture(!!capturing);
    if (!capturing) return;
    const onDown = (event: KeyboardEvent) => {
      event.preventDefault();
      event.stopPropagation();
      if (event.key === 'Escape') {
        setCapturing(null);
        return;
      }
      if (event.key === 'Backspace' && !event.ctrlKey && !event.altKey && !event.shiftKey && !event.metaKey) {
        resetShortcut(capturing);
        setTick((n) => n + 1);
        setCapturing(null);
        return;
      }
      setHeld(holdingPreview(event));
      const combo = comboFromHeld(event);
      if (!combo) return;
      addShortcutBinding(capturing, combo);
      setTick((n) => n + 1);
      setCapturing(null);
    };
    const onUp = (event: KeyboardEvent) => {
      if (isModifierKey(event.key)) setHeld(holdingPreview(event));
    };
    window.addEventListener('keydown', onDown, true);
    window.addEventListener('keyup', onUp, true);
    return () => {
      window.removeEventListener('keydown', onDown, true);
      window.removeEventListener('keyup', onUp, true);
      setShortcutCapture(false);
    };
  }, [capturing]);

  const groups = useMemo(() => {
    const q = query.trim().toLowerCase();
    const filtered = SHORTCUT_ACTIONS.filter((action) => {
      if (!q) return true;
      const hay = `${action.label} ${action.group} ${bindingsFor(action.id).map(formatCombo).join(' ')}`.toLowerCase();
      return hay.includes(q);
    });
    const map = new Map<string, typeof SHORTCUT_ACTIONS>();
    for (const action of filtered) {
      const list = map.get(action.group) || [];
      list.push(action);
      map.set(action.group, list);
    }
    return [...map.entries()];
  }, [query, tick]);

  if (!open) return null;

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className={`modal shortcuts-dialog${capturing ? ' capturing' : ''}`}
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-labelledby="shortcuts-title"
      >
        <h2 id="shortcuts-title">Keyboard shortcuts</h2>
        <p>
          Click a shortcut, then hold the keys you want. Single keys and chords both work.
          Press Esc to cancel, or Backspace while recording to restore that action's default.
        </p>
        <div className="shortcuts-toolbar">
          <input
            className="shortcuts-search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search actions or keys"
            aria-label="Search shortcuts"
          />
          <button type="button" className="btn" onClick={() => { resetAllShortcuts(); setTick((n) => n + 1); }}>
            Restore defaults
          </button>
        </div>
        <div className="shortcuts-list">
          {groups.map(([group, actions]) => (
            <section key={group} className="shortcuts-group">
              <h3>{group}</h3>
              {actions.map((action) => {
                const combos = bindingsFor(action.id);
                const recording = capturing === action.id;
                return (
                  <div key={action.id} className={`shortcut-row${recording ? ' recording' : ''}`}>
                    <div className="shortcut-label">{action.label}</div>
                    <div className="shortcut-combos">
                      {combos.map((combo) => {
                        const clash = conflictFor(combo, action.id);
                        return (
                          <span key={formatCombo(combo)} className="shortcut-chip" title={clash ? `Also used by ${clash.label}` : undefined}>
                            {formatCombo(combo)}
                            <button
                              type="button"
                              className="shortcut-chip-remove"
                              aria-label={`Remove ${formatCombo(combo)}`}
                              onClick={() => {
                                removeShortcutBinding(action.id, combo);
                                setTick((n) => n + 1);
                              }}
                            >
                              x
                            </button>
                          </span>
                        );
                      })}
                      <button
                        type="button"
                        className="btn shortcut-record"
                        onClick={() => {
                          setHeld('Hold keys...');
                          setCapturing(action.id);
                        }}
                      >
                        {recording ? held : combos.length ? 'Add keys' : 'Set shortcut'}
                      </button>
                      <button
                        type="button"
                        className="btn ghost"
                        onClick={() => {
                          resetShortcut(action.id);
                          setTick((n) => n + 1);
                        }}
                      >
                        Default
                      </button>
                    </div>
                  </div>
                );
              })}
            </section>
          ))}
        </div>
        <div className="modal-actions">
          <button type="button" className="btn primary" onClick={onClose}>
            Done
          </button>
        </div>
      </div>
    </div>
  );
};
