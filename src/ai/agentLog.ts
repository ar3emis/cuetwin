/**
 * One JSONL line per agent turn, written by the main process.
 *
 * When a local model does the wrong thing the question is always the same:
 * what did it actually see and what did it actually call? The chat transcript
 * shows neither, so every turn records the provider, the token budget, each
 * tool call with its outcome, and the timeline diff. "Copy last turn log"
 * puts that line on the clipboard so it can be pasted into a bug report.
 */
import { toast } from '../ui/toast';

export type AgentTurnRecord = {
  at: string;
  provider: string;
  model: string;
  numCtx?: number;
  promptTokensEst: number;
  promptTokensReal?: number;
  rounds: number;
  toolCalls: Array<{ name: string; args: unknown; ok: boolean; error?: string }>;
  diff: string;
  durationMs: number;
  error?: string;
  replyPreview: string;
};

// The preload exposes these two IPC calls; they stay optional here because the
// renderer must keep working against an older main process that lacks them.
type AgentLogBridge = Partial<Pick<NonNullable<Window['cuetwin']>, 'appendAgentLog' | 'readLastAgentLog'>>;

function bridge(): AgentLogBridge | undefined {
  if (typeof window === 'undefined') return undefined;
  return window.cuetwin;
}

/** Fire-and-forget. Logging is diagnostics; it must never break the turn it describes. */
export function logAgentTurn(record: AgentTurnRecord): void {
  try {
    const pending = bridge()?.appendAgentLog?.(record);
    if (pending && typeof pending.catch === 'function') {
      pending.catch((err: unknown) => {
        console.warn('[agent-log] append failed', err);
      });
    }
  } catch (err) {
    console.warn('[agent-log] append failed', err);
  }
}

/** Copies the most recent turn's JSONL line to the clipboard and says so. */
export async function copyLastTurnLog(): Promise<void> {
  const read = bridge()?.readLastAgentLog;
  if (!read) {
    toast('Agent log is not available in this build.', 'error');
    return;
  }
  let line = '';
  try {
    line = String((await read()) || '').trim();
  } catch (err) {
    toast(`Could not read the agent log: ${err instanceof Error ? err.message : String(err)}`, 'error');
    return;
  }
  if (!line) {
    toast('No agent turn has been logged yet.', 'info');
    return;
  }
  const clipboard = typeof navigator !== 'undefined' ? navigator.clipboard : undefined;
  if (!clipboard?.writeText) {
    toast('Clipboard is not available here.', 'error');
    return;
  }
  try {
    await clipboard.writeText(line);
  } catch (err) {
    toast(`Could not copy the log: ${err instanceof Error ? err.message : String(err)}`, 'error');
    return;
  }
  toast('Copied the last agent turn log.', 'success');
}
