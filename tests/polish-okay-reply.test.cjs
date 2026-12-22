/**
 * 2026-09-25 regression: Polish script on the bundled model answered in prose
 * that opened "Okay, so now I want to generate a landscape..." - the owner's
 * own spoken register. The conversational lead-in rule treated "Okay" as the
 * model chatting, staged nothing, and the chat showed a plain bubble with no
 * Approve / Cancel card. A close rewrite of the draft is the take.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { transformSync, buildSync } = require('esbuild');

const sd = { exports: {} };
new Function('module', 'exports',
  transformSync(fs.readFileSync('src/ai/scriptDraft.ts', 'utf8'), { loader: 'ts', format: 'cjs' }).code)(sd, sd.exports);
const { salvageSpokenScript, rewriteOfSource, polishMissNotice } = sd.exports;

const DRAFT = [
  'okay so now i want to generate a landscape and see how good it is at creating one, so i will start with an image',
  'that i generated to show the overall look and shape of the landscape, kind of like an island, and then i will drop',
  'it into world gen and see what the landscape looks like inside unreal engine once it is done generating.',
].join(' ');
const REPLY = [
  "Okay, so now I want to generate a landscape and see how great it is to create one.",
  "I'll start with an image I generated to depict the overall look and shape of the landscape, kind of like an island.",
  "Then I'll drop it into WorldGen and see what the landscape looks like inside Unreal Engine once it's done generating.",
].join(' ');

test('an "Okay, so..." polish of the draft is staged as the take', () => {
  assert.equal(salvageSpokenScript(REPLY, { mode: 'script', source: DRAFT }), REPLY);
  // Without the draft to compare against the old, stricter rule still applies.
  assert.equal(salvageSpokenScript(REPLY, { mode: 'script' }), null);
});

test('a framing line is dropped but a spoken "Ok, so" first line is kept', () => {
  assert.equal(salvageSpokenScript(`Sure, here's the polished script:\n\n${REPLY}`, { mode: 'script', source: DRAFT }), REPLY);
  const multi = REPLY.replace('. ', '.\n');
  assert.equal(rewriteOfSource(multi.replace(/^Okay/, 'Ok'), DRAFT), multi.replace(/^Okay/, 'Ok'));
});

test('narration that says "the timeline" is still a take when it rewrites the draft', () => {
  const draft = 'so now i drag the clip onto the timeline and trim the start so the intro is tight and then add the music track';
  const reply = 'Now I drag the clip onto the timeline and trim the start, so the intro stays tight. Then I add the music track.';
  assert.equal(salvageSpokenScript(reply, { mode: 'script', source: draft }), reply);
});

test('commentary about the draft is never staged, even with the source', () => {
  for (const reply of [
    'Okay, I can help with that. Would you like it shorter or should I keep the island part?',
    'Sure - I could not call propose_script, the draft is too long for the target.',
    'Okay. The draft runs about 52 seconds; tell me which lines to cut.',
    'I did not stage a script - send that again, or press Polish script.',
    'Okay!',
  ]) {
    assert.equal(salvageSpokenScript(reply, { mode: 'script', source: DRAFT }), null, reply);
  }
});

test('a script-mode miss is a visible error, not a silent plain reply', () => {
  const polish = polishMissNotice('Some chatter.', true);
  assert.match(polish, /^Error: Polish script did not return a script to review/);
  assert.match(polish, /Some chatter\./);
  assert.match(polishMissNotice('', false), /^Error: Regenerate did not return a script/);
});

test('bundled-model Polish turn with an "Okay, so" reply ends in an Approve card', async () => {
  global.window = global;
  global.document = { createElement: () => ({ getContext: () => null }), addEventListener() {}, removeEventListener() {}, body: {} };
  global.localStorage = {
    getItem: (key) => (key === 'cuetwin_ai_settings' ? JSON.stringify({ provider: 'builtin', model: 'cuetwin', effort: 'medium' }) : null),
    setItem() {}, removeItem() {},
  };
  const out = buildSync({
    stdin: {
      contents: "export { runCuetwinAgent } from './src/ai/agent';export { takePendingScriptProposal } from './src/ai/tools';",
      resolveDir: process.cwd(),
    },
    bundle: true, write: false, platform: 'node', format: 'cjs', logLevel: 'silent',
  });
  const m = { exports: {} };
  new Function('module', 'exports', 'require', out.outputFiles[0].text)(m, m.exports, require);
  const oldFetch = global.fetch;
  global.cuetwin = {
    ensureBuiltinAI: async () => ({ ok: true, baseUrl: 'http://127.0.0.1:43210/v1', apiKey: 't', model: 'cuetwin', contextSize: 16384 }),
    releaseBuiltinAI: async () => {},
  };
  global.fetch = async (url) => {
    if (String(url).endsWith('/voices')) return new Response(JSON.stringify({ voices: [], default: '' }));
    return new Response(JSON.stringify({ choices: [{ message: { content: REPLY }, finish_reason: 'stop' }] }));
  };
  try {
    await m.exports.runCuetwinAgent(`Polish it.\n\nCurrent draft:\n${DRAFT}`, undefined, undefined, { mode: 'script' });
    const staged = m.exports.takePendingScriptProposal();
    assert.ok(staged, 'the polish is staged for Approve / Cancel');
    assert.equal(staged.status, 'pending');
    assert.match(staged.script, /^Okay, so now I want to generate a landscape/);
  } finally {
    global.fetch = oldFetch;
  }
});
