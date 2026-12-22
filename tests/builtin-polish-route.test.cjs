/**
 * A Polish turn on the bundled model: prose in one round trip, staged for
 * approval, with the button's own instruction kept out of the prompt.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { buildSync } = require('esbuild');

global.window = global;
global.document = { createElement: () => ({ getContext: () => null }), addEventListener() {}, removeEventListener() {}, body: {} };
global.localStorage = {
  getItem: (key) => (key === 'cuetwin_ai_settings' ? JSON.stringify({ provider: 'builtin', model: 'cuetwin', effort: 'medium' }) : null),
  setItem() {}, removeItem() {},
};
const out = buildSync({
  stdin: {
    contents: "export { runCuetwinAgent } from './src/ai/agent';export { takePendingScriptProposal } from './src/ai/tools';export { useProjectStore } from './src/store/projectStore';",
    resolveDir: process.cwd(),
  },
  bundle: true, write: false, platform: 'node', format: 'cjs',
});
const m = { exports: {} };
new Function('module', 'exports', 'require', out.outputFiles[0].text)(m, m.exports, require);
const { runCuetwinAgent: run, takePendingScriptProposal: take, useProjectStore: store } = m.exports;

const DRAFT = 'So I am in the workspace and I can see all my assets over here, and then I can click over here to download them.';
const POLISHED = [
  "I'm in the workspace, and here I can see all my assets.",
  '',
  'Then I can click here to download them.',
].join('\n');
const ENDPOINT = { ok: true, baseUrl: 'http://127.0.0.1:43210/v1', apiKey: 'test-token', model: 'cuetwin', contextSize: 16384 };

test('Polish asks for prose once and stages what comes back', async () => {
  const oldFetch = global.fetch;
  let calls = 0;
  const seen = [];
  global.cuetwin = { ensureBuiltinAI: async () => ENDPOINT, releaseBuiltinAI: async () => {} };
  global.fetch = async (url, init) => {
    if (String(url).endsWith('/voices')) return new Response(JSON.stringify({ voices: [], default: '' }));
    calls++;
    const body = JSON.parse(init.body);
    seen.push(body);
    return new Response(JSON.stringify({ choices: [{ message: { content: POLISHED }, finish_reason: 'stop' }] }));
  };
  try {
    const reply = await run(`Polish it.\n\nCurrent draft:\n${DRAFT}`, undefined, undefined, { mode: 'script' });
    assert.equal(calls, 1, 'one round trip, not a forced tool call plus a note');
    const body = seen[0];
    assert.equal(body.tools, undefined, 'no tool schemas are sent for a Polish turn');
    assert.equal(body.tool_choice, undefined);
    const user = body.messages[body.messages.length - 1].content;
    assert.match(user, /Current draft:/);
    assert.ok(!/MUST call propose_script/i.test(user), 'the button instruction is stripped; the prompt asks for prose');
    assert.ok(/Rules:/.test(body.messages[0].content), 'the narration rules are the system prompt');
    const staged = take();
    assert.equal(staged.script, POLISHED, 'the prose is staged exactly as written');
    assert.equal(staged.status, 'pending');
    assert.ok(!reply.includes('here I can see all my assets'), 'the card carries the words, the reply does not repeat them');
  } finally {
    global.fetch = oldFetch;
  }
});

test('a reply wrapped in a lead-in still stages only the spoken words', async () => {
  const oldFetch = global.fetch;
  global.cuetwin = { ensureBuiltinAI: async () => ENDPOINT, releaseBuiltinAI: async () => {} };
  global.fetch = async (url) => {
    if (String(url).endsWith('/voices')) return new Response(JSON.stringify({ voices: [], default: '' }));
    return new Response(JSON.stringify({
      choices: [{ message: { content: `Here is the polished narration:\n\n${POLISHED}` }, finish_reason: 'stop' }],
    }));
  };
  try {
    await run(`Polish it.\n\nCurrent draft:\n${DRAFT}`, undefined, undefined, { mode: 'script' });
    const staged = take();
    assert.ok(staged, 'a draft is still staged');
    assert.ok(!/polished narration:/i.test(staged.script), 'the lead-in is not spoken');
    assert.match(staged.script, /click here to download them/);
  } finally {
    global.fetch = oldFetch;
  }
});

test('bundled Polish uses terminology from the current section only', async () => {
  const oldFetch = global.fetch;
  const before = store.getState();
  const clip = (id, script) => ({ id, kind: 'audio', name: id, trackId: 'a1', startFrame: 0, durationFrames: 30, trimBefore: 0, volume: 1, voiceGeneration: { script } });
  store.setState({
    activeSequenceId: 'main', playhead: 20, selectedClipId: null, selectedClipIds: [], assets: [],
    clips: [{ id: 'holder', kind: 'compound', sequenceId: 'vine-section', name: 'Vines', trackId: 'v1', startFrame: 0, durationFrames: 90, trimBefore: 0, volume: 1 }],
    sequences: [
      { id: 'main', name: 'Main', tracks: [], clips: [], transitions: [] },
      { id: 'vine-section', name: 'Vines', role: 'section', parentSequenceId: 'main', tracks: [], transitions: [], clips: [
        { id: 'v1', kind: 'video', name: 'Procedural Vine Actor demo', trackId: 'v1', startFrame: 0, durationFrames: 30, trimBefore: 0, volume: 1 },
        clip('take-a', 'Place the Procedural Vine Actor on the wall.'),
      ] },
      { id: 'other-section', name: 'Other', role: 'section', parentSequenceId: 'main', tracks: [], transitions: [], clips: [clip('take-b', 'Place the unrelated Water Actor on the wall.')] },
    ],
  });
  let body;
  global.cuetwin = { ensureBuiltinAI: async () => ENDPOINT, releaseBuiltinAI: async () => {} };
  global.fetch = async (_url, init) => {
    body = JSON.parse(init.body);
    return new Response(JSON.stringify({ choices: [{ message: { content: 'Place the Procedural Vine Actor on the wall.' }, finish_reason: 'stop' }] }));
  };
  try {
    await run('Current draft:\nPlace the prostral wine actor on the wall.', undefined, undefined, { mode: 'script' });
    const prompt = body.messages[0].content;
    assert.match(prompt, /SECTION CONTEXT \(Vines\)/);
    assert.match(prompt, /Procedural Vine Actor demo/);
    assert.match(prompt, /Place the Procedural Vine Actor on the wall/);
    assert.doesNotMatch(prompt, /Water Actor/);
    assert.match(prompt, /correct clear misspellings or misheard technical names/);
    assert.equal(body.messages.at(-1).content.split('Current draft:\n')[1], 'Place the prostral wine actor on the wall.');
    assert.equal(take().script, 'Place the Procedural Vine Actor on the wall.');
  } finally {
    store.setState(before, true);
    global.fetch = oldFetch;
  }
});

test('an ordinary chat turn still gets the whole tool catalogue', async () => {
  const oldFetch = global.fetch;
  let toolCount = 0;
  global.cuetwin = { ensureBuiltinAI: async () => ENDPOINT, releaseBuiltinAI: async () => {} };
  global.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    toolCount = body.tools ? body.tools.length : 0;
    return new Response(JSON.stringify({ choices: [{ message: { content: 'The project has no media.' }, finish_reason: 'stop' }] }));
  };
  try {
    await run('What is in my project?');
    assert.equal(toolCount, 37);
  } finally {
    global.fetch = oldFetch;
  }
});
