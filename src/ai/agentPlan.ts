/**
 * Parse a CLI agent's JSON envelope and pick the plan that actually does work.
 * Cursor / Claude often echo the prompt's example object first, then a real
 * plan - taking the first `{` used to exit with empty Done.
 */

export type CliPlan = {
  say?: string;
  actions?: Array<{ tool: string; args?: Record<string, unknown> }>;
  done?: boolean;
};

export const LOOKUP_TOOLS = new Set([
  'get_project_status',
  'list_media',
  'list_voices',
  'list_edit_styles',
  'inspect_timeline',
  'view_timeline',
]);

export function didProjectWork(toolsRun: string[], scriptMode = false): boolean {
  if (scriptMode) return toolsRun.includes('propose_script');
  return toolsRun.some((t) => !LOOKUP_TOOLS.has(t));
}

/** A bare "Done." / "Finished" is the agent giving up, not a report. */
export const EMPTY_DONE_SAY_RE = /^(done\.?|finished\.?|ok\.?|all done\.?|complete\.?)$/i;

export function looksLikeEmptyDoneSay(text: string): boolean {
  return EMPTY_DONE_SAY_RE.test(String(text || '').trim());
}

export function isPlaceholderTool(tool: string): boolean {
  return !tool || /<|>|tool name|^example$/i.test(tool);
}

export function realPlanActions(plan: CliPlan | null | undefined): Array<{ tool: string; args?: Record<string, unknown> }> {
  if (!plan || !Array.isArray(plan.actions)) return [];
  return plan.actions.filter((a) => a?.tool && !isPlaceholderTool(a.tool));
}

function collectJsonObjects(source: string): unknown[] {
  const out: unknown[] = [];
  let depth = 0;
  let start = -1;
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    if (ch === '{') {
      if (depth === 0) start = i;
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0 && start >= 0) {
        try {
          out.push(JSON.parse(source.slice(start, i + 1)));
        } catch {
          /* keep scanning */
        }
        start = -1;
      }
    }
  }
  return out;
}

function isPlanShape(value: unknown): value is CliPlan {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const o = value as Record<string, unknown>;
  return 'say' in o || 'actions' in o || 'done' in o || 'tool' in o;
}

function asPlan(value: unknown): CliPlan | null {
  if (!isPlanShape(value)) return null;
  const o = value as Record<string, unknown>;
  if (typeof o.tool === 'string' && !Array.isArray(o.actions)) {
    return {
      say: typeof o.say === 'string' ? o.say : undefined,
      actions: [{ tool: o.tool, args: (o.args as Record<string, unknown>) || undefined }],
      done: o.done === false ? false : true,
    };
  }
  return {
    say: typeof o.say === 'string' ? o.say : undefined,
    actions: Array.isArray(o.actions) ? (o.actions as CliPlan['actions']) : [],
    done: o.done === false ? false : o.done === true ? true : undefined,
  };
}

function scorePlan(plan: CliPlan): number {
  const real = realPlanActions(plan);
  const edit = real.filter((a) => !LOOKUP_TOOLS.has(a.tool));
  let score = 0;
  if (edit.length) score += 100 + edit.length * 10;
  else if (real.length) score += 20 + real.length;
  if (plan.say && !/what you tell the user/i.test(plan.say) && !looksLikeEmptyDoneSay(plan.say)) {
    score += 2;
  }
  if (plan.done === false && real.length) score += 5;
  return score;
}

/** Parse stdout and prefer a plan with real tool calls over the prompt example. */
export function extractAgentPlan(text: string): CliPlan | null {
  if (!text) return null;
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const sources = fenced ? [fenced[1], text] : [text];
  const plans: CliPlan[] = [];
  for (const source of sources) {
    for (const obj of collectJsonObjects(source)) {
      const plan = asPlan(obj);
      if (plan) plans.push(plan);
    }
  }
  if (!plans.length) return null;
  plans.sort((a, b) => scorePlan(b) - scorePlan(a));
  const best = plans[0];
  if (scorePlan(best) <= 0 && !realPlanActions(best).length && looksLikeEmptyDoneSay(best.say || '')) {
    return best;
  }
  return best;
}

export function asArgObject(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw as Record<string, unknown>;
  const s = String(raw ?? '').trim();
  if (!s) return {};
  try {
    const parsed = JSON.parse(s);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    if (typeof parsed === 'string') return asArgObject(parsed);
  } catch {
    /* ignore */
  }
  return {};
}

export function normalizeToolArgs(raw: unknown): string {
  return JSON.stringify(asArgObject(raw));
}

export function toolCallSucceeded(name: string, result: string): boolean {
  if (LOOKUP_TOOLS.has(name)) return false;
  try {
    const r = JSON.parse(result) as { ok?: boolean; cancelled?: boolean; refused?: boolean };
    if (r && typeof r === 'object') {
      if (r.ok === false || r.cancelled || r.refused) return false;
      if (r.ok === true) return true;
    }
  } catch {
    /* prose from a mutation tool */
  }
  return true;
}

function allowedTool(name: string, allow?: Set<string>): boolean {
  if (isPlaceholderTool(name) || !/^[a-z][a-z0-9_]{2,}$/i.test(name)) return false;
  return allow ? allow.has(name) : true;
}

/** Local models often write tool JSON in the text instead of native tool_calls. */
export function extractEmbeddedToolCalls(
  text: string,
  allow?: Set<string>,
): Array<{ name: string; args: Record<string, unknown> }> {
  const out: Array<{ name: string; args: Record<string, unknown> }> = [];
  const seen = new Set<string>();
  const push = (name: string, args: Record<string, unknown>) => {
    const n = String(name || '').trim();
    if (!allowedTool(n, allow)) return;
    const key = `${n}:${JSON.stringify(args)}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ name: n, args });
  };

  for (const action of realPlanActions(extractAgentPlan(text))) {
    push(action.tool, action.args || {});
  }
  if (out.length) return out;

  for (const m of String(text || '').matchAll(/<tool_call>\s*([\s\S]*?)<\/tool_call>/gi)) {
    const body = m[1].trim();
    try {
      const obj = JSON.parse(body) as Record<string, unknown>;
      if (typeof obj.name === 'string') {
        push(obj.name, asArgObject(obj.arguments ?? obj.args ?? {}));
        continue;
      }
    } catch {
      /* name\n{args} */
    }
    const lines = body.split('\n').map((l) => l.trim()).filter(Boolean);
    if (lines[0]) {
      let args: Record<string, unknown> = {};
      try {
        args = asArgObject(lines.slice(1).join('\n') || '{}');
      } catch {
        args = {};
      }
      push(lines[0], args);
    }
  }

  for (const obj of collectJsonObjects(String(text || ''))) {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) continue;
    const o = obj as Record<string, unknown>;
    if (o.function && typeof o.function === 'object') {
      const fn = o.function as Record<string, unknown>;
      push(String(fn.name || ''), asArgObject(fn.arguments ?? fn.args ?? {}));
      continue;
    }
    const name = String(o.name || o.tool || '');
    if (name) push(name, asArgObject(o.arguments ?? o.args ?? {}));
  }

  return out;
}
