/** Keep Ollama pull text readable if a raw TTY chunk still reaches the UI. */
const ANSI_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[()]./g;
const CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;
const BAR_RE = /[\u2580-\u259F\u2500-\u257F\u2800-\u28FF]+/g;
const ORPHAN_CSI_RE = /\[(?:\?[0-9;]*|[0-9;]*)[A-Za-z]/g;

export function cleanPullStatus(message: string): string {
  return String(message || '')
    .replace(ANSI_RE, '')
    .replace(CONTROL_RE, '')
    .replace(BAR_RE, ' ')
    .replace(ORPHAN_CSI_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function pullPercent(message: string): number | null {
  const match = String(message || '').match(/\((\d+)%\)/) || String(message || '').match(/(\d+)\s*%/);
  if (!match) return null;
  const pct = Number(match[1]);
  if (!Number.isFinite(pct)) return null;
  return Math.max(0, Math.min(100, pct));
}
