/**
 * Local capture of the material a CueTwin fine-tune would be trained on.
 *
 * Two things in this app are worth teaching the bundled model: the narration
 * rewrites the user actually approved, and the tool calls that answered a
 * request without failing. Both are written as JSONL on the data root and
 * never leave the machine; `training/cuetwin-rewriter/harvest.py` turns them
 * into reviewable pairs, and nothing here marks anything approved for
 * training - a human does that after reading it.
 *
 * Capture is off until the user turns it on in Settings.
 */
import { loadAISettings } from './config';

export type TrainingKind = 'rewrite' | 'turn';

type ToolCallRecord = { name: string; args: unknown; ok: boolean; error?: string };

function enabled(): boolean {
  try {
    return loadAISettings().trainingCapture === true;
  } catch {
    return false;
  }
}

/** Fire-and-forget: a capture failure must never break the turn it describes. */
function append(kind: TrainingKind, record: Record<string, unknown>): void {
  try {
    const pending = window.cuetwin?.appendTrainingExample?.(kind, { ...record, at: new Date().toISOString(), approved: false });
    if (pending && typeof pending.catch === 'function') pending.catch(() => undefined);
  } catch {
    /* Diagnostics only. */
  }
}

const words = (text: string) => text.trim().split(/\s+/).filter(Boolean).length;

/**
 * A rewrite pair is only a teaching example once the user approved it: the
 * text stored is what they approved, including any edit they made first.
 */
export function recordApprovedRewrite(input: {
  source: string;
  rewrite: string;
  provider: string;
  model: string;
}): void {
  if (!enabled()) return;
  const source = (input.source || '').trim();
  const rewrite = (input.rewrite || '').trim();
  if (!source || !rewrite || source === rewrite) return;
  if (words(source) < 8 || words(rewrite) < 8) return;
  append('rewrite', { source, rewrite, provider: input.provider, model: input.model });
}

/**
 * A turn worth learning from ended without an error and actually called
 * something. Read-only answers and failed calls are recorded as context for
 * review but marked so the harvester can leave them out.
 */
export function recordAgentTurn(input: {
  userText: string;
  toolCalls: ToolCallRecord[];
  diff: string;
  reply: string;
  provider: string;
  model: string;
  scriptMode: boolean;
  error?: string;
}): void {
  if (!enabled()) return;
  const userText = (input.userText || '').trim();
  if (!userText || input.scriptMode) return;
  if (!input.toolCalls.some((call) => call.ok)) return;
  append('turn', {
    provider: input.provider,
    model: input.model,
    userText,
    toolCalls: input.toolCalls.map((call) => ({ name: call.name, args: call.args, ok: call.ok, error: call.error })),
    diff: input.diff,
    reply: input.reply.slice(0, 2000),
    clean: !input.error && input.toolCalls.every((call) => call.ok),
  });
}
