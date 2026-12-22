/**
 * A local model that never answers has to fail fast and say why.
 *
 * The old flat ten-minute budget meant a stuck Ollama looked identical to a
 * slow one: the user waited 600s for "did not answer within 600s". These
 * checks pin the two useful cases apart - nothing at all, and a reply that
 * stops halfway - and keep the message actionable.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { buildSync } = require('esbuild');

const out = buildSync({
  stdin: {
    contents: "export { createOllamaTransport, AgentError, AgentCancelledError } from './src/ai/transport';",
    resolveDir: process.cwd(),
  },
  bundle: true, write: false, platform: 'node', format: 'cjs',
});
const m = { exports: {} };
new Function('module', 'exports', 'require', out.outputFiles[0].text)(m, m.exports, require);
const { createOllamaTransport, AgentCancelledError } = m.exports;

/** A fetch whose body emits `chunks`, then goes quiet forever. */
function fetchThatStalls(chunks = []) {
  return async (_url, init) => {
    const body = new ReadableStream({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(`${JSON.stringify(chunk)}\n`));
        init?.signal?.addEventListener('abort', () => {
          try { controller.error(new DOMException('The operation was aborted.', 'AbortError')); } catch { /* closed */ }
        });
      },
    });
    return new Response(body, { status: 200, headers: { 'Content-Type': 'application/x-ndjson' } });
  };
}

function transport(overrides = {}) {
  return createOllamaTransport({
    origin: 'http://127.0.0.1:11434',
    model: 'qwen3:8b',
    provider: 'local',
    numCtx: 8192,
    think: false,
    temperature: 0.2,
    timeoutMs: 600_000,
    firstTokenMs: 400,
    stallMs: 400,
    ...overrides,
  });
}

const REQUEST = { system: 'be useful', messages: [{ role: 'user', content: 'edit the audio' }], tools: [], maxReplyTokens: 256 };

test('a model that never starts fails in seconds, not in ten minutes', async () => {
  const started = Date.now();
  const t = transport({ fetchImpl: fetchThatStalls() });
  await assert.rejects(
    () => t.complete({ ...REQUEST }),
    (err) => {
      assert.match(err.message, /did not start answering within 0s|did not start answering within 1s/);
      assert.match(err.message, /bundled CueTwin AI/, 'the message says what to do instead');
      assert.equal(err.kind, 'timeout');
      return true;
    },
  );
  assert.ok(Date.now() - started < 10_000, `failed fast (${Date.now() - started}ms)`);
});

test('a reply that stops halfway ends the turn with what was said', async () => {
  // Words already on screen are worth keeping, so a stall after the first
  // token returns the partial answer instead of throwing it away - but it
  // still ends promptly rather than waiting out the request budget.
  const started = Date.now();
  const t = transport({ fetchImpl: fetchThatStalls([{ message: { content: 'Looking' } }]) });
  const res = await t.complete({ ...REQUEST });
  assert.equal(res.text, 'Looking');
  assert.equal(res.stopReason, 'max_tokens', 'the caller can see the answer was cut off');
  assert.ok(Date.now() - started < 10_000, `ended fast (${Date.now() - started}ms)`);
});

test('pressing Stop is still a cancel, not a timeout', async () => {
  const controller = new AbortController();
  const t = transport({ fetchImpl: fetchThatStalls(), firstTokenMs: 30_000 });
  setTimeout(() => controller.abort(), 150);
  await assert.rejects(
    () => t.complete({ ...REQUEST, signal: controller.signal }),
    (err) => err instanceof AgentCancelledError,
  );
});

test('a complete answer still comes back untouched', async () => {
  const t = transport({
    fetchImpl: async () =>
      new Response(
        [
          JSON.stringify({ message: { content: 'Muted ' } }),
          JSON.stringify({ message: { content: 'track 2.' } }),
          JSON.stringify({ done: true, done_reason: 'stop', prompt_eval_count: 12, eval_count: 5 }),
        ].join('\n'),
        { status: 200 },
      ),
  });
  const res = await t.complete({ ...REQUEST });
  assert.equal(res.text, 'Muted track 2.');
  assert.equal(res.usage.promptTokens, 12);
});
