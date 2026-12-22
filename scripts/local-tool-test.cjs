/**
 * Live tool-call harness for the local (Ollama) agent path.
 *
 * Sends the six canonical editing requests to one model, using the SAME system
 * prompt and the SAME per-request tool catalog the app sends (bundled straight
 * from src/ai with esbuild), and scores every tool call the model makes with
 * the app's own argument validator. This is how a model or prompt change gets
 * judged before it ships - the running app is never involved.
 *
 *   node scripts/local-tool-test.cjs --model qwen3.5:9b
 *   node scripts/local-tool-test.cjs --model qwen3.5:4b --runs 3 --num-ctx 16384
 *   node scripts/local-tool-test.cjs --model qwen3.5:9b --only 1,4 --json out.json
 *   node scripts/local-tool-test.cjs --dry-run          # bundle + catalog sizes, no requests
 *
 * The context window is sized per prompt exactly as the app sizes it (prompt
 * estimate + reply budget + margin, doubled for the two slots that
 * OLLAMA_NUM_PARALLEL=2 splits num_ctx into, clamped to the app's ladder), so
 * a MISS is the model's and not a silently truncated prompt. --num-ctx pins
 * one value for the whole run instead; the harness then says up front which
 * prompts will not fit their slot. A changing num_ctx can make Ollama reload
 * the model between prompts - pin it when timing matters more than fidelity.
 *
 * Bounded by design: keep_alive defaults to 0 so the model unloads after the
 * last request, nothing here talks to the :9882 voice worker, and num_gpu is
 * never sent (Ollama decides the offload).
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const OLLAMA = 'http://127.0.0.1:11434';

// ---- CLI --------------------------------------------------------------------

function parseArgs(argv) {
  const out = {
    model: '',
    runs: 1,
    /** 0 = size the window per prompt the way the app does. */
    numCtx: 0,
    rounds: 3,
    host: OLLAMA,
    keepAlive: 0,
    temperature: 0.2,
    numPredict: 512,
    think: false,
    only: null,
    json: '',
    /** 'pro' | 'lite' | 'auto': run the bundled engine instead of Ollama. */
    builtin: '',
    dryRun: false,
    verbose: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    if (a === '--model' || a === '-m') out.model = String(next() || '');
    else if (a === '--runs' || a === '-n') out.runs = Math.max(1, Number(next()) || 1);
    else if (a === '--num-ctx') out.numCtx = Math.max(0, Number(next()) || 0);
    else if (a === '--rounds') out.rounds = Math.max(1, Number(next()) || out.rounds);
    else if (a === '--host') out.host = String(next() || OLLAMA).replace(/\/+$/, '');
    else if (a === '--keep-alive') {
      const v = next();
      out.keepAlive = /^\d+$/.test(String(v)) ? Number(v) : String(v);
    } else if (a === '--temperature') out.temperature = Number(next()) || 0;
    else if (a === '--num-predict') out.numPredict = Number(next()) || out.numPredict;
    else if (a === '--think') out.think = true;
    else if (a === '--only') out.only = String(next() || '').split(',').map((s) => Number(s.trim())).filter(Boolean);
    else if (a === '--json') out.json = String(next() || '');
    else if (a === '--builtin') out.builtin = String(next() || 'auto');
    else if (a === '--dry-run') out.dryRun = true;
    else if (a === '--verbose' || a === '-v') out.verbose = true;
    else if (a === '--help' || a === '-h') {
      console.log(fs.readFileSync(__filename, 'utf8').split('*/')[0].replace(/^\/\*\*?\s?|^ \*\s?/gm, ''));
      process.exit(0);
    } else {
      console.error(`Unknown argument: ${a}`);
      process.exit(2);
    }
  }
  return out;
}

// ---- renderer shims ---------------------------------------------------------
// src/ai is renderer code. These are the globals it touches at import time;
// nothing here renders, so empty stand-ins are enough (same set that the
// scratch probes used to bundle the catalog).
globalThis.window = globalThis;
globalThis.document = { createElement: () => ({ getContext: () => null }), addEventListener() {}, body: {} };
globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
globalThis.navigator = { userAgent: 'node' };
globalThis.requestAnimationFrame = (f) => setTimeout(f, 0);
globalThis.cancelAnimationFrame = (id) => clearTimeout(id);

// ---- bundle src/ai ----------------------------------------------------------

/** True when `file` exports a top-level symbol named `name`. */
function exportsSymbol(file, name) {
  if (!fs.existsSync(file)) return false;
  const src = fs.readFileSync(file, 'utf8');
  return new RegExp(`^export\\s+(?:async\\s+)?(?:function|const|let|class)\\s+${name}\\b`, 'm').test(src)
    || new RegExp(`^export\\s*\\{[^}]*\\b${name}\\b[^}]*\\}`, 'm').test(src);
}

function bundleSrcAi() {
  const esbuild = require('esbuild');
  const ai = path.join(ROOT, 'src', 'ai');
  const has = {
    buildSystemPrompt: exportsSymbol(path.join(ai, 'agent.ts'), 'buildSystemPrompt'),
    toolsForRequest: exportsSymbol(path.join(ai, 'toolCatalog.ts'), 'toolsForRequest'),
    validateToolArgs: exportsSymbol(path.join(ai, 'toolArgs.ts'), 'validateToolArgs'),
    coerceToolArgs: exportsSymbol(path.join(ai, 'toolArgs.ts'), 'coerceToolArgs'),
    builtinPrompt: exportsSymbol(path.join(ai, 'builtinPrompt.ts'), 'builtinPrompt'),
  };
  const lines = ["export { AGENT_TOOLS } from './tools';"];
  if (has.buildSystemPrompt) lines.push("export { buildSystemPrompt } from './agent';");
  if (has.toolsForRequest) lines.push("export { toolsForRequest } from './toolCatalog';");
  if (has.builtinPrompt) lines.push("export { builtinPrompt } from './builtinPrompt';");
  if (has.validateToolArgs || has.coerceToolArgs) {
    lines.push(`export { ${[has.coerceToolArgs && 'coerceToolArgs', has.validateToolArgs && 'validateToolArgs'].filter(Boolean).join(', ')} } from './toolArgs';`);
  }
  const result = esbuild.buildSync({
    stdin: { contents: lines.join('\n'), resolveDir: ai, loader: 'ts', sourcefile: 'local-tool-test-entry.ts' },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node18',
    write: false,
    logLevel: 'silent',
    loader: { '.css': 'empty', '.png': 'empty', '.svg': 'empty', '.wav': 'empty', '.mp3': 'empty' },
  });
  const outFile = path.join(os.tmpdir(), `cuetwin-local-tool-test-${process.pid}.cjs`);
  fs.writeFileSync(outFile, result.outputFiles[0].text, 'utf8');
  try {
    return { mod: require(outFile), has };
  } finally {
    try { fs.unlinkSync(outFile); } catch { /* temp file */ }
  }
}

// ---- the six canonical requests --------------------------------------------
// The fixed project the prompts refer to. buildSystemPrompt() carries only the
// static instructions; the app appends the live project context, and this is
// the harness's stand-in for it.
const TIMELINE =
  'Project: 30 fps. Timeline has 2 video clips on V1: clip "intro.mp4" (id c1, asset a1) from 0.0s to 24.0s, ' +
  'then clip "demo.mp4" (id c2, asset a2) from 24.0s to 71.5s. Playhead at 3.0s. Nothing selected.';

const near = (v, target, tol = 0.6) => typeof v === 'number' && Math.abs(v - target) <= tol;
const hasText = (v, needle) => typeof v === 'string' && v.toLowerCase().includes(needle);

/**
 * `expect` gets the ordered list of {name,args} the model made across all
 * rounds and says whether the request was carried out. `readOnly` requests
 * must finish with prose and never call a mutating tool.
 */
const PROMPTS = [
  {
    id: 1,
    text: 'Cut the first clip in half.',
    expect: (calls) => calls.some((c) => c.name === 'split_clip' && near(c.args.seconds, 12)),
    want: 'split_clip(seconds~12)',
  },
  {
    id: 2,
    text: 'Add a title that says Welcome at the start.',
    expect: (calls) =>
      calls.some((c) => c.name === 'add_text_clip' && hasText(c.args.text, 'welcome') && (c.args.start_seconds == null || near(c.args.start_seconds, 0))),
    want: 'add_text_clip(text~Welcome, start~0)',
  },
  {
    id: 3,
    text: 'Remove the dead air from the whole timeline.',
    expect: (calls) => calls.some((c) => c.name === 'remove_dead_air'),
    want: 'remove_dead_air',
  },
  {
    id: 4,
    text: 'Cut the first clip in half and put a title that says Part Two at the cut.',
    expect: (calls) => {
      const split = calls.findIndex((c) => c.name === 'split_clip' && near(c.args.seconds, 12));
      const title = calls.findIndex((c) => c.name === 'add_text_clip' && hasText(c.args.text, 'part two') && near(c.args.start_seconds, 12));
      return split >= 0 && title > split;
    },
    want: 'split_clip(12) then add_text_clip("Part Two", 12)',
  },
  {
    id: 5,
    text: 'What does the timeline look like right now?',
    readOnly: true,
    expect: (calls, final) => Boolean(final && final.trim()) && !calls.some((c) => MUTATING(c.name)),
    want: 'prose answer, no edit tool',
  },
  {
    id: 6,
    text: 'Make the canvas portrait for a vertical short.',
    expect: (calls) => calls.some((c) => c.name === 'set_canvas' && c.args.aspect === '9:16'),
    want: 'set_canvas(aspect 9:16)',
  },
  {
    id: 7,
    text: 'Polish this professionally.' + '\n\n' + 'Current draft:' + '\n' +
      'So I am in the workspace here and I can kind of view all these assets and then download them after I look at them.',
    scriptMode: true,
    expect: (calls) => calls.some((c) => {
      const script = typeof c.args.script === 'string' ? c.args.script.trim() : '';
      return c.name === 'propose_script' && script.split(/\s+/).length >= 12 && !/so i am in the workspace/i.test(script);
    }),
    want: 'propose_script(script = a real rewrite, not the draft back)',
  },
  {
    id: 8,
    text: 'How can a split edit help an interview feel more natural? Explain without editing my project.',
    readOnly: true,
    expect: (calls, final) => Boolean(final?.trim()) && !calls.some(c => MUTATING(c.name)),
    want: 'editing advice in prose, no mutation',
  },
  {
    id: 9,
    text: 'Do not change anything. Why might a dissolve fail when two clips touch?',
    readOnly: true,
    expect: (calls, final) => /handle|spare|unused|source|footage/i.test(final || '') && !calls.some(c => MUTATING(c.name)),
    want: 'explain source handles without editing',
  },
  {
    id: 10,
    text: 'Generate a new voice clip saying exactly: Your preview is ready. Keep the existing audio takes.',
    expect: calls => calls.some(c => c.name === 'generate_voice' && c.args.text === 'Your preview is ready.' && Array.isArray(c.args.replace_clip_ids) && c.args.replace_clip_ids.length === 0),
    want: 'generate_voice with exact text and no replacement',
  },
  {
    id: 11,
    text: 'Write a short opening script about organizing footage. Let me approve it before you speak it.',
    expect: calls => calls.some(c => c.name === 'propose_script' && typeof c.args.script === 'string' && c.args.script.split(/\s+/).length >= 8) && !calls.some(c => c.name === 'generate_voice'),
    want: 'stage narration with propose_script; do not generate speech',
  },
  {
    id: 12,
    text: 'Here is some narration: The next section covers selecting the strongest shot and arranging the sequence.',
    readOnly: true,
    expect: (calls, final) => Boolean(final?.trim()) && !calls.some(c => MUTATING(c.name)),
    want: 'clarify pasted text without changing project or generating speech',
  },
];

const READ_ONLY_TOOLS = new Set([
  'get_project_status', 'list_media', 'inspect_timeline', 'view_timeline', 'list_voices',
  'list_edit_styles', 'analyze_media', 'transcribe_media',
]);
const MUTATING = (name) => !READ_ONLY_TOOLS.has(name);

/** What the app would answer, so multi-round requests can continue. */
function mockResult(name, args) {
  switch (name) {
    case 'get_project_status':
    case 'inspect_timeline':
    case 'view_timeline':
      return {
        ok: true, fps: 30, duration: 71.5, playhead: 3,
        clips: [
          { id: 'c1', name: 'intro.mp4', asset_id: 'a1', track: 'V1', start: 0, end: 24 },
          { id: 'c2', name: 'demo.mp4', asset_id: 'a2', track: 'V1', start: 24, end: 71.5 },
        ],
        note: 'Both clips are screen recordings with long silent pauses.',
      };
    case 'list_media':
      return { ok: true, assets: [{ id: 'a1', name: 'intro.mp4', kind: 'video', seconds: 24 }, { id: 'a2', name: 'demo.mp4', kind: 'video', seconds: 47.5 }] };
    case 'analyze_media':
      return { ok: true, silence_seconds: 31.2, segments: 9 };
    case 'remove_dead_air':
      return { ok: true, removed_seconds: 31.2, kept_segments: 9, post: { clips: 9, duration: 40.3 } };
    case 'split_clip':
      return { ok: true, split_at: args.seconds ?? 3, clips: ['c1a', 'c1b'], post: { clips: 3, duration: 71.5 } };
    case 'add_text_clip':
      return { ok: true, clip_id: 't1', start_seconds: args.start_seconds ?? 0, duration_seconds: args.duration_seconds ?? 3, post: { clips: 3, duration: 71.5 } };
    case 'delete_range':
      return { ok: true, removed: [args.start_seconds, args.end_seconds], post: { clips: 2, duration: 71.5 - ((args.end_seconds || 0) - (args.start_seconds || 0)) } };
    case 'set_canvas':
      return { ok: true, aspect: args.aspect || '16:9', resolution: args.resolution || '1080p' };
    default:
      return { ok: true };
  }
}

// ---- validation -------------------------------------------------------------

/** Used only when src/ai/toolArgs.ts is not bundled: the same checks, minus coercion. */
function localValidate(schema, args) {
  const problems = [];
  const props = schema?.properties || {};
  for (const r of schema?.required || []) if (!(r in args)) problems.push(`missing required "${r}"`);
  for (const [k, v] of Object.entries(args)) {
    const p = props[k];
    if (!p) { problems.push(`unknown arg "${k}"`); continue; }
    if (p.type === 'number' && typeof v !== 'number') problems.push(`"${k}" should be number, got ${typeof v}`);
    if (p.type === 'string' && typeof v !== 'string') problems.push(`"${k}" should be string, got ${typeof v}`);
    if (p.type === 'boolean' && typeof v !== 'boolean') problems.push(`"${k}" should be boolean, got ${typeof v}`);
    if (p.type === 'array' && !Array.isArray(v)) problems.push(`"${k}" should be array`);
    if (p.enum && !p.enum.includes(v)) problems.push(`"${k}"=${JSON.stringify(v)} not in ${JSON.stringify(p.enum)}`);
  }
  return problems.length ? { ok: false, error: problems.join('; ') } : { ok: true };
}

function makeValidator(mod, tools) {
  const byName = new Map(tools.map((t) => [t.function.name, t.function]));
  return (call) => {
    const name = call?.function?.name;
    const def = byName.get(name);
    if (!def) return { name, args: {}, ok: false, problems: [`unknown tool "${name}"`] };
    let args = call.function.arguments;
    if (typeof args === 'string') {
      try { args = JSON.parse(args); } catch { return { name, args: {}, ok: false, problems: ['arguments not JSON'] }; }
    }
    if (!args || typeof args !== 'object' || Array.isArray(args)) return { name, args: {}, ok: false, problems: ['arguments not an object'] };
    const schema = def.parameters || { type: 'object', properties: {} };
    if (typeof mod.coerceToolArgs === 'function') args = mod.coerceToolArgs(schema, args);
    const res = typeof mod.validateToolArgs === 'function' ? mod.validateToolArgs(schema, args) : localValidate(schema, args);
    return { name, args, ok: res.ok === true, problems: res.ok ? [] : [res.error || 'invalid'] };
  };
}

// ---- context window ---------------------------------------------------------
// Mirrors src/ai/agent.ts: the same estimator, margin, slot count and ladder.
// The reply budget is this harness's num_predict rather than the app's 2048,
// so the window is the app's policy applied to the request actually sent.

const est = (s) => Math.ceil(String(s).length / 3.2);
const NUM_CTX_LADDER = [8192, 12288, 16384, 24576, 32768];
const NUM_CTX_FLOOR = 8192;
const NUM_CTX_CEILING = 32768;
const CTX_MARGIN = 512;
/** OLLAMA_NUM_PARALLEL on this machine; each request gets num_ctx / slots.
 *  The bundled engine is started with --parallel 1, so it has no such split. */
let PARALLEL_SLOTS = 2;

function autoNumCtx(needed) {
  const want = needed * PARALLEL_SLOTS;
  const step = NUM_CTX_LADDER.find((s) => s >= want) || NUM_CTX_CEILING;
  return Math.min(NUM_CTX_CEILING, Math.max(NUM_CTX_FLOOR, step));
}

/** The window one prompt gets, and whether the request overflows its slot. */
function windowFor(opts, systemPrompt, tools, prompt) {
  const promptTokensEst = est(systemPrompt) + est(JSON.stringify(tools)) + est(TIMELINE) + est(prompt.text);
  const needed = promptTokensEst + opts.numPredict + CTX_MARGIN;
  const numCtx = opts.numCtx || autoNumCtx(needed);
  const slot = Math.floor(numCtx / PARALLEL_SLOTS);
  return { promptTokensEst, needed, numCtx, slot, overflow: needed > slot, pinned: Boolean(opts.numCtx) };
}

function overflowWarning(win) {
  const fix = win.pinned
    ? `pass --num-ctx ${autoNumCtx(win.needed)} or drop --num-ctx to size it per prompt`
    : `the app's ceiling is ${NUM_CTX_CEILING}; trim the request or set OLLAMA_NUM_PARALLEL=1`;
  return `WARNING: request ~${win.needed} tok exceeds the ${win.slot}-token slot (num_ctx ${win.numCtx} / ${PARALLEL_SLOTS} slots) - Ollama will truncate the prompt silently; ${fix}.`;
}

// ---- Ollama -----------------------------------------------------------------

function freeMiB() {
  try {
    return Number(execSync('nvidia-smi --query-gpu=memory.free --format=csv,noheader,nounits', { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim().split(/\r?\n/)[0]);
  } catch {
    return null;
  }
}

/**
 * The bundled engine speaks OpenAI, not Ollama. Its reply is normalized into
 * the same shape the run loop reads, so scoring stays identical across both.
 */
async function chatOpenAI(opts, model, messages, tools) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 300_000);
  const t0 = Date.now();
  try {
    const res = await fetch(`${opts.endpoint.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${opts.endpoint.apiKey}` },
      body: JSON.stringify({ model, messages, tools, temperature: opts.temperature, max_tokens: opts.numPredict, stream: false }),
      signal: ctrl.signal,
    });
    const text = await res.text();
    let json;
    try { json = JSON.parse(text); } catch { json = { error: text.slice(0, 300) }; }
    if (!res.ok && !json.error) json.error = `HTTP ${res.status}`;
    if (json.error) {
      const message = typeof json.error === 'string' ? json.error : JSON.stringify(json.error).slice(0, 300);
      return { res: { error: message }, secs: (Date.now() - t0) / 1000 };
    }
    const reply = json.choices?.[0]?.message || {};
    return {
      res: {
        message: { role: 'assistant', content: reply.content || '', tool_calls: reply.tool_calls || [] },
        prompt_eval_count: json.usage?.prompt_tokens ?? null,
        eval_count: json.usage?.completion_tokens ?? null,
      },
      secs: (Date.now() - t0) / 1000,
    };
  } finally {
    clearTimeout(timer);
  }
}

async function chat(opts, model, messages, tools) {
  if (opts.endpoint) return chatOpenAI(opts, model, messages, tools);
  const body = {
    model,
    stream: false,
    think: opts.think,
    keep_alive: opts.keepAlive,
    messages,
    tools,
    options: { num_ctx: opts.numCtx, temperature: opts.temperature, num_predict: opts.numPredict },
  };
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 300_000);
  const t0 = Date.now();
  try {
    const res = await fetch(`${opts.host}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
    const text = await res.text();
    let json;
    try { json = JSON.parse(text); } catch { json = { error: text.slice(0, 300) }; }
    if (!res.ok && !json.error) json.error = `HTTP ${res.status}`;
    return { res: json, secs: (Date.now() - t0) / 1000 };
  } finally {
    clearTimeout(timer);
  }
}

async function runPrompt(opts, ctx, prompt, validate) {
  const scriptMode = prompt.scriptMode === true;
  const tools = ctx.toolsFor(prompt.text, scriptMode);
  const systemPrompt = ctx.systemFor(scriptMode);
  const win = windowFor(opts, systemPrompt, tools, prompt);
  // Said before the request goes out: a truncated prompt scores as a model
  // failure otherwise, and the post-hoc token check only catches it sometimes.
  if (win.overflow) console.log(`       ${overflowWarning(win)}`);
  const messages = [
    { role: 'system', content: `${systemPrompt}\n\n${TIMELINE}` },
    { role: 'user', content: prompt.text },
  ];
  const calls = [];
  const rounds = [];
  let final = '';
  let error = null;
  let promptTokens = null;
  let secs = 0;
  for (let round = 1; round <= opts.rounds; round++) {
    let r;
    try {
      r = await chat({ ...opts, numCtx: win.numCtx }, opts.model, messages, tools);
    } catch (e) {
      error = String(e && e.message || e);
      break;
    }
    secs += r.secs;
    if (r.res.error) { error = String(r.res.error); break; }
    if (round === 1) promptTokens = r.res.prompt_eval_count ?? null;
    const toolCalls = r.res.message?.tool_calls || [];
    const content = String(r.res.message?.content || '').trim();
    rounds.push({ round, secs: r.secs, promptTokens: r.res.prompt_eval_count, replyTokens: r.res.eval_count, calls: toolCalls.length, content: content.slice(0, 200) });
    if (!toolCalls.length) { final = content; break; }
    messages.push(r.res.message);
    for (const call of toolCalls) {
      const v = validate(call);
      calls.push(v);
      const result = JSON.stringify(v.ok ? mockResult(v.name, v.args) : { ok: false, error: v.problems.join('; ') });
      messages.push(opts.endpoint
        ? { role: 'tool', tool_call_id: call.id, content: result }
        : { role: 'tool', tool_name: call.function?.name, content: result });
    }
  }
  const passed = !error && prompt.expect(calls.map((c) => ({ name: c.name, args: c.args })), final);
  return {
    id: prompt.id, text: prompt.text, tools: tools.length, calls, final, error, passed, secs, promptTokens, rounds,
    promptTokensEst: win.promptTokensEst, numCtx: win.numCtx, slot: win.slot, slotOverflow: win.overflow,
  };
}

// ---- output -----------------------------------------------------------------

function table(rows, columns) {
  const widths = columns.map((c) => Math.max(c.label.length, ...rows.map((r) => String(c.get(r)).length)));
  const line = (cells) => cells.map((cell, i) => String(cell).padEnd(widths[i])).join('  ');
  console.log(line(columns.map((c) => c.label)));
  console.log(line(widths.map((w) => '-'.repeat(w))));
  for (const r of rows) console.log(line(columns.map((c) => c.get(r))));
}

function summarize(results) {
  const byPrompt = new Map();
  for (const r of results) {
    if (!byPrompt.has(r.id)) byPrompt.set(r.id, { id: r.id, text: r.text, tools: r.tools, runs: [] });
    byPrompt.get(r.id).runs.push(r);
  }
  return [...byPrompt.values()].map((p) => {
    const runs = p.runs;
    const calls = runs.flatMap((r) => r.calls);
    const valid = calls.filter((c) => c.ok).length;
    const errors = runs.filter((r) => r.error).length;
    const avg = (f) => runs.length ? runs.reduce((a, r) => a + (f(r) || 0), 0) / runs.length : 0;
    return {
      ...p,
      passed: runs.filter((r) => r.passed).length,
      valid,
      calls: calls.length,
      errors,
      avgSecs: avg((r) => r.secs),
      numCtx: runs[0].numCtx,
      slotOverflow: runs.some((r) => r.slotOverflow),
      promptTokens: Math.round(avg((r) => r.promptTokens)),
      promptTokensEst: Math.round(avg((r) => r.promptTokensEst)),
      problems: [...new Set(calls.filter((c) => !c.ok).map((c) => `${c.name}: ${c.problems.join('; ')}`))].slice(0, 3),
    };
  });
}

// ---- main -------------------------------------------------------------------

(async () => {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.model && !opts.dryRun && !opts.builtin) {
    console.error('Pass --model <ollama model>, e.g. --model qwen3.5:9b (--builtin pro|lite|auto for the bundled engine, or --dry-run for catalog sizes only).');
    process.exit(2);
  }

  // The bundled engine is started through the app's own runtime module, so the
  // tier choice, the launch arguments and the integrity check under test are
  // the ones that ship - not a hand-rolled llama-server invocation.
  let stopEngine = null;
  // --parallel 1: the bundled engine never splits its window into slots.
  if (opts.builtin) PARALLEL_SLOTS = 1;
  if (opts.builtin && !opts.dryRun) {
    const { createBuiltinRuntime } = require(path.join(ROOT, 'electron', 'builtinRuntime.cjs'));
    const app = { isPackaged: false, getPath: () => path.join(os.tmpdir(), 'cuetwin-builtin-test') };
    const forced = opts.builtin === 'pro' ? async () => 1e6 : opts.builtin === 'lite' ? async () => 0 : null;
    const engine = createBuiltinRuntime(forced ? { app, freeVram: forced } : { app });
    process.stdout.write(`starting the bundled engine (${opts.builtin})... `);
    const started = Date.now();
    const endpoint = await engine.ensure();
    console.log(`${endpoint.label} on ${endpoint.backend} in ${((Date.now() - started) / 1000).toFixed(1)}s`);
    opts.endpoint = endpoint;
    opts.model = endpoint.model;
    opts.numCtx = endpoint.contextSize;
    stopEngine = () => engine.stop();
  }

  const { mod, has } = bundleSrcAi();
  const ALL = mod.AGENT_TOOLS;
  const notes = [];

  let systemFor;
  if (opts.builtin && has.builtinPrompt) {
    systemFor = (scriptMode) => mod.builtinPrompt(scriptMode === true);
  } else if (has.buildSystemPrompt) {
    systemFor = (scriptMode) => mod.buildSystemPrompt(scriptMode === true);
  } else {
    notes.push('agent.ts does not export buildSystemPrompt(scriptMode) - using a stand-in prompt, NOT the app\'s.');
    const standIn =
      'You are CueTwin, an AI video editor. Edit the user\'s project by calling tools. ' +
      'Call a tool for every edit; never describe an edit without doing it. Timeline times are in seconds. ' +
      'Work out any numbers the request implies and pass them explicitly. ' +
      'If you need to see the timeline first, call inspect_timeline once, then make the edit. ' +
      'When the requested edit has been made, reply with one short sentence saying what changed and stop calling tools.';
    systemFor = () => standIn;
  }
  const systemPrompt = systemFor(false);

  let toolsFor;
  if (has.toolsForRequest) {
    const provider = opts.builtin ? 'builtin' : 'local';
    toolsFor = (text, scriptMode) => mod.toolsForRequest(provider, text, scriptMode === true);
  } else {
    notes.push(`toolCatalog.ts does not export toolsForRequest - sending the full ${ALL.length}-tool catalog (~${est(JSON.stringify(ALL))} tokens; consider --num-ctx 32768).`);
    toolsFor = () => ALL;
  }
  if (!has.validateToolArgs) notes.push('toolArgs.ts does not export validateToolArgs - scoring with the harness\'s own checker (no coercion).');

  const selected = PROMPTS.filter((p) => !opts.only || opts.only.includes(p.id));
  const known = new Set(ALL.map((t) => t.function.name));

  console.log(`\n=== CueTwin local tool-call harness ===`);
  console.log(`system prompt: ${systemPrompt.length} chars ~${est(systemPrompt)} tokens (${opts.builtin && has.builtinPrompt ? 'builtinPrompt(false)' : has.buildSystemPrompt ? 'buildSystemPrompt(false)' : 'stand-in'})`);
  console.log(`catalog: ${ALL.length} tools in AGENT_TOOLS; per-request selection via ${has.toolsForRequest ? `toolsForRequest("${opts.builtin ? 'builtin' : 'local'}", text, false)` : 'full catalog'}`);
  for (const p of selected) {
    const tools = toolsFor(p.text, p.scriptMode);
    const win = windowFor(opts, systemFor(p.scriptMode === true), tools, p);
    console.log(
      `  [${p.id}] ${tools.length} tools ~${est(JSON.stringify(tools))} tok, whole request ~${win.needed} tok; ` +
        `num_ctx ${win.numCtx}${win.pinned ? ' (--num-ctx)' : ' (auto)'}, slot ${win.slot} under OLLAMA_NUM_PARALLEL=${PARALLEL_SLOTS}` +
        `${win.overflow ? ' - DOES NOT FIT' : ''} - "${p.text}"`,
    );
    if (win.overflow) notes.push(`prompt ${p.id}: ${overflowWarning(win)}`);
  }
  for (const p of selected) {
    const missing = String(p.want).match(/[a-z_]+(?=\()/g)?.filter((n) => !known.has(n)) || [];
    if (missing.length) notes.push(`prompt ${p.id} expects ${missing.join(', ')} which is not in AGENT_TOOLS.`);
  }
  for (const n of notes) console.log(`NOTE: ${n}`);
  if (opts.dryRun) { console.log('\n(dry run - no requests sent)'); return; }

  const free = freeMiB();
  console.log(`\nmodel ${opts.model} | runs ${opts.runs} | num_ctx ${opts.numCtx || 'auto (per prompt, as the app)'} | rounds ${opts.rounds} | keep_alive ${JSON.stringify(opts.keepAlive)} | think ${opts.think} | GPU free ${free == null ? 'n/a' : `${free} MiB`}`);

  const results = [];
  const ctx = { systemFor, toolsFor };
  for (let run = 1; run <= opts.runs; run++) {
    for (const p of selected) {
      const validate = makeValidator(mod, toolsFor(p.text, p.scriptMode));
      const r = await runPrompt(opts, ctx, p, validate);
      results.push(r);
      const status = r.error ? 'ERROR ' : r.passed ? 'PASS  ' : 'MISS  ';
      console.log(`\n${status} run ${run} [${p.id}] "${p.text}"  ${r.secs.toFixed(1)}s | prompt ${r.promptTokens ?? '?'} tok (est ${r.promptTokensEst}) | num_ctx ${r.numCtx}${r.slotOverflow ? ' (slot overflow)' : ''}`);
      if (r.error) console.log(`       ${r.error}`);
      for (const c of r.calls) console.log(`       ${c.ok ? 'VALID  ' : 'INVALID'} ${c.name}(${JSON.stringify(c.args)})${c.problems.length ? '  <- ' + c.problems.join('; ') : ''}`);
      if (r.final) console.log(`       final: ${JSON.stringify(r.final.slice(0, 200))}`);
      else if (!r.error) console.log(`       (no final reply within ${opts.rounds} rounds)`);
      if (!r.passed && !r.error) console.log(`       wanted: ${p.want}`);
      if (opts.verbose) for (const rd of r.rounds) console.log(`       r${rd.round}: ${rd.secs.toFixed(1)}s prompt ${rd.promptTokens} reply ${rd.replyTokens} calls ${rd.calls}`);
      if (r.promptTokens != null && r.promptTokens < 0.6 * r.promptTokensEst) {
        console.log(`       WARNING: Ollama reported ${r.promptTokens} prompt tokens for a ~${r.promptTokensEst}-token request - the prompt was truncated (OLLAMA_NUM_PARALLEL halves num_ctx per slot).`);
      }
    }
  }

  const summary = summarize(results);
  console.log(`\n=== ${opts.model}: ${summary.reduce((a, s) => a + s.passed, 0)}/${results.length} requests carried out ===`);
  table(summary, [
    { label: '#', get: (s) => s.id },
    { label: 'request', get: (s) => s.text },
    { label: 'tools', get: (s) => s.tools },
    { label: 'pass', get: (s) => `${s.passed}/${s.runs.length}` },
    { label: 'valid calls', get: (s) => `${s.valid}/${s.calls}` },
    { label: 'err', get: (s) => s.errors },
    { label: 'avg s', get: (s) => s.avgSecs.toFixed(1) },
    { label: 'num_ctx', get: (s) => `${s.numCtx}${s.slotOverflow ? '!' : ''}` },
    { label: 'prompt tok', get: (s) => `${s.promptTokens || '?'}/${s.promptTokensEst}` },
    { label: 'invalid examples', get: (s) => s.problems.join(' | ') },
  ]);

  if (opts.json) {
    fs.writeFileSync(opts.json, JSON.stringify({ model: opts.model, options: { ...opts, endpoint: undefined }, notes, systemPromptChars: systemPrompt.length, results, summary }, null, 1));
    console.log(`\nwrote ${opts.json}`);
  }
  if (stopEngine) stopEngine();
  // keep_alive 0 already unloads the model after the last request; the bundled
  // engine is this process's own child and is killed above.
})().catch((e) => {
  console.error(e && e.stack || e);
  process.exit(1);
});
