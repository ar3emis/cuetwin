const { test } = require('node:test');

const assert = require('node:assert/strict');

const path = require('node:path');

const { buildSync } = require('esbuild');



// The agent pulls in the project store and the tool layer, which expect a

// browser around them; these shims are the minimum for those modules to load.

globalThis.window = globalThis;

globalThis.document = globalThis.document || {

  createElement: () => ({ getContext: () => null }),

  addEventListener() {},

  removeEventListener() {},

  body: {},

};

globalThis.localStorage = globalThis.localStorage || { getItem: () => null, setItem() {}, removeItem() {} };

try {

  if (!globalThis.navigator) globalThis.navigator = { userAgent: 'node' };

} catch {

  /* read-only on newer node - fine, it exists */

}

globalThis.requestAnimationFrame = globalThis.requestAnimationFrame || ((f) => setTimeout(f, 0));



function load(entry) {

  const out = buildSync({

    entryPoints: [path.join(__dirname, '..', entry)],

    bundle: true,

    write: false,

    platform: 'node',

    format: 'cjs',

    logLevel: 'silent',

  });

  const m = { exports: {} };

  new Function('module', 'exports', 'require', out.outputFiles[0].text)(m, m.exports, require);

  return m.exports;

}



const agent = load('src/ai/agent.ts');

const transport = load('src/ai/transport.ts');

const catalog = load('src/ai/toolCatalog.ts');

const { AGENT_TOOLS } = load('src/ai/tools.ts');



const tool = (name, properties = {}, required = []) => ({

  type: 'function',

  function: { name, description: `${name} tool`, parameters: { type: 'object', properties, required } },

});



const TOOLS = [

  tool('split_clip', { seconds: { type: 'number' }, clip_id: { type: 'string' } }, ['seconds']),

  tool('add_text_clip', { text: { type: 'string' }, start_seconds: { type: 'number' } }, ['text']),

  tool('inspect_timeline'),

  tool('propose_script', { script: { type: 'string' } }, ['script']),

];



const EMPTY_SNAPSHOT = { sequenceId: 'main', durationFrames: 300, clips: [], transitions: 0, playhead: 0 };

const UNCHANGED = (a, b) => ({

  changed: false,

  summary: 'unchanged',

  added: 0,

  removed: 0,

  moved: 0,

  trimmed: 0,

  durationBefore: a.durationFrames,

  durationAfter: b.durationFrames,

});



/** A transport that answers from a script of rounds; a round may be a function of the request. */

function fakeTransport(rounds, kind = 'openai') {

  const requests = [];

  let i = 0;

  return {

    kind,

    requests,

    async complete(req) {

      requests.push({ ...req, messages: req.messages.map((m) => ({ ...m })) });

      const round = rounds[Math.min(i, rounds.length - 1)];

      i += 1;

      return typeof round === 'function' ? round(req) : round;

    },

  };

}



function makeDeps(transport, opts = {}) {

  const executed = [];

  const logs = [];

  const deps = {

    transport,

    tools: TOOLS,

    executeTool: async (name, rawArgs) => {

      const args = JSON.parse(rawArgs);

      executed.push({ name, args });

      const custom = opts.results && opts.results[name];

      return custom ? custom(args, executed.length) : JSON.stringify({ ok: true, name });

    },

    takePendingFrames: () => [],

    snapshotTimeline: opts.snapshot || (() => EMPTY_SNAPSHOT),

    diffTimeline: opts.diff || UNCHANGED,

    logAgentTurn: (record) => logs.push(record),

  };

  return { deps, executed, logs };

}



const input = (extra = {}) => ({

  system: 'You are CueTwin.',

  projectContext: 'Project right now: 1 media, 2 clips.',

  history: [],

  userText: 'Cut the first clip in half and put a title at the cut',

  scriptMode: false,

  maxReplyTokens: 2048,

  progress: () => {},

  provider: 'test',

  model: 'fake',

  promptTokensEst: 100,

  ...extra,

});



const toolMessages = (req) => req.messages.filter((m) => m.role === 'tool');

test('editing advice is answered once without a forced edit nudge', async () => {
  const t = fakeTransport([{ text: 'A straight cut usually keeps dialogue clear and immediate.', toolCalls: [], stopReason: 'end' }]);
  const { deps, executed } = makeDeps(t);
  await agent.runAgentLoop(deps, input({ userText: 'Should I use a cut or a dissolve for dialogue?' }));
  assert.equal(t.requests.length, 1);
  assert.equal(executed.length, 0);
  assert.equal(agent.looksLikeEditRequest('How do I trim a clip?'), false);
  assert.equal(agent.looksLikeEditRequest('Can you explain voice generation?'), false);
  assert.equal(agent.looksLikeEditRequest('Do not edit anything. Explain why this clip might be silent.'), false);
  assert.equal(agent.looksLikeEditRequest('Can you cut the first clip in half?'), true);
  assert.equal(agent.looksLikeEditRequest('What is a dissolve? Add one at 12 seconds.'), true);
  assert.equal(agent.looksLikeEditRequest("Don't trim the audio. Trim the selected video."), true);
});



test('two tool calls in one response run in order and both results go back', async () => {

  const t = fakeTransport([

    {

      text: '',

      toolCalls: [

        { id: 'a', name: 'split_clip', arguments: { seconds: 12, clip_id: 'c1' } },

        { id: 'b', name: 'add_text_clip', arguments: { text: 'Part Two', start_seconds: 12 } },

      ],

      stopReason: 'tool_use',

    },

    { text: 'Split at 12 s and added a title there.', toolCalls: [], stopReason: 'end' },

  ]);

  const { deps, executed, logs } = makeDeps(t, {

    diff: (a, b) => ({ ...UNCHANGED(a, b), changed: executed.length > 0, summary: 'added 1 clip, 0:10 → 0:10' }),

  });

  const reply = await agent.runAgentLoop(deps, input());



  assert.deepEqual(

    executed.map((e) => e.name),

    ['split_clip', 'add_text_clip'],

  );

  assert.deepEqual(executed[0].args, { seconds: 12, clip_id: 'c1' });

  const results = toolMessages(t.requests[1]);

  assert.deepEqual(

    results.map((m) => m.callId),

    ['a', 'b'],

  );

  assert.match(results[0].content, /"name":"split_clip"/);

  assert.match(results[1].content, /"name":"add_text_clip"/);

  assert.equal(reply, 'Split at 12 s and added a title there.\n\nTimeline: added 1 clip, 0:10 → 0:10');

  assert.equal(logs.length, 1);

  assert.equal(logs[0].rounds, 2);

  assert.equal(logs[0].toolCalls.length, 2);

  assert.equal(logs[0].toolCalls.every((c) => c.ok), true);

});



test('an {ok:false, expected} result goes back to the model and triggers a second round', async () => {

  const t = fakeTransport([

    { text: '', toolCalls: [{ id: 'a', name: 'split_clip', arguments: { seconds: 'twelve' } }], stopReason: 'tool_use' },

    (req) => {

      const last = toolMessages(req).pop();

      assert.equal(last.callId, 'a');

      const parsed = JSON.parse(last.content);

      assert.equal(parsed.ok, false);

      assert.deepEqual(parsed.expected, { seconds: 'number' });

      return { text: '', toolCalls: [{ id: 'b', name: 'split_clip', arguments: { seconds: 12 } }], stopReason: 'tool_use' };

    },

    { text: 'Done - split at 12 s.', toolCalls: [], stopReason: 'end' },

  ]);

  const { deps, executed, logs } = makeDeps(t, {

    results: {

      split_clip: (args) =>

        typeof args.seconds === 'number'

          ? JSON.stringify({ ok: true })

          : JSON.stringify({ ok: false, error: 'seconds must be a number', expected: { seconds: 'number' } }),

    },

  });

  await agent.runAgentLoop(deps, input());

  assert.equal(t.requests.length, 3);

  assert.equal(executed.length, 2);

  assert.deepEqual(

    logs[0].toolCalls.map((c) => c.ok),

    [false, true],

  );

  assert.equal(logs[0].toolCalls[0].error, 'seconds must be a number');

});



test('an unknown tool name gets a feedback message instead of a silent drop', async () => {

  const t = fakeTransport([

    { text: '', toolCalls: [{ id: 'x', name: 'frobnicate', arguments: { hard: true } }], stopReason: 'tool_use' },

    { text: 'I could not find that tool, so I used inspect_timeline instead.', toolCalls: [], stopReason: 'end' },

  ]);

  const { deps, executed } = makeDeps(t);

  await agent.runAgentLoop(deps, input());

  assert.equal(executed.length, 0);

  const feedback = toolMessages(t.requests[1]);

  assert.equal(feedback.length, 1);

  assert.equal(feedback[0].callId, 'x');

  const parsed = JSON.parse(feedback[0].content);

  assert.equal(parsed.ok, false);

  assert.match(parsed.error, /Unknown tool "frobnicate"/);

  assert.ok(parsed.available.includes('split_clip'));

});



test('abort ends the turn with Stopped., whether the backend noticed or not', async () => {

  // The backend resolves normally after Stop was pressed.

  const quiet = new AbortController();

  const t1 = fakeTransport([

    () => {

      quiet.abort();

      return { text: '', toolCalls: [{ id: 'a', name: 'split_clip', arguments: { seconds: 1 } }], stopReason: 'tool_use' };

    },

  ]);

  const one = makeDeps(t1);

  await assert.rejects(agent.runAgentLoop(one.deps, input({ signal: quiet.signal })), (err) => {

    assert.equal(err.name, 'AgentCancelledError');

    assert.equal(err.message, 'Stopped.');

    return true;

  });

  assert.equal(one.executed.length, 0);



  // The backend rejects with the generic AbortError a cancelled fetch produces.

  const loud = new AbortController();

  const t2 = {

    kind: 'openai',

    async complete() {

      loud.abort();

      const err = new Error('The operation was aborted');

      err.name = 'AbortError';

      throw err;

    },

  };

  const two = makeDeps(t2);

  await assert.rejects(agent.runAgentLoop(two.deps, input({ signal: loud.signal })), (err) => {

    assert.equal(err.name, 'AgentCancelledError');

    assert.equal(err.message, 'Stopped.');

    return true;

  });

  assert.equal(two.logs.length, 1);

  assert.match(two.logs[0].error, /AgentCancelledError/);

});



test('a mutating tool with an unchanged timeline appends "Timeline unchanged." and nothing canned', async () => {

  const t = fakeTransport([

    { text: '', toolCalls: [{ id: 'a', name: 'split_clip', arguments: { seconds: 12 } }], stopReason: 'tool_use' },

    { text: 'I split the clip at 12 seconds.', toolCalls: [], stopReason: 'end' },

  ]);

  const { deps } = makeDeps(t);

  const reply = await agent.runAgentLoop(deps, input());

  assert.equal(reply, 'I split the clip at 12 seconds.\n\nTimeline unchanged.');

  assert.doesNotMatch(reply, /Finished -|could not apply|Draft ready/);

  // Once a mutating tool has run, the closing prose is a note, not a dodge.

  assert.equal(t.requests.length, 2);



  // A lookup-only turn says nothing about the timeline at all.

  const t2 = fakeTransport([

    { text: '', toolCalls: [{ id: 'a', name: 'inspect_timeline', arguments: {} }], stopReason: 'tool_use' },

    { text: 'Two clips, 24 s and 47 s.', toolCalls: [], stopReason: 'end' },

  ]);

  const reply2 = await agent.runAgentLoop(makeDeps(t2).deps, input({ userText: 'what is on the timeline?' }));

  assert.equal(reply2, 'Two clips, 24 s and 47 s.');

});



test('an edit request answered in prose gets exactly one "use a tool" nudge', async () => {

  const t = fakeTransport([

    { text: 'I would split the clip at 12 seconds.', toolCalls: [], stopReason: 'end' },

    (req) => {

      const last = req.messages[req.messages.length - 1];

      assert.equal(last.role, 'user');

      assert.match(last.content, /Use a tool to make the change/);

      return { text: 'Still just describing it.', toolCalls: [], stopReason: 'end' };

    },

  ]);

  const { deps, executed } = makeDeps(t);

  const reply = await agent.runAgentLoop(deps, input());

  assert.equal(t.requests.length, 2);

  assert.equal(executed.length, 0);

  assert.equal(reply, 'Still just describing it.');

});



test('a lookup followed by prose is still nudged to use a tool', async () => {

  // The prompt sends the model to look first, so the round it stops in is

  // usually the second; the nudge has to fire there, not only on round one.

  const t = fakeTransport([

    { text: '', toolCalls: [{ id: 'a', name: 'inspect_timeline', arguments: {} }], stopReason: 'tool_use' },

    { text: 'I would cut from 12 s to 20 s.', toolCalls: [], stopReason: 'end' },

    (req) => {

      const last = req.messages[req.messages.length - 1];

      assert.equal(last.role, 'user');

      assert.match(last.content, /Use a tool to make the change/);

      return { text: '', toolCalls: [{ id: 'b', name: 'split_clip', arguments: { seconds: 12 } }], stopReason: 'tool_use' };

    },

    { text: 'Split at 12 s.', toolCalls: [], stopReason: 'end' },

  ]);

  const { deps, executed } = makeDeps(t);

  const reply = await agent.runAgentLoop(deps, input());

  assert.deepEqual(

    executed.map((e) => e.name),

    ['inspect_timeline', 'split_clip'],

  );

  assert.equal(t.requests.length, 4);

  assert.equal(reply, 'Split at 12 s.\n\nTimeline unchanged.');



  // Still exactly one nudge: a model that keeps describing after it is shown as-is.

  const t2 = fakeTransport([

    { text: '', toolCalls: [{ id: 'a', name: 'inspect_timeline', arguments: {} }], stopReason: 'tool_use' },

    { text: 'I would cut from 12 s to 20 s.', toolCalls: [], stopReason: 'end' },

    { text: 'Still describing.', toolCalls: [], stopReason: 'end' },

  ]);

  const two = makeDeps(t2);

  assert.equal(await agent.runAgentLoop(two.deps, input()), 'Still describing.');

  assert.equal(t2.requests.length, 3);

});



test('script mode: a staged draft with no closing note is not an empty reply, and a repeat propose_script ends the turn', async () => {

  const script = 'Welcome to the forest. Stay on the path through the trees and keep your torch lit tonight.';

  const t = fakeTransport([

    { text: '', toolCalls: [{ id: 'a', name: 'propose_script', arguments: { script } }], stopReason: 'tool_use' },

    { text: '', toolCalls: [{ id: 'b', name: 'propose_script', arguments: { script } }], stopReason: 'tool_use' },

    { text: 'never reached', toolCalls: [], stopReason: 'end' },

  ]);

  const { deps, executed, logs } = makeDeps(t);

  const reply = await agent.runAgentLoop(deps, input({ scriptMode: true, userText: 'Polish this' }));

  assert.equal(reply, '', 'the chat builds the card from the pending proposal');

  assert.equal(executed.length, 1, 'the second propose_script is answered, not restaged');

  assert.equal(t.requests.length, 2);

  assert.equal(t.requests[0].forceTool, 'propose_script');

  assert.equal(t.requests[1].forceTool, undefined);

  assert.equal(logs.length, 1);

  assert.equal(logs[0].error, undefined);

  assert.deepEqual(

    logs[0].toolCalls.map((c) => c.ok),

    [true, true],

  );

});



test('a turn that ran nothing and said nothing is still an empty-reply error', async () => {

  const t = fakeTransport([{ text: '', toolCalls: [], stopReason: 'end' }]);

  await assert.rejects(agent.runAgentLoop(makeDeps(t).deps, input({ userText: 'hello there' })), (err) => {

    assert.equal(err.name, 'AgentError');

    assert.equal(err.kind, 'empty');

    return true;

  });

});



test('the Ollama adapter accumulates tool_calls across NDJSON chunks', async () => {

  const lines = [

    { message: { role: 'assistant', content: '', tool_calls: [{ function: { name: 'split_clip', arguments: { seconds: 12, clip_id: 'c1' } } }] }, done: false },

    { message: { role: 'assistant', content: '', tool_calls: [{ function: { name: 'add_text_clip', arguments: { text: 'Part Two', start_seconds: 12 } } }] }, done: false },

    { message: { role: 'assistant', content: '' }, done: true, done_reason: 'stop', prompt_eval_count: 4670, eval_count: 41 },

  ];

  let sent = null;

  const fetchImpl = async (url, init) => {

    sent = { url, body: JSON.parse(init.body) };

    const encoder = new TextEncoder();

    const stream = new ReadableStream({

      start(controller) {

        for (const line of lines) controller.enqueue(encoder.encode(`${JSON.stringify(line)}\n`));

        controller.close();

      },

    });

    return new Response(stream, { status: 200, headers: { 'Content-Type': 'application/x-ndjson' } });

  };

  const ollama = transport.createOllamaTransport({

    origin: 'http://127.0.0.1:11434',

    model: 'qwen3.5:9b',

    provider: 'local',

    numCtx: 16384,

    think: false,

    temperature: 0.2,

    fetchImpl,

  });

  const res = await ollama.complete({

    system: 'sys',

    messages: [{ role: 'user', content: 'Cut the first clip in half and put a title at the cut' }],

    tools: TOOLS,

    maxReplyTokens: 2048,

  });

  assert.equal(res.stopReason, 'tool_use');

  assert.deepEqual(

    res.toolCalls.map((c) => c.name),

    ['split_clip', 'add_text_clip'],

  );

  assert.deepEqual(res.toolCalls[0].arguments, { seconds: 12, clip_id: 'c1' });

  assert.notEqual(res.toolCalls[0].id, res.toolCalls[1].id);

  assert.deepEqual(res.usage, { promptTokens: 4670, replyTokens: 41 });



  assert.equal(sent.url, 'http://127.0.0.1:11434/api/chat');

  assert.equal(sent.body.options.num_ctx, 16384);

  assert.equal(sent.body.keep_alive, '30m');

  assert.equal('num_gpu' in sent.body.options, false);

  // Full schemas go over the wire - never a slimmed catalog.

  assert.deepEqual(Object.keys(sent.body.tools[0].function.parameters.properties), ['seconds', 'clip_id']);

  assert.equal(sent.body.messages[0].role, 'system');

});



test('the Ollama adapter matches tool results by name and reads a lone <tool_call> block', async () => {

  const bodies = [];

  const fetchImpl = async (_url, init) => {

    bodies.push(JSON.parse(init.body));

    const line = JSON.stringify({

      message: { role: 'assistant', content: '<tool_call>\n{"name":"split_clip","arguments":{"seconds":6}}\n</tool_call>' },

      done: true,

      done_reason: 'stop',

    });

    return new Response(`${line}\n`, { status: 200 });

  };

  const ollama = transport.createOllamaTransport({

    origin: 'http://127.0.0.1:11434',

    model: 'qwen3.5:4b',

    provider: 'local',

    numCtx: 8192,

    think: false,

    temperature: 0.2,

    fetchImpl,

  });

  const res = await ollama.complete({

    system: 'sys',

    messages: [

      { role: 'user', content: 'hi' },

      { role: 'assistant', content: '', toolCalls: [{ id: 'call_0_inspect_timeline', name: 'inspect_timeline', arguments: {} }] },

      { role: 'tool', callId: 'call_0_inspect_timeline', name: 'inspect_timeline', content: '{"ok":true}' },

    ],

    tools: TOOLS,

    maxReplyTokens: 512,

  });

  const wire = bodies[0].messages;

  assert.equal(wire[2].role, 'assistant');

  assert.deepEqual(wire[2].tool_calls[0].function, { name: 'inspect_timeline', arguments: {} });

  assert.equal(wire[3].role, 'tool');

  assert.equal(wire[3].tool_name, 'inspect_timeline');

  assert.equal(res.toolCalls.length, 1);

  assert.equal(res.toolCalls[0].name, 'split_clip');

  assert.deepEqual(res.toolCalls[0].arguments, { seconds: 6 });

  assert.equal(res.text, '');

});



test('the Ollama adapter turns HTTP and connection failures into AgentError, never prose', async () => {

  const bad = transport.createOllamaTransport({

    origin: 'http://127.0.0.1:11434',

    model: 'qwen3.5:9b',

    provider: 'local',

    numCtx: 8192,

    think: false,

    temperature: 0.2,

    fetchImpl: async () => new Response(JSON.stringify({ error: 'model requires more system memory' }), { status: 500 }),

  });

  await assert.rejects(bad.complete({ system: 's', messages: [], tools: [], maxReplyTokens: 10 }), (err) => {

    assert.equal(err.name, 'AgentError');

    assert.equal(err.kind, 'http');

    assert.match(err.message, /more system memory/);

    return true;

  });



  const down = transport.createOllamaTransport({

    origin: 'http://127.0.0.1:11434',

    model: 'qwen3.5:9b',

    provider: 'local',

    numCtx: 8192,

    think: false,

    temperature: 0.2,

    fetchImpl: async () => {

      throw new TypeError('fetch failed');

    },

  });

  await assert.rejects(down.complete({ system: 's', messages: [], tools: [], maxReplyTokens: 10 }), (err) => {

    assert.equal(err.name, 'AgentError');

    assert.equal(err.kind, 'unreachable');

    assert.match(err.message, /ollama serve/);

    return true;

  });

});



test('the CLI adapter treats done left out as "call me again" while actions remain', async () => {

  const prompts = [];

  const bridge = {

    runAgent: async ({ prompt }) => {

      prompts.push(prompt);

      return prompts.length === 1

        ? { ok: true, text: '{"say":"Splitting now.","actions":[{"tool":"split_clip","args":{"seconds":12}}]}' }

        : { ok: true, text: '{"say":"Done - split at 12 s.","actions":[],"done":true}' };

    },

  };

  const cli = transport.createCliTransport({

    backend: 'claude',

    model: 'claude-opus-5',

    provider: 'claude',

    maxRounds: 16,

    bridge,

  });

  const first = await cli.complete({

    system: 'sys',

    messages: [{ role: 'user', content: 'Cut the first clip in half' }],

    tools: TOOLS,

    maxReplyTokens: 2048,

  });

  assert.equal(first.stopReason, 'tool_use');

  assert.equal(first.toolCalls[0].name, 'split_clip');

  assert.equal(first.text, 'Splitting now.');



  const second = await cli.complete({

    system: 'sys',

    messages: [

      { role: 'user', content: 'Cut the first clip in half' },

      { role: 'assistant', content: 'Splitting now.', toolCalls: first.toolCalls },

      { role: 'tool', callId: first.toolCalls[0].id, name: 'split_clip', content: '{"ok":true}' },

    ],

    tools: TOOLS,

    maxReplyTokens: 2048,

  });

  assert.equal(second.stopReason, 'end');

  assert.equal(second.toolCalls.length, 0);

  assert.match(prompts[1], /Results so far:\nYour note: "Splitting now\."\nsplit_clip\({"seconds":12}\) -> {"ok":true}/);

  assert.match(prompts[1], /round 2 of 16/);

});



test('the local catalog is real names with full schemas, expanded by the request', () => {

  const names = new Set(AGENT_TOOLS.map((t) => t.function.name));

  for (const name of catalog.CORE_TOOL_NAMES) assert.ok(names.has(name), `core tool ${name} missing from AGENT_TOOLS`);

  for (const name of Object.keys(catalog.EXPANSION_KEYWORDS)) assert.ok(names.has(name), `expansion ${name} missing from AGENT_TOOLS`);

  const core = new Set(catalog.CORE_TOOL_NAMES);

  for (const name of names) {

    if (core.has(name)) continue;

    assert.ok(Array.isArray(catalog.EXPANSION_KEYWORDS[name]) && catalog.EXPANSION_KEYWORDS[name].length, `${name} has no expansion keywords`);

  }



  const plain = catalog.toolsForRequest('local', 'Cut the first clip in half', false);

  assert.equal(plain.length, catalog.CORE_TOOL_NAMES.length);

  assert.ok(plain.every((t) => Object.keys(t.function.parameters).length > 0));



  const trailer = catalog.toolsForRequest('local', 'Make me a trailer for this', false).map((t) => t.function.name);

  assert.ok(trailer.includes('build_trailer'));

  assert.ok(!trailer.includes('set_canvas'));



  const script = catalog.toolsForRequest('local', 'Polish this voiceover', true);

  assert.deepEqual(new Set(script.map(t => t.function.name)), new Set(['propose_script', 'list_voices', 'transcribe_media']));



  assert.equal(catalog.toolsForRequest('claude', 'anything', false).length, AGENT_TOOLS.length);

  assert.equal(catalog.toolsForRequest('ollama', 'hello', false).length, 0);

});



test('the script addendum rides on the static prompt only in script mode', () => {

  const plain = agent.buildSystemPrompt(false);

  const scripted = agent.buildSystemPrompt(true, { targetSeconds: 40 });

  assert.doesNotMatch(plain, /SCRIPT MODE/);

  assert.match(plain, /For "professional" or "clean" cuts/);

  assert.match(scripted, /^SCRIPT MODE\. Write the spoken voiceover/m);

  assert.match(scripted, /Target length: 40s \(~100 words\)/);

  assert.ok(scripted.startsWith(plain));

});



 test('local context is per request and does not multiply server slots', () => {

  const plan = agent.planLocalWindow({ system: 'x'.repeat(20000), tools: [], projectContext: '', history: [], userText: 'hello', maxReplyTokens: 1024 });

  assert.equal(plan.numCtx, 8192);

  assert.throws(() => agent.planLocalWindow({ system: 'x'.repeat(200000), tools: [], projectContext: '', history: [], userText: 'hello', maxReplyTokens: 2048 }), /too large/);

});


test('bundled assistant exposes all 37 editing tools with intact required fields', () => {
  const offered = catalog.toolsForRequest('builtin', 'Help with the project', false);
  assert.deepEqual(offered.map(t => t.function.name), AGENT_TOOLS.map(t => t.function.name));
  for (const t of offered) {
    const original = AGENT_TOOLS.find(o => o.function.name === t.function.name);
    assert.deepEqual(t.function.parameters.required, original.function.parameters.required);
    assert.deepEqual(Object.keys(t.function.parameters.properties), Object.keys(original.function.parameters.properties));
  }
  // A Polish turn is answered as prose and staged by the loop, so it is sent
  // with no tools at all (tests/builtin-polish-route.test.cjs).
  assert.deepEqual(catalog.toolsForRequest('builtin', 'Polish this', true), []);
});
