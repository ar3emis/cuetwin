/**
 * Pins the regexes that a console-encoding sweep once rewrote: an optional
 * quantifier printed as "?" in a cp1252 terminal was "restored" as "..." in
 * source, so `log ?in` became `log ...in` and `\.?` became `\?.`. Every
 * pattern here is asserted against the literal input it exists for, so the
 * next such sweep fails a test instead of shipping.
 *
 * Run: node --test tests/regex-sanity.test.cjs
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { transformSync } = require('esbuild');

const root = path.join(__dirname, '..');

/** Evaluate one import-free TS module under node (same trick as agent-plan.test.cjs). */
function loadTs(relPath) {
  const file = path.join(root, relPath);
  if (!fs.existsSync(file)) return null;
  const m = { exports: {} };
  try {
    new Function(
      'module',
      'exports',
      'require',
      transformSync(fs.readFileSync(file, 'utf8'), { loader: 'ts', format: 'cjs' }).code,
    )(m, m.exports, require);
    return m.exports;
  } catch {
    return null;
  }
}

// ---- owned by this package ---------------------------------------------------

test('agents.cjs: "socket hang up" / "timed out" are transient, sign-in problems are not', () => {
  const { isTransientAgentError, TRANSIENT_ERROR_RE, USER_FIXABLE_ERROR_RE } = require(path.join(root, 'electron/agents.cjs'));
  assert.equal(isTransientAgentError('socket hang up'), true);
  assert.equal(isTransientAgentError('Error: socket hangup'), true);
  assert.equal(isTransientAgentError('request timed out'), true);
  assert.equal(isTransientAgentError('timeout'), true);
  assert.equal(isTransientAgentError('read ECONNRESET'), true);
  assert.match('please log in', USER_FIXABLE_ERROR_RE);
  assert.match('login required', USER_FIXABLE_ERROR_RE);
  assert.equal(isTransientAgentError('please log in again'), false);
  assert.equal(isTransientAgentError('login required'), false);
  assert.equal(isTransientAgentError('invalid api key'), false);
  assert.ok(!TRANSIENT_ERROR_RE.source.includes('...'), 'no literal "..." survives in the transient pattern');
  assert.ok(!USER_FIXABLE_ERROR_RE.source.includes('...'), 'no literal "..." survives in the user-fixable pattern');
});

test('ollamaPull.cjs: "1.5GB" and "17 MB/6.6 GB" sizes parse', () => {
  const pull = require(path.join(root, 'electron/ollamaPull.cjs'));
  const m = '1.5GB/3.0GB'.match(pull.CLI_SIZE_RE);
  assert.ok(m, 'compact size pair matches');
  assert.equal(m[1], '1.5');
  assert.equal(m[2].toUpperCase(), 'GB');
  assert.equal(m[3], '3.0');
  assert.equal(pull.formatCliProgress('pulling abc: 40% 1.5 GB/3.0 GB'), 'Downloading 1.5 GB / 3.0 GB (40%)');
  assert.equal(pull.formatCliProgress('pulling abc: 0% 17 MB/6.6 GB'), 'Downloading 17 MB / 6.6 GB (0%)');
  // Plain bytes have no prefix letter - the quantifier is what makes "512 B" legal.
  assert.equal(pull.formatCliProgress('pulling abc: 0% 512 B/6.6 GB'), 'Downloading 512 B / 6.6 GB (0%)');
  assert.ok(!pull.CLI_SIZE_RE.source.includes('...'));
});

test('agentPlan.ts: "Done." and "Done" are empty finishes, a real report is not', () => {
  const plan = loadTs('src/ai/agentPlan.ts');
  assert.ok(plan, 'agentPlan.ts evaluates under node');
  assert.equal(plan.looksLikeEmptyDoneSay('Done.'), true);
  assert.equal(plan.looksLikeEmptyDoneSay('Done'), true);
  assert.equal(plan.looksLikeEmptyDoneSay('  finished  '), true);
  assert.equal(plan.looksLikeEmptyDoneSay('All done.'), true);
  assert.equal(plan.looksLikeEmptyDoneSay('Done - trimmed 3 clips.'), false);
  assert.equal(plan.looksLikeEmptyDoneSay('Done?'), false);
  assert.ok(!plan.EMPTY_DONE_SAY_RE.source.includes('\\?.'), 'quantifier order is \\.? not \\?.');
});

test('voiceClone.cjs: "current job" and "current voice job" both mean the GPU is busy', () => {
  // Loading the module resolves the voice root from the environment but
  // spawns nothing; the pattern is the only thing exercised here.
  const voice = require(path.join(root, 'electron/voiceClone.cjs'));
  assert.match('current job is still running', voice.DESIGN_BUSY_RE);
  assert.match('current voice job is still running', voice.DESIGN_BUSY_RE);
  assert.match('Finish before generating', voice.DESIGN_BUSY_RE);
  assert.doesNotMatch('no jobs running', voice.DESIGN_BUSY_RE);
  assert.ok(!voice.DESIGN_BUSY_RE.source.includes('...'));
});

// ---- owned by other packages: asserted only through their public surface ----

test('scriptDraft.ts: voice-over, "here\'s" and Done. patterns', (t) => {
  const draft = loadTs('src/ai/scriptDraft.ts');
  const p = draft && draft.SCRIPT_DRAFT_PATTERNS;
  if (!p) {
    t.skip('scriptDraft.ts does not export SCRIPT_DRAFT_PATTERNS yet (or is not evaluable under node)');
    return;
  }
  assert.match('voice-over', p.SCRIPT_OFFER);
  assert.match('voice over', p.SCRIPT_OFFER);
  assert.match('voiceover', p.SCRIPT_OFFER);
  assert.match("here's your script:", p.META_PARA);
  assert.match('here is your script:', p.META_PARA);
  assert.match("here's the take", p.CONVERSATIONAL_LEAD_IN);
  assert.match('Done.', p.COP_OUT_REPLY);
  assert.match('Done', p.COP_OUT_REPLY);
  for (const [name, re] of Object.entries(p)) {
    assert.ok(!re.source.includes('...'), `${name} has no literal "..."`);
  }
});

test('config.ts: ollamaOrigin strips /v1', (t) => {
  const config = loadTs('src/ai/config.ts');
  if (!config || typeof config.ollamaOrigin !== 'function') {
    t.skip('config.ts does not export ollamaOrigin yet (or is not evaluable under node)');
    return;
  }
  assert.equal(config.ollamaOrigin('http://127.0.0.1:11434/v1'), 'http://127.0.0.1:11434');
  assert.equal(config.ollamaOrigin('http://127.0.0.1:11434/v1/'), 'http://127.0.0.1:11434');
  assert.equal(config.ollamaOrigin('http://127.0.0.1:11434'), 'http://127.0.0.1:11434');
  assert.equal(config.ollamaOrigin(''), 'http://127.0.0.1:11434');
});

test('toolArgs.ts: "12.5" coerces to a number', (t) => {
  const toolArgs = loadTs('src/ai/toolArgs.ts');
  if (!toolArgs || typeof toolArgs.coerceToolArgs !== 'function') {
    t.skip('src/ai/toolArgs.ts is not present yet; "12.5" is covered by the harness fallback checker until then');
    return;
  }
  const schema = { type: 'object', properties: { seconds: { type: 'number' } } };
  const out = toolArgs.coerceToolArgs(schema, { seconds: '12.5' });
  assert.equal(out.seconds, 12.5);
});

test('no owned file carries a "..." inside a regex literal', () => {
  const owned = ['electron/agents.cjs', 'electron/ollamaPull.cjs', 'electron/voiceClone.cjs', 'src/ai/agentPlan.ts'];
  // A regex literal is `/.../flags` on one line; spreads and prose keep their dots.
  const literal = /(^|[=(,:!&|?\s])\/(?![/*])((?:\\.|\[(?:\\.|[^\]\\])*\]|[^/\\\n])+)\/[gimsuy]*/g;
  for (const rel of owned) {
    const text = fs.readFileSync(path.join(root, rel), 'utf8');
    for (const m of text.matchAll(literal)) {
      assert.ok(!m[2].includes('...'), `${rel}: regex /${m[2]}/ still carries "..."`);
    }
  }
});
