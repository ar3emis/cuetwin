/**
 * One local provider, model chosen by VRAM, and the bridge that reports it.
 * Run: node --test tests/local-model-config.test.cjs
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { transformSync } = require('esbuild');

const root = path.join(__dirname, '..');

function loadConfig() {
  const m = { exports: {} };
  new Function(
    'module',
    'exports',
    transformSync(fs.readFileSync(path.join(root, 'src/ai/config.ts'), 'utf8'), { loader: 'ts', format: 'cjs' }).code,
  )(m, m.exports);
  return m.exports;
}

/** Minimal Storage stand-in so load/save can run outside a browser. */
function fakeLocalStorage(seed = {}) {
  const store = new Map(Object.entries(seed));
  return {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  };
}

const cfg = loadConfig();

test('ollamaOrigin strips /v1 with or without a trailing slash', () => {
  assert.equal(cfg.ollamaOrigin('http://127.0.0.1:11434/v1'), 'http://127.0.0.1:11434');
  assert.equal(cfg.ollamaOrigin('http://127.0.0.1:11434/v1/'), 'http://127.0.0.1:11434');
  assert.equal(cfg.ollamaOrigin('http://127.0.0.1:11434'), 'http://127.0.0.1:11434');
  assert.equal(cfg.ollamaOrigin('http://127.0.0.1:11434/'), 'http://127.0.0.1:11434');
  assert.equal(cfg.ollamaOrigin(''), 'http://127.0.0.1:11434');
  // Only a path *ending* in /v1 is the OpenAI shim; a host named v1 is not.
  assert.equal(cfg.ollamaOrigin('http://v1.example.com:11434'), 'http://v1.example.com:11434');
});

test('local model preference and tiers are the two models that drive tools on a 16 GB GPU', () => {
  assert.deepEqual(cfg.LOCAL_MODEL_PREFERENCE, ['qwen3.5:9b', 'qwen3.5:4b']);
  assert.deepEqual(
    cfg.LOCAL_MODEL_TIERS.map((t) => ({ ...t })),
    [
      { model: 'qwen3.5:9b', needMiB: 7000 },
      { model: 'qwen3.5:4b', needMiB: 4200 },
    ],
  );
});

test('pickLocalModel: preferred when it fits, else the best tier that fits, else the smallest', () => {
  assert.equal(cfg.pickLocalModel(9000, 'qwen3.5:9b'), 'qwen3.5:9b');
  assert.equal(cfg.pickLocalModel(5000, 'qwen3.5:9b'), 'qwen3.5:4b');
  assert.equal(cfg.pickLocalModel(3000, 'qwen3.5:9b'), 'qwen3.5:4b');
  assert.equal(cfg.pickLocalModel(9000), 'qwen3.5:9b');
  assert.equal(cfg.pickLocalModel(4200), 'qwen3.5:4b');
  assert.equal(cfg.pickLocalModel(100), 'qwen3.5:4b');
  // Unknown free memory: never second-guess the user's pick.
  assert.equal(cfg.pickLocalModel(null, 'qwen3.5:9b'), 'qwen3.5:9b');
  assert.equal(cfg.pickLocalModel(null), 'qwen3.5:9b');
  // A model outside the tier table has no measured footprint; keep it.
  assert.equal(cfg.pickLocalModel(2000, 'qwen3:8b'), 'qwen3:8b');
});

test('pickLocalModel credits a resident model its own VRAM back', () => {
  // nvidia-smi counts the loaded 9b as used; free alone would demote it every turn.
  const resident = [{ model: 'qwen3.5:9b', sizeVramMiB: 5600 }];
  assert.equal(cfg.pickLocalModel(3000, 'qwen3.5:9b', { resident }), 'qwen3.5:9b');
  assert.equal(cfg.pickLocalModel(3000, 'qwen3.5:9b'), 'qwen3.5:4b');
  assert.equal(cfg.pickLocalModel(3000, undefined, { resident }), 'qwen3.5:9b');
  // Mostly spilled to the CPU: only the GPU share counts, and it is not enough.
  assert.equal(cfg.pickLocalModel(1000, 'qwen3.5:9b', { resident: [{ model: 'qwen3.5:9b', sizeVramMiB: 2000 }] }), 'qwen3.5:4b');
  // Another model being resident does not make the preferred one fit.
  assert.equal(cfg.pickLocalModel(3000, 'qwen3.5:9b', { resident: [{ model: 'qwen3.5:4b', sizeVramMiB: 3300 }] }), 'qwen3.5:4b');
});

test('pickLocalModel never names a tier that is not installed', () => {
  const only9b = { installed: ['qwen3.5:9b'] };
  // Squeezed VRAM with only the 9b pulled: the 4b would 404, so the 9b runs slowly instead.
  assert.equal(cfg.pickLocalModel(5000, 'qwen3.5:9b', only9b), 'qwen3.5:9b');
  assert.equal(cfg.pickLocalModel(100, 'qwen3.5:9b', only9b), 'qwen3.5:9b');
  assert.equal(cfg.pickLocalModel(100, undefined, only9b), 'qwen3.5:9b');
  assert.equal(cfg.pickLocalModel(5000, 'qwen3.5:9b', { installed: ['qwen3.5:9b', 'qwen3.5:4b'] }), 'qwen3.5:4b');
  assert.equal(cfg.pickLocalModel(9000, undefined, { installed: ['qwen3.5:4b'] }), 'qwen3.5:4b');
  assert.equal(cfg.pickLocalModel(null, undefined, { installed: ['qwen3.5:4b'] }), 'qwen3.5:4b');
  // An empty list means Ollama could not be asked, not that nothing is pulled.
  assert.equal(cfg.pickLocalModel(5000, 'qwen3.5:9b', { installed: [] }), 'qwen3.5:4b');
  // A pick outside the tier table is still trusted.
  assert.equal(cfg.pickLocalModel(2000, 'qwen3:8b', only9b), 'qwen3:8b');
});

test('listResidentOllamaModels reads /api/ps into MiB from the chat origin', async () => {
  const urls = [];
  const realFetch = global.fetch;
  global.fetch = async (url) => {
    urls.push(String(url));
    return {
      ok: true,
      json: async () => ({
        models: [
          { name: 'qwen3.5:9b', model: 'qwen3.5:9b', size: 6_000_000_000, size_vram: 5872 * 1024 * 1024 },
          { name: 'nomic-embed-text:latest', size: 300_000_000 },
        ],
      }),
    };
  };
  try {
    const resident = await cfg.listResidentOllamaModels('http://127.0.0.1:11434/v1');
    assert.deepEqual(resident, [
      { model: 'qwen3.5:9b', sizeVramMiB: 5872 },
      { model: 'nomic-embed-text:latest', sizeVramMiB: 0 },
    ]);
  } finally {
    global.fetch = realFetch;
  }
  assert.equal(urls[0], 'http://127.0.0.1:11434/api/ps');

  global.fetch = async () => {
    throw new TypeError('fetch failed');
  };
  try {
    assert.deepEqual(await cfg.listResidentOllamaModels(), []);
  } finally {
    global.fetch = realFetch;
  }
});

test("'ollama' is an alias of 'local'; 'custom' is never the local provider", () => {
  assert.equal(cfg.normalizeProvider('ollama'), 'local');
  assert.equal(cfg.normalizeProvider('local'), 'local');
  assert.equal(cfg.normalizeProvider(undefined), 'builtin');
  assert.equal(cfg.isLocalProvider({ provider: 'local' }), true);
  assert.equal(cfg.isLocalProvider({ provider: 'ollama' }), true);
  assert.equal(cfg.isLocalProvider({ provider: 'custom', baseUrl: 'http://127.0.0.1:11434/v1' }), false);
  assert.equal(cfg.isLocalProvider({ provider: 'openai' }), false);
  assert.equal(cfg.providerNeedsKey('custom', 'cli'), true);
  assert.equal(cfg.providerNeedsKey('local', 'cli'), false);
  assert.equal(cfg.providerNeedsKey('ollama', 'cli'), false);
});

test("saved provider 'ollama' loads as 'local' and keeps its model and endpoint", () => {
  const saved = { provider: 'ollama', model: 'qwen3.5:4b', baseUrl: 'http://127.0.0.1:11434/v1', effort: 'low' };
  global.localStorage = fakeLocalStorage({ cuetwin_ai_settings: JSON.stringify(saved) });
  try {
    const s = cfg.loadAISettings();
    assert.equal(s.provider, 'local');
    assert.equal(s.model, 'qwen3.5:4b');
    assert.equal(s.baseUrl, 'http://127.0.0.1:11434/v1');
    assert.equal(s.effort, 'low');
  } finally {
    delete global.localStorage;
  }
});

test('warmOllama uses the minimum chat context without allocating a large idle cache', async () => {
  const calls = [];
  const realFetch = global.fetch;
  global.fetch = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    return { ok: true, json: async () => ({}) };
  };
  try {
    await cfg.warmOllama('qwen3.5:9b', 'http://127.0.0.1:11434/v1');
  } finally {
    global.fetch = realFetch;
  }
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'http://127.0.0.1:11434/api/chat');
  assert.equal(calls[0].body.model, 'qwen3.5:9b');
  assert.deepEqual(calls[0].body.messages, []);
  assert.equal(calls[0].body.keep_alive, '30m');
  assert.equal(calls[0].body.options.num_ctx, 8192);
  assert.equal('num_gpu' in calls[0].body.options, false);
});

test('showOllamaModel POSTs /api/show {name} and reports capabilities', async () => {
  const calls = [];
  const realFetch = global.fetch;
  global.fetch = async (url, init) => {
    calls.push({ url, method: init.method, body: JSON.parse(init.body) });
    return { ok: true, json: async () => ({ capabilities: ['completion', 'tools'] }) };
  };
  try {
    const shown = await cfg.showOllamaModel('qwen3.5:9b');
    assert.deepEqual(shown, { capabilities: ['completion', 'tools'] });
  } finally {
    global.fetch = realFetch;
  }
  assert.equal(calls[0].url, 'http://127.0.0.1:11434/api/show');
  assert.equal(calls[0].method, 'POST');
  assert.deepEqual(calls[0].body, { name: 'qwen3.5:9b' });
});

test('listOllamaModelDetails turns /api/tags bytes into MiB and keeps capabilities', async () => {
  const realFetch = global.fetch;
  global.fetch = async () => ({
    ok: true,
    json: async () => ({
      models: [
        { name: 'qwen3.5:9b', size: 6594 * 1024 * 1024, capabilities: ['completion', 'tools'] },
        { name: 'glm-5.2:cloud', size: 0 },
      ],
    }),
  });
  try {
    const details = await cfg.listOllamaModelDetails();
    assert.deepEqual(details, [
      { name: 'qwen3.5:9b', sizeMiB: 6594, capabilities: ['completion', 'tools'] },
      { name: 'glm-5.2:cloud', sizeMiB: null, capabilities: null },
    ]);
  } finally {
    global.fetch = realFetch;
  }
});

test('the bridge exposes gpuMemory / appendAgentLog / readLastAgentLog end to end', () => {
  const preload = fs.readFileSync(path.join(root, 'electron/preload.cjs'), 'utf8');
  const main = fs.readFileSync(path.join(root, 'electron/main.cjs'), 'utf8');
  const types = fs.readFileSync(path.join(root, 'src/types.ts'), 'utf8');
  for (const [name, channel] of [
    ['gpuMemory', 'gpu:memory'],
    ['appendAgentLog', 'agentlog:append'],
    ['readLastAgentLog', 'agentlog:readLast'],
  ]) {
    assert.ok(preload.includes(`${name}:`) && preload.includes(`'${channel}'`), `preload exposes ${name} on ${channel}`);
    assert.ok(main.includes(`ipcMain.handle('${channel}'`), `main handles ${channel}`);
    assert.ok(new RegExp(`^\\s+${name}: \\(`, 'm').test(types), `window.cuetwin types ${name}`);
  }
  assert.ok(main.includes('--query-gpu=memory.total,memory.used,memory.free'), 'asks nvidia-smi for total/used/free');
  assert.ok(main.includes('--format=csv,noheader,nounits'), 'plain CSV numbers');
  assert.ok(/logs', 'agent\.jsonl'/.test(main), 'log lives at <dataRoot>/logs/agent.jsonl');
});

test('the picker greys out models without tool support or without room on the GPU', () => {
  const picker = fs.readFileSync(path.join(root, 'src/components/ModelPicker.tsx'), 'utf8');
  assert.ok(picker.includes('showOllamaModel('), 'asks /api/show per installed model');
  assert.ok(picker.includes("includes('tools')"), 'gates on the tools capability');
  assert.ok(picker.includes('gpu.totalMiB - VRAM_HEADROOM_MIB'), 'gates on size against total VRAM minus headroom');
  assert.ok(picker.includes('VRAM_HEADROOM_MIB = 3000'));
  assert.ok(picker.includes('window.cuetwin?.gpuMemory'), 'reads live VRAM when the bridge has it');
  assert.ok(picker.includes('disabled={m.disabled}'), 'unusable entries are disabled, not hidden');
  assert.ok(!/=== 'ollama'/.test(picker), 'no second local provider id in the picker');
  assert.ok(!/DeepSeek \/ Cursor/.test(picker));
});
