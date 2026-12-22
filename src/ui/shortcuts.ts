import { shortcutKey, type ShortcutKeyEvent } from './keyboard';

export type KeyCombo = {
  key: string;
  ctrl?: boolean;
  alt?: boolean;
  shift?: boolean;
};

export type ShortcutId =
  | 'undo'
  | 'redo'
  | 'cut'
  | 'copy'
  | 'paste'
  | 'copy-effects'
  | 'paste-effects'
  | 'select-all'
  | 'select-track'
  | 'delete'
  | 'ripple-delete'
  | 'split'
  | 'freeze'
  | 'magnet'
  | 'relink'
  | 'record-voice'
  | 'play-pause'
  | 'playhead-start'
  | 'playhead-end'
  | 'playhead-left'
  | 'playhead-right'
  | 'playhead-left-second'
  | 'playhead-right-second'
  | 'nudge-clip-left'
  | 'nudge-clip-right'
  | 'playhead-up'
  | 'playhead-down'
  | 'zoom-in'
  | 'zoom-out'
  | 'zoom-reset'
  | 'zoom-to-fit';

export type ShortcutAction = {
  id: ShortcutId;
  label: string;
  group: string;
  allowWhileTyping?: boolean;
  skipWhenNativeCopy?: boolean;
  ignoreRepeat?: boolean;
  defaults: KeyCombo[];
};

export const SHORTCUT_ACTIONS: ShortcutAction[] = [
  { id: 'undo', label: 'Undo', group: 'Edit', defaults: [{ key: 'z', ctrl: true }] },
  { id: 'redo', label: 'Redo', group: 'Edit', defaults: [{ key: 'z', ctrl: true, shift: true }, { key: 'y', ctrl: true }] },
  { id: 'cut', label: 'Cut clips', group: 'Edit', skipWhenNativeCopy: true, defaults: [{ key: 'x', ctrl: true }] },
  { id: 'copy', label: 'Copy clips', group: 'Edit', skipWhenNativeCopy: true, defaults: [{ key: 'c', ctrl: true }] },
  { id: 'paste', label: 'Paste clips', group: 'Edit', skipWhenNativeCopy: true, defaults: [{ key: 'v', ctrl: true }] },
  { id: 'copy-effects', label: 'Copy effects', group: 'Edit', defaults: [{ key: 'c', ctrl: true, alt: true }] },
  { id: 'paste-effects', label: 'Paste effects', group: 'Edit', defaults: [{ key: 'v', ctrl: true, alt: true }] },
  { id: 'select-all', label: 'Select all clips', group: 'Edit', defaults: [{ key: 'a', ctrl: true }] },
  { id: 'select-track', label: 'Select all on track', group: 'Edit', defaults: [{ key: 'a', ctrl: true, shift: true }] },
  { id: 'delete', label: 'Delete', group: 'Edit', defaults: [{ key: 'Delete' }, { key: 'Backspace' }] },
  { id: 'ripple-delete', label: 'Ripple delete', group: 'Edit', defaults: [{ key: 'Delete', shift: true }] },
  { id: 'split', label: 'Split at playhead', group: 'Timeline', allowWhileTyping: true, defaults: [{ key: 'b', ctrl: true }] },
  { id: 'freeze', label: 'Freeze / unfreeze frame', group: 'Timeline', defaults: [{ key: 'f', alt: true }] },
  { id: 'magnet', label: 'Toggle magnet', group: 'Timeline', defaults: [{ key: 'm', ctrl: true, shift: true }] },
  { id: 'relink', label: 'Toggle relink', group: 'Timeline', defaults: [{ key: 'l', ctrl: true, shift: true }] },
  { id: 'record-voice', label: 'Record voiceover', group: 'Audio', defaults: [{ key: 'v' }, { key: 'v', alt: true }] },
  { id: 'play-pause', label: 'Play / pause', group: 'Playback', ignoreRepeat: true, defaults: [{ key: ' ' }] },
  { id: 'playhead-start', label: 'Playhead to start', group: 'Playback', defaults: [{ key: 'Home' }] },
  { id: 'playhead-end', label: 'Playhead to end', group: 'Playback', defaults: [{ key: 'End' }] },
  { id: 'playhead-left', label: 'Playhead back 1 frame', group: 'Playback', defaults: [{ key: 'ArrowLeft' }] },
  { id: 'playhead-right', label: 'Playhead forward 1 frame', group: 'Playback', defaults: [{ key: 'ArrowRight' }] },
  { id: 'playhead-left-second', label: 'Playhead back 1 second', group: 'Playback', defaults: [{ key: 'ArrowLeft', shift: true }] },
  { id: 'playhead-right-second', label: 'Playhead forward 1 second', group: 'Playback', defaults: [{ key: 'ArrowRight', shift: true }] },
  { id: 'nudge-clip-left', label: 'Nudge selected clip left', group: 'Timeline', defaults: [{ key: 'ArrowLeft', alt: true }, { key: 'ArrowLeft', alt: true, shift: true }] },
  { id: 'nudge-clip-right', label: 'Nudge selected clip right', group: 'Timeline', defaults: [{ key: 'ArrowRight', alt: true }, { key: 'ArrowRight', alt: true, shift: true }] },
  { id: 'playhead-up', label: 'Playhead back 1 second', group: 'Playback', defaults: [{ key: 'ArrowUp' }] },
  { id: 'playhead-down', label: 'Playhead forward 1 second', group: 'Playback', defaults: [{ key: 'ArrowDown' }] },
  { id: 'zoom-in', label: 'Zoom in', group: 'View', allowWhileTyping: true, defaults: [{ key: '=', ctrl: true }, { key: '+', ctrl: true }] },
  { id: 'zoom-out', label: 'Zoom out', group: 'View', allowWhileTyping: true, defaults: [{ key: '-', ctrl: true }] },
  { id: 'zoom-reset', label: 'Zoom 100%', group: 'View', allowWhileTyping: true, defaults: [{ key: '0', ctrl: true }] },
  { id: 'zoom-to-fit', label: 'Zoom to fit', group: 'View', defaults: [{ key: 'z', shift: true }] },
];

const KEY = 'cuetwin_shortcuts_v1';
/** 2: an empty stored list means "unbound", not "use defaults". */
const STORE_VERSION = 2;
const SHORTCUTS_CHANGED = 'cuetwin:shortcuts-changed';

let cache: Record<string, KeyCombo[]> | null = null;
let captureActive = false;
let revision = 0;

const listeners = new Set<() => void>();

function emit() {
  revision += 1;
  listeners.forEach((fn) => fn());
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(SHORTCUTS_CHANGED));
  }
}

export function subscribeShortcuts(listener: () => void): () => void {
  listeners.add(listener);
  if (typeof window !== 'undefined') {
    window.addEventListener(SHORTCUTS_CHANGED, listener);
  }
  return () => {
    listeners.delete(listener);
    if (typeof window !== 'undefined') {
      window.removeEventListener(SHORTCUTS_CHANGED, listener);
    }
  };
}

export function getShortcutRevision(): number {
  return revision;
}

export function shortcutAction(id: ShortcutId): ShortcutAction | undefined {
  return SHORTCUT_ACTIONS.find((action) => action.id === id);
}

export function normalizeCombo(combo: KeyCombo): KeyCombo {
  const key = combo.key.length === 1 ? combo.key.toLowerCase() : combo.key;
  return {
    key,
    ctrl: !!combo.ctrl,
    alt: !!combo.alt,
    shift: !!combo.shift,
  };
}

export function combosEqual(a: KeyCombo, b: KeyCombo): boolean {
  const left = normalizeCombo(a);
  const right = normalizeCombo(b);
  return left.key === right.key && left.ctrl === right.ctrl && left.alt === right.alt && left.shift === right.shift;
}

export function isModifierKey(key: string): boolean {
  return (
    key === 'Control' ||
    key === 'Shift' ||
    key === 'Alt' ||
    key === 'Meta' ||
    key === 'AltGraph' ||
    key === 'OS'
  );
}

type ComboEvent = ShortcutKeyEvent & Pick<KeyboardEvent, 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey'>;

export function comboFromEvent(event: ComboEvent): KeyCombo {
  return normalizeCombo({
    key: shortcutKey(event),
    ctrl: event.ctrlKey || event.metaKey,
    alt: event.altKey,
    shift: event.shiftKey,
  });
}

export function formatKey(key: string): string {
  if (key === ' ') return 'Space';
  if (key === 'ArrowLeft') return 'Left';
  if (key === 'ArrowRight') return 'Right';
  if (key === 'ArrowUp') return 'Up';
  if (key === 'ArrowDown') return 'Down';
  if (key.length === 1) return key.toUpperCase();
  return key;
}

export function formatCombo(combo: KeyCombo): string {
  const parts: string[] = [];
  const n = normalizeCombo(combo);
  if (n.ctrl) parts.push('Ctrl');
  if (n.alt) parts.push('Alt');
  if (n.shift) parts.push('Shift');
  parts.push(formatKey(n.key));
  return parts.join('+');
}

/**
 * Stored bindings. An action with an entry uses exactly that list - an empty
 * list means the user unbound it on purpose; an action with no entry uses its
 * defaults. Version 1 files wrote an empty list when every chord had been
 * taken by another action and still meant "defaults", so those are dropped.
 * A chord that two stored lists share (hand-edited or older data) stays with
 * the first action only - one chord never runs two actions.
 */
function readStored(): Record<string, KeyCombo[]> {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as { version?: number; bindings?: Record<string, KeyCombo[]> };
    const bindings = parsed?.bindings && typeof parsed.bindings === 'object' ? parsed.bindings : {};
    const explicitEmpty = Number(parsed?.version) >= STORE_VERSION;
    const known = new Set<string>(SHORTCUT_ACTIONS.map((a) => a.id));
    const taken: KeyCombo[] = [];
    const out: Record<string, KeyCombo[]> = {};
    for (const [id, combos] of Object.entries(bindings)) {
      if (!Array.isArray(combos) || !known.has(id)) continue;
      const list: KeyCombo[] = [];
      for (const entry of combos) {
        if (!entry || typeof entry.key !== 'string' || !entry.key) continue;
        const combo = normalizeCombo(entry);
        if (isModifierKey(combo.key) || taken.some((t) => combosEqual(t, combo))) continue;
        taken.push(combo);
        list.push(combo);
      }
      if (list.length || (explicitEmpty && combos.length === 0)) out[id] = list;
    }
    return out;
  } catch {
    return {};
  }
}

function persist(next: Record<string, KeyCombo[]>) {
  cache = next;
  try {
    localStorage.setItem(KEY, JSON.stringify({ version: STORE_VERSION, bindings: next }));
  } catch {
    /* private mode */
  }
  emit();
}

function load(): Record<string, KeyCombo[]> {
  if (!cache) cache = readStored();
  return cache;
}

/** Effective bindings for `id` given a stored map. */
function effectiveIn(stored: Record<string, KeyCombo[]>, id: ShortcutId): KeyCombo[] {
  const own = stored[id];
  if (Array.isArray(own)) return own.map(normalizeCombo);
  // Defaults yield to a chord the user gave another action.
  const claimed = Object.entries(stored)
    .filter(([otherId]) => otherId !== id)
    .flatMap(([, combos]) => combos);
  return (shortcutAction(id)?.defaults || [])
    .map(normalizeCombo)
    .filter((combo) => !claimed.some((c) => combosEqual(c, combo)));
}

export function bindingsFor(id: ShortcutId): KeyCombo[] {
  return effectiveIn(load(), id);
}

/** Take `combos` away from every action but `keepId`, defaults included. */
function stripFromOthers(next: Record<string, KeyCombo[]>, keepId: ShortcutId, combos: KeyCombo[]) {
  if (!combos.length) return;
  const before = { ...next };
  for (const action of SHORTCUT_ACTIONS) {
    if (action.id === keepId) continue;
    const current = effectiveIn(before, action.id);
    const kept = current.filter((combo) => !combos.some((c) => combosEqual(c, combo)));
    if (kept.length !== current.length) next[action.id] = kept;
  }
}

export function formatShortcut(id: ShortcutId): string {
  return bindingsFor(id).map(formatCombo).join(' or ');
}

/** Back to the action's defaults - taking them back from any action that had borrowed one. */
export function resetShortcut(id: ShortcutId) {
  const next = { ...load() };
  delete next[id];
  stripFromOthers(next, id, (shortcutAction(id)?.defaults || []).map(normalizeCombo));
  persist(next);
}

export function resetAllShortcuts() {
  persist({});
}

/**
 * Give `id` exactly these chords. Any other action that had one of them -
 * stored or by default - loses it, so a chord is never bound twice. An empty
 * list leaves the action unbound (Default brings its keys back).
 */
export function setShortcutBindings(id: ShortcutId, combos: KeyCombo[]) {
  const cleaned = combos.map(normalizeCombo).filter((combo) => combo.key && !isModifierKey(combo.key));
  const unique: KeyCombo[] = [];
  for (const combo of cleaned) {
    if (!unique.some((item) => combosEqual(item, combo))) unique.push(combo);
  }
  const next = { ...load() };
  stripFromOthers(next, id, unique);
  next[id] = unique;
  persist(next);
}

export function addShortcutBinding(id: ShortcutId, combo: KeyCombo) {
  setShortcutBindings(id, [...bindingsFor(id), combo]);
}

export function removeShortcutBinding(id: ShortcutId, combo: KeyCombo) {
  setShortcutBindings(
    id,
    bindingsFor(id).filter((item) => !combosEqual(item, combo)),
  );
}

export function conflictFor(combo: KeyCombo, ignoreId?: ShortcutId): ShortcutAction | undefined {
  const want = normalizeCombo(combo);
  return SHORTCUT_ACTIONS.find((action) => {
    if (action.id === ignoreId) return false;
    return bindingsFor(action.id).some((item) => combosEqual(item, want));
  });
}

function matchCombo(combo: KeyCombo): ShortcutId | null {
  if (isModifierKey(combo.key) || !combo.key) return null;
  let best: { id: ShortcutId; score: number } | null = null;
  for (const action of SHORTCUT_ACTIONS) {
    for (const bound of bindingsFor(action.id)) {
      if (!combosEqual(bound, combo)) continue;
      const score = (bound.ctrl ? 1 : 0) + (bound.alt ? 1 : 0) + (bound.shift ? 1 : 0);
      if (!best || score > best.score) best = { id: action.id, score };
    }
  }
  return best?.id || null;
}

export function matchShortcut(event: ComboEvent): ShortcutId | null {
  const combo = comboFromEvent(event);
  const hit = matchCombo(combo);
  if (hit) return hit;
  const code = event.code || '';
  if (/^F\d{1,2}$/.test(code) && combo.key !== code) {
    return matchCombo({ ...combo, key: code });
  }
  return null;
}

export function setShortcutCapture(active: boolean) {
  captureActive = active;
}

export function isShortcutCapture(): boolean {
  return captureActive;
}
