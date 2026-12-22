/**
 * Explicit pauses in a voice script, written as `[P 0.5]` (seconds).
 *
 * The script stays plain text so it saves, regenerates and travels through
 * chat unchanged; the editor shows each token as a draggable chip, and the
 * voice server turns it into exactly that much silence (script_pauses.py).
 */

export const PAUSE_PRESETS = [0.5, 1, 1.5, 2] as const;
export const PAUSE_MIN = 0.1;
export const PAUSE_MAX = 10;

/** Same grammar as voice-runtime/backend/script_pauses.py. */
export const PAUSE_TOKEN_SOURCE = String.raw`\[\s*[Pp]\s+(\d+(?:\.\d+)?)\s*\]`;

export type ScriptPart = { kind: 'text'; text: string } | { kind: 'pause'; seconds: number };

export function clampPause(seconds: number): number {
  if (!Number.isFinite(seconds)) return PAUSE_PRESETS[0];
  return Math.min(PAUSE_MAX, Math.max(PAUSE_MIN, Math.round(seconds * 10) / 10));
}

/** `[P 0.5]`, `[P 1]`, `[P 1.5]` - one decimal at most, no trailing zero. */
export function formatPause(seconds: number): string {
  return `[P ${String(clampPause(seconds))}]`;
}

export function parseScript(text: string): ScriptPart[] {
  const parts: ScriptPart[] = [];
  const re = new RegExp(PAUSE_TOKEN_SOURCE, 'g');
  let pos = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    if (m.index > pos) parts.push({ kind: 'text', text: text.slice(pos, m.index) });
    parts.push({ kind: 'pause', seconds: clampPause(Number(m[1])) });
    pos = m.index + m[0].length;
  }
  if (pos < text.length) parts.push({ kind: 'text', text: text.slice(pos) });
  return parts;
}

export function hasPauseToken(text: string): boolean {
  return new RegExp(PAUSE_TOKEN_SOURCE).test(text);
}

/**
 * Put a pause token at `offset` in `text`, with a space on each side unless
 * one is already there. Returns the new text and the offset just after it.
 */
export function insertPauseAt(text: string, offset: number, seconds: number): { text: string; caret: number } {
  const at = Math.max(0, Math.min(text.length, offset));
  const before = text.slice(0, at);
  const after = text.slice(at);
  const lead = before && !/\s$/.test(before) ? ' ' : '';
  const trail = after && !/^\s/.test(after) ? ' ' : '';
  const token = formatPause(seconds);
  const inserted = `${lead}${token}${trail}`;
  return { text: before + inserted + after, caret: before.length + lead.length + token.length + trail.length };
}
