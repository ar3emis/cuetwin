import { shortcutKey, type ShortcutKeyEvent } from './keyboard';

export type NativeKeyPayload = {
  type?: string;
  key?: string;
  code?: string;
  keyCode?: number;
  repeat?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  metaKey?: boolean;
  isKeypad?: boolean;
};

let lastSig = '';
let lastAt = 0;

export function shortcutStrokeId(event: ShortcutKeyEvent & {
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  repeat?: boolean;
}): string {
  return [
    shortcutKey(event),
    event.code || '',
    event.ctrlKey || event.metaKey ? '1' : '0',
    event.altKey ? '1' : '0',
    event.shiftKey ? '1' : '0',
    event.repeat ? 'r' : '',
  ].join('|');
}

/** Drop the duplicate Chromium event that follows Electron `before-input-event`. */
export function takeShortcutStroke(
  event: Parameters<typeof shortcutStrokeId>[0],
  windowMs = 80,
): boolean {
  const sig = shortcutStrokeId(event);
  const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
  if (sig && sig === lastSig && now - lastAt < windowMs) return false;
  lastSig = sig;
  lastAt = now;
  return true;
}

export function nativeToKeyboardEvent(payload: NativeKeyPayload): KeyboardEvent {
  const keyCode = Number(payload.keyCode) || 0;
  const event = new KeyboardEvent('keydown', {
    key: payload.key || '',
    code: payload.code || '',
    ctrlKey: !!payload.ctrlKey,
    altKey: !!payload.altKey,
    shiftKey: !!payload.shiftKey,
    metaKey: !!payload.metaKey,
    repeat: !!payload.repeat,
    bubbles: true,
    cancelable: true,
  });
  try {
    Object.defineProperty(event, 'keyCode', { get: () => keyCode });
    Object.defineProperty(event, 'which', { get: () => keyCode });
  } catch {
    /* readonly in some environments */
  }
  return event;
}
