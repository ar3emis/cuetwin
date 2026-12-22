/** Remappers (Razer Synapse keypads, extra F-keys) often omit a logical `key`. */
export type ShortcutKeyEvent = Pick<KeyboardEvent, 'key' | 'code'> & {
  keyCode?: number;
  which?: number;
};

const NUMPAD_OPS: Record<string, string> = {
  NumpadAdd: '+',
  NumpadSubtract: '-',
  NumpadEnter: 'Enter',
  NumpadDecimal: '.',
  NumpadDivide: '/',
  NumpadMultiply: '*',
  NumpadEqual: '=',
};

const KEY_CODE_MAP: Record<number, string> = {
  8: 'Backspace',
  9: 'Tab',
  13: 'Enter',
  27: 'Escape',
  32: ' ',
  33: 'PageUp',
  34: 'PageDown',
  35: 'End',
  36: 'Home',
  37: 'ArrowLeft',
  38: 'ArrowUp',
  39: 'ArrowRight',
  40: 'ArrowDown',
  45: 'Insert',
  46: 'Delete',
  106: '*',
  107: '+',
  109: '-',
  110: '.',
  111: '/',
  186: ';',
  187: '=',
  188: ',',
  189: '-',
  190: '.',
  191: '/',
  192: '`',
  219: '[',
  220: '\\',
  221: ']',
  222: "'",
};

function fromKeyCode(kc: number): string {
  if (kc >= 65 && kc <= 90) return String.fromCharCode(kc + 32);
  if (kc >= 48 && kc <= 57) return String.fromCharCode(kc);
  if (kc >= 96 && kc <= 105) return String(kc - 96);
  if (kc >= 112 && kc <= 135) return `F${kc - 111}`;
  return KEY_CODE_MAP[kc] || '';
}

function fromCode(code: string): string {
  if (!code || code === 'Unidentified') return '';
  if (code === 'Space') return ' ';
  if (/^Key[A-Z]$/.test(code)) return code.slice(3).toLowerCase();
  if (/^(Digit|Numpad)[0-9]$/.test(code)) return code.slice(-1);
  if (/^F\d{1,2}$/.test(code)) return code;
  return NUMPAD_OPS[code] || '';
}

function usableKey(key: string | undefined): boolean {
  return !!key && key !== 'Unidentified' && key !== 'Dead';
}

export function shortcutKey(event: ShortcutKeyEvent): string {
  const key = event.key;
  if (key === 'Spacebar' || key === 'Space') return ' ';
  if (usableKey(key)) return key as string;
  const byCode = fromCode(event.code || '');
  if (byCode) return byCode;
  const byVk = fromKeyCode(Number(event.keyCode || event.which) || 0);
  if (byVk) return byVk;
  return event.code && event.code !== 'Unidentified' ? event.code : '';
}

export function isTextEntry(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable || target.closest('textarea, select, [contenteditable="true"], [role="textbox"]')) return true;
  const input = target.closest('input');
  return !!input && !['range', 'checkbox', 'radio', 'button', 'submit', 'reset', 'image', 'color', 'file'].includes(input.type);
}
