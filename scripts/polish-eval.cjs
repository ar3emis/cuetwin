/**
 * Live quality harness for Polish / Regenerate on the bundled model.
 *
 * `local-tool-test.cjs` judges tool calls; this judges prose. It starts the
 * bundled engine through the app's own runtime, sends rough voiceover drafts
 * the way the app sends them, and scores what comes back for the failures that
 * actually happen: a step dropped or merged, a reason invented, the pointing
 * words ("here") lost, the narrator's terms swapped, or the draft summarised.
 *
 *   node scripts/polish-eval.cjs --builtin lite --variant baseline,rules-text
 *   node scripts/polish-eval.cjs --builtin pro --variant rules-text --runs 2 --json out.json
 *
 * Variants:
 *   baseline    the prompt and forced propose_script call as they shipped
 *               (snapshot in training/cuetwin-rewriter/eval/baseline-*.json)
 *   rules-tool  the new narration rules, still answered as a tool call
 *   rules-text  the new rules answered as plain text - what the app now does
 *
 * Bounded by design: it starts and stops its own llama-server (never the app's),
 * runs on whatever the GPU has left, and touches no project.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const EVAL_DIR = path.join(ROOT, 'training', 'cuetwin-rewriter', 'eval');

globalThis.window = globalThis;
globalThis.document = { createElement: () => ({ getContext: () => null }), addEventListener() {}, body: {} };
globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
globalThis.navigator = { userAgent: 'node' };

function parseArgs(argv) {
  const out = { builtin: 'auto', variant: 'baseline,rules-text', runs: 1, only: null, json: '', threads: 0 };
  for (let i = 0; i < argv.length; i++) {
    const next = () => argv[++i];
    if (argv[i] === '--builtin') out.builtin = String(next() || 'auto');
    else if (argv[i] === '--variant') out.variant = String(next() || out.variant);
    else if (argv[i] === '--runs') out.runs = Math.max(1, Number(next()) || 1);
    else if (argv[i] === '--only') out.only = String(next() || '').split(',').map((s) => s.trim()).filter(Boolean);
    else if (argv[i] === '--json') out.json = String(next() || '');
    else if (argv[i] === '--threads') out.threads = Math.max(1, Number(next()) || 0);
  }
  return out;
}

/** The app's own prompt and tool schema, bundled from src/ai. */
function loadAppPrompts() {
  const { buildSync } = require('esbuild');
  const built = buildSync({
    stdin: {
      contents: [
        "export { builtinPrompt, builtinScriptPrompt } from './builtinPrompt';",
        "export { AGENT_TOOLS } from './tools';",
      ].join('\n'),
      resolveDir: path.join(ROOT, 'src', 'ai'),
      loader: 'ts',
    },
    bundle: true, platform: 'node', format: 'cjs', write: false, logLevel: 'silent',
    loader: { '.css': 'empty', '.png': 'empty', '.svg': 'empty', '.wav': 'empty', '.mp3': 'empty' },
  });
  const mod = { exports: {} };
  new Function('module', 'exports', 'require', built.outputFiles[0].text)(mod, mod.exports, require);
  return mod.exports;
}

const countHere = (text) => (String(text).toLowerCase().match(/\bhere\b/g) || []).length;
const words = (text) => String(text).trim().split(/\s+/).filter(Boolean).length;
const INVENTED = [/to ensure/i, /in order to/i, /so that/i, /which ensures/i, /ensuring/i, /seamless/i, /effortless/i, /simply put/i, /this means/i];

function score(testCase, output) {
  const lower = String(output).toLowerCase();
  const draft = testCase.draft.toLowerCase();
  const missing = (testCase.keep || []).filter((term) =>
    !term.toLowerCase().split('|').some((alt) => lower.includes(alt)));
  const invented = INVENTED.filter((re) => re.test(output) && !re.test(testCase.draft)).map((re) => String(re).slice(1, -2));
  const hereDraft = countHere(testCase.draft);
  const hereOut = countHere(output);
  const ratio = words(testCase.draft) ? words(output) / words(testCase.draft) : 0;
  const downloads = testCase.downloadTwice ? (lower.match(/download/g) || []).length : null;
  const casual = (String(output).match(/\b(?:gonna|wanna|uh|um)\b|(?:^|\n)\s*okay[, ]+so\b/gi) || []);
  const missingRepeatedDownload = downloads !== null && downloads < 2;
  return {
    missing,
    invented,
    here: `${hereOut}/${hereDraft}`,
    hereLost: hereDraft > 0 && hereOut === 0,
    ratio: Number(ratio.toFixed(2)),
    tooShort: ratio < 0.7,
    downloads,
    casual,
    missingRepeatedDownload,
    ok: missing.length === 0 && invented.length === 0 && casual.length === 0 && !missingRepeatedDownload && !(hereDraft > 0 && hereOut === 0) && ratio >= 0.7,
    words: words(output),
    draftWords: words(draft),
  };
}

async function ask(endpoint, { system, user, tool }, signalTimeoutMs = 600000) {
  const body = {
    model: endpoint.model,
    stream: false,
    temperature: 0.35,
    max_tokens: 1024,
    messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
  };
  if (tool) {
    body.tools = [tool];
    body.tool_choice = { type: 'function', function: { name: tool.function.name } };
  }
  const started = Date.now();
  const res = await fetch(`${endpoint.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${endpoint.apiKey}` },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(signalTimeoutMs),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`);
  let json;
  try { json = JSON.parse(text); } catch { throw new Error(`bad reply: ${text.slice(0, 200)}`); }
  if (json.error) throw new Error(typeof json.error === 'string' ? json.error : JSON.stringify(json.error).slice(0, 200));
  const message = json.choices?.[0]?.message || {};
  let out = String(message.content || '').trim();
  const call = message.tool_calls?.[0];
  if (call) {
    let args = call.function?.arguments;
    if (typeof args === 'string') { try { args = JSON.parse(args); } catch { args = {}; } }
    out = String(args?.script || '').trim();
  }
  return { text: out, seconds: (Date.now() - started) / 1000, promptTokens: json.usage?.prompt_tokens, replyTokens: json.usage?.completion_tokens, truncated: json.choices?.[0]?.finish_reason === 'length' };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const app = loadAppPrompts();
  const baselineFile = fs.readdirSync(EVAL_DIR).filter((f) => f.startsWith('baseline-')).sort().pop();
  const baseline = JSON.parse(fs.readFileSync(path.join(EVAL_DIR, baselineFile), 'utf8'));
  const proposeTool = baseline.tool;
  const cases = JSON.parse(fs.readFileSync(path.join(EVAL_DIR, 'polish-cases.json'), 'utf8')).cases
    .filter((c) => !opts.only || opts.only.includes(c.id));

  const variants = {
    baseline: (c) => ({
      system: `${baseline.system}\n\n${c.context}`,
      user: `${baseline.hint}\n\nCurrent draft:\n${c.draft}`,
      tool: proposeTool,
    }),
    'rules-tool': (c) => ({
      system: `${app.builtinScriptPrompt()}\n\nCall propose_script once with the narration in its script argument.\n\n${c.context}`,
      user: `Current draft:\n${c.draft}`,
      tool: proposeTool,
    }),
    'rules-text': (c) => ({
      system: `${app.builtinScriptPrompt()}\n\n${c.context}`,
      user: `Current draft:\n${c.draft}`,
      tool: null,
    }),
  };
  const wanted = opts.variant.split(',').map((v) => v.trim()).filter((v) => variants[v]);
  if (!wanted.length) throw new Error(`No known variant in "${opts.variant}"`);

  const { createBuiltinRuntime } = require(path.join(ROOT, 'electron', 'builtinRuntime.cjs'));
  const app_ = { isPackaged: false, getPath: () => path.join(os.tmpdir(), 'cuetwin-polish-eval') };
  const forced = opts.builtin === 'pro' ? async () => 1e6 : opts.builtin === 'lite' ? async () => 0 : null;
  // Leave the machine usable: fewer threads than cores, below-normal priority.
  const spawnImpl = (file, args, options) => {
    const extra = opts.threads ? ['--threads', String(opts.threads)] : [];
    return spawn(file, [...args, ...extra], { ...options, windowsHide: true });
  };
  const engine = createBuiltinRuntime({ app: app_, spawnImpl, forceCpu: opts.builtin === 'cpu', ...(forced ? { freeVram: forced } : {}) });
  process.stdout.write(`starting the bundled engine (${opts.builtin})... `);
  const endpoint = await engine.ensure();
  console.log(`${endpoint.label} on ${endpoint.backend}`);

  const rows = [];
  try {
    for (const variant of wanted) {
      for (const c of cases) {
        for (let run = 1; run <= opts.runs; run++) {
          const request = variants[variant](c);
          let result;
          try {
            result = await ask(endpoint, request);
          } catch (error) {
            console.log(`\n[${variant}] ${c.id} run ${run}: ERROR ${error.message}`);
            rows.push({ variant, id: c.id, run, error: error.message });
            continue;
          }
          const marks = score(c, result.text);
          if (result.truncated) marks.ok = false;
          rows.push({ variant, id: c.id, run, seconds: result.seconds, promptTokens: result.promptTokens, replyTokens: result.replyTokens, truncated: result.truncated, ...marks, output: result.text });
          console.log(`\n=== [${variant}] ${c.id} run ${run} - ${result.seconds.toFixed(1)}s, ${result.promptTokens || '?'} prompt tok ===`);
          console.log(result.text);
          console.log(`--> ${marks.ok ? 'OK ' : 'FLAGGED '}${marks.missing.length ? `missing: ${marks.missing.join(', ')}; ` : ''}` +
            `${marks.invented.length ? `invented: ${marks.invented.join(', ')}; ` : ''}` +
            `${marks.casual.length ? `casual filler: ${marks.casual.join(', ')}; ` : ''}${result.truncated ? 'truncated; ' : ''}` +
            `here ${marks.here}; length x${marks.ratio}${marks.downloads != null ? `; download mentioned ${marks.downloads}x` : ''}`);
        }
      }
    }
  } finally {
    engine.stop();
  }

  console.log('\n=== summary ===');
  for (const variant of wanted) {
    const mine = rows.filter((r) => r.variant === variant && !r.error);
    const ok = mine.filter((r) => r.ok).length;
    const avg = (f) => (mine.length ? mine.reduce((a, r) => a + (f(r) || 0), 0) / mine.length : 0);
    console.log(`${variant.padEnd(11)} clean ${ok}/${mine.length}  ` +
      `missing steps ${mine.reduce((a, r) => a + r.missing.length, 0)}  ` +
      `invented ${mine.reduce((a, r) => a + r.invented.length, 0)}  ` +
      `lost every "here" ${mine.filter((r) => r.hereLost).length}  ` +
      `avg length x${avg((r) => r.ratio).toFixed(2)}  avg ${avg((r) => r.seconds).toFixed(1)}s`);
  }
  if (opts.json) {
    fs.writeFileSync(opts.json, JSON.stringify({ builtin: opts.builtin, variants: wanted, rows }, null, 1));
    console.log(`\nwrote ${opts.json}`);
  }
  if (!rows.length || rows.some(row => row.error || !row.ok)) process.exitCode = 1;
}
if (require.main === module) main().catch((error) => {
  console.error(error && error.stack || error);
  process.exit(1);
});
module.exports = { score };
