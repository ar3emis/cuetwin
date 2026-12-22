/**
 * Writes the app's real tool catalog to JSON for the training scripts.
 *
 * AGENT_TOOLS lives in TypeScript and is the only authoritative description of
 * what CueTwin can be asked to do. A fine-tune that learns tool calls has to
 * see the same schemas the app sends at runtime, so they are exported rather
 * than retyped - a hand-copied schema is how a model learns to call a tool
 * that does not exist.
 *
 *   node scripts/export-tool-catalog.cjs [--out training/cuetwin-rewriter/tools.json]
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');

// src/ai is renderer code; these are the globals it touches at import time.
globalThis.window = globalThis;
globalThis.document = { createElement: () => ({ getContext: () => null }), addEventListener() {}, body: {} };
globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
globalThis.navigator = { userAgent: 'node' };
globalThis.requestAnimationFrame = (f) => setTimeout(f, 0);
globalThis.cancelAnimationFrame = (id) => clearTimeout(id);

function load() {
  const esbuild = require('esbuild');
  const result = esbuild.buildSync({
    stdin: {
      contents: [
        "export { AGENT_TOOLS } from './tools';",
        "export { CORE_TOOL_NAMES, toolsForRequest } from './toolCatalog';",
        "export { builtinPrompt } from './builtinPrompt';",
      ].join('\n'),
      resolveDir: path.join(ROOT, 'src', 'ai'),
      loader: 'ts',
      sourcefile: 'export-tool-catalog-entry.ts',
    },
    bundle: true, platform: 'node', format: 'cjs', target: 'node18', write: false, logLevel: 'silent',
    loader: { '.css': 'empty', '.png': 'empty', '.svg': 'empty', '.wav': 'empty', '.mp3': 'empty' },
  });
  const file = path.join(os.tmpdir(), `cuetwin-tool-catalog-${process.pid}.cjs`);
  fs.writeFileSync(file, result.outputFiles[0].text, 'utf8');
  try { return require(file); } finally { try { fs.unlinkSync(file); } catch { /* temp file */ } }
}

function main(argv) {
  const at = argv.indexOf('--out');
  const out = at >= 0 && argv[at + 1] ? argv[at + 1] : path.join(ROOT, 'training', 'cuetwin-rewriter', 'tools.json');
  const { AGENT_TOOLS, CORE_TOOL_NAMES, builtinPrompt, toolsForRequest } = load();
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify({
    exportedAt: new Date().toISOString(),
    core: CORE_TOOL_NAMES,
    // Training prompts must match what the app actually says to the model.
    systemPrompt: builtinPrompt(false),
    scriptSystemPrompt: builtinPrompt(true),
    runtimeTools: toolsForRequest('builtin', '', false),
    tools: AGENT_TOOLS,
  }, null, 2), 'utf8');
  console.log(`Wrote ${AGENT_TOOLS.length} tool schemas to ${path.relative(ROOT, out)}`);
}

if (require.main === module) main(process.argv.slice(2));
module.exports = { load };
