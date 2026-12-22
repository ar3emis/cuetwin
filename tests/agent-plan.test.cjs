const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { transformSync } = require('esbuild');
const m = { exports: {} };
new Function(
  'module',
  'exports',
  transformSync(fs.readFileSync('src/ai/agentPlan.ts', 'utf8'), { loader: 'ts', format: 'cjs' }).code,
)(m, m.exports);
const { extractAgentPlan, didProjectWork, looksLikeEmptyDoneSay } = m.exports;

test('prefers a real tool plan over the prompt example echoed first', () => {
  const stdout = [
    '{"say":"what you tell the user","actions":[{"tool":"<tool name>","args":{}}],"done":true}',
    '{"say":"Speaking the selected line.","actions":[{"tool":"generate_voice","args":{}}],"done":false}',
  ].join('\n');
  const plan = extractAgentPlan(stdout);
  assert.equal(plan.actions[0].tool, 'generate_voice');
  assert.equal(plan.done, false);
});

test('empty Done with no tools is still parsed so the agent can retry', () => {
  const plan = extractAgentPlan('{"say":"Done.","actions":[],"done":true}');
  assert.equal(plan.say, 'Done.');
  assert.equal(plan.actions.length, 0);
  assert.equal(looksLikeEmptyDoneSay(plan.say), true);
  assert.equal(didProjectWork([]), false);
  assert.equal(didProjectWork(['get_project_status', 'inspect_timeline']), false);
  assert.equal(didProjectWork(['generate_voice']), true);
  assert.equal(didProjectWork(['propose_script'], true), true);
  assert.equal(didProjectWork(['get_project_status'], true), false);
});

test('embedded JSON in the model text is treated as a real tool call', () => {
  const { extractEmbeddedToolCalls } = m.exports;
  const allow = new Set(['generate_voice', 'propose_script', 'set_clip_range']);
  const calls = extractEmbeddedToolCalls(
    'Sure.\n{"say":"Replacing the take.","actions":[{"tool":"generate_voice","args":{}}],"done":false}',
    allow,
  );
  assert.equal(calls[0].name, 'generate_voice');
});
