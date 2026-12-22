const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const voiceScripts = require('./voiceScripts.cjs');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cuetwin-elevenlabs-test-'));
const calls = [];
let response = () => new Response(JSON.stringify({ character_count: 12, character_limit: 100, tier: 'test' }), {
  status: 200, headers: { 'Content-Type': 'application/json' },
});
const sandbox = {
  module: { exports: {} },
  require: (name) => name === 'electron' ? {
    app: { getPath: () => root },
    safeStorage: {
      isEncryptionAvailable: () => true,
      encryptString: (value) => Buffer.from(`encrypted:${value}`),
      decryptString: (value) => value.toString().replace(/^encrypted:/, ''),
    },
  } : require(name),
  Buffer, AbortSignal, URLSearchParams, Response,
  fetch: async (url, init) => { calls.push({ url, init }); return response(url, init); },
};
vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'elevenLabs.cjs'), 'utf8'), sandbox);
const elevenLabs = sandbox.module.exports;

test.after(() => {
  if (path.dirname(root) === os.tmpdir()) fs.rmSync(root, { recursive: true, force: true });
});

test('stores the key encrypted after validating the account', async () => {
  const result = await elevenLabs.saveKey('private-key');
  assert.equal(result.connected, true);
  assert.equal(calls[0].url, 'https://api.elevenlabs.io/v1/user/subscription');
  assert.equal(calls[0].init.headers['xi-api-key'], 'private-key');
  assert.equal(fs.readFileSync(path.join(root, 'elevenlabs-key.bin'), 'utf8'), 'encrypted:private-key');
  const usage = await elevenLabs.subscription();
  assert.equal(usage.remaining, 88);
});

test('maps speech controls and writes generated audio with actual cost', async () => {
  response = () => new Response(Buffer.from([0x49, 0x44, 0x33, 0x01]), {
    status: 200, headers: { 'character-cost': '24', 'request-id': 'request123' },
  });
  const outputPath = path.join(root, 'take.mp3');
  const result = await elevenLabs.generate({
    voiceId: 'voice123', text: 'Hello', outputPath,
    options: {
      modelId: 'eleven_multilingual_v2', outputFormat: 'mp3_44100_128',
      voiceSettings: { stability: 0.4, similarityBoost: 0.8, style: 0.2, speed: 1.1, speakerBoost: true },
      dictionaries: [{ id: 'dict1', versionId: 'ver1' }], previousRequestIds: 'old1, old2',
    },
  });
  assert.equal(result.creditCost, 24);
  assert.equal(result.requestId, 'request123');
  assert.deepEqual([...fs.readFileSync(outputPath)], [0x49, 0x44, 0x33, 0x01]);
  const request = calls.at(-1);
  assert.match(request.url, /\/v1\/text-to-speech\/voice123\?output_format=mp3_44100_128$/);
  const body = JSON.parse(request.init.body);
  assert.equal(body.voice_settings.speed, 1.1);
  assert.equal(body.pronunciation_dictionary_locators[0].pronunciation_dictionary_id, 'dict1');
  assert.deepEqual(body.previous_request_ids, ['old1', 'old2']);
});

test('preserves billing status even when the saved key authenticates successfully', async () => {
  response = () => new Response(JSON.stringify({
    tier: 'starter', status: 'past_due', has_open_invoices: true,
    character_count: 34257, character_limit: 34257,
  }), { status: 200 });
  const usage = await elevenLabs.subscription();
  assert.equal(usage.status, 'past_due');
  assert.equal(usage.hasOpenInvoices, true);
  assert.equal(usage.remaining, 0);
  assert.equal(elevenLabs.connection().connected, true, 'billing problems must not erase a valid key');
});

test('music uses the saved key, instrumental API and requested duration with cancellation', async () => {
  response = () => new Response(Buffer.from('music-audio'), { headers: { 'song-id': 'song123', 'request-id': 'music123' } });
  const outputPath = path.join(root, 'music.mp3');
  const controller = new AbortController();
  const result = await elevenLabs.generateMusic({ prompt: 'Warm piano', durationMs: 10000, outputPath, signal: controller.signal });
  const call = calls.at(-1);
  assert.equal(call.url, 'https://api.elevenlabs.io/v1/music?output_format=mp3_44100_128');
  assert.equal(call.init.headers['xi-api-key'], 'private-key');
  assert.deepEqual(JSON.parse(call.init.body), { prompt: 'Warm piano', music_length_ms: 10000, model_id: 'music_v2_5', force_instrumental: true });
  assert.equal(result.songId, 'song123'); assert.equal(result.requestId, 'music123');
  assert.equal(fs.readFileSync(outputPath, 'utf8'), 'music-audio');
  controller.abort(); assert.equal(call.init.signal.aborted, true);
  await assert.rejects(elevenLabs.generateMusic({ prompt: 'piano', durationMs: 1, outputPath }), /between 3 seconds/);
  response = () => new Response(JSON.stringify({ detail: { message: 'Music permission required' } }), { status: 403 });
  await assert.rejects(elevenLabs.generateMusic({ prompt: 'piano', durationMs: 3000, outputPath }), /Music permission required/);
});

test('exposes concurrency 429 status so generation can queue the take', async () => {
  response = () => new Response(JSON.stringify({ detail: { message: 'Too many concurrent requests.' } }), {
    status: 429, headers: { 'Content-Type': 'application/json' },
  });
  await assert.rejects(elevenLabs.generate({
    voiceId: 'voice123', text: 'Hello', outputPath: path.join(root, 'blocked.mp3'),
  }), error => error.status === 429 && /concurrent requests/i.test(error.message));
});

test('omits unsupported v3 controls and request stitching in zero retention mode', () => {
  const body = elevenLabs.speechBody('Line', {
    modelId: 'eleven_v3', zeroRetention: true, previousRequestIds: 'old1',
    voiceSettings: { stability: 0.5, similarityBoost: 0.8, speed: 1.2, style: 1, speakerBoost: true },
  });
  assert.equal(body.voice_settings.speed, undefined);
  assert.equal(body.voice_settings.style, undefined);
  assert.equal(body.previous_request_ids, undefined);
});

test('maps CueTwin pause chips without saving control tags as spoken words', () => {
  const standard = elevenLabs.prepareText('Hello [P 0.5] world.', 'eleven_multilingual_v2');
  assert.equal(standard.requestText, 'Hello <break time="0.5s" /> world.');
  assert.equal(standard.spokenText, 'Hello world.');
  const v3 = elevenLabs.prepareText('[whispers] Hello [P 1.5] world.', 'eleven_v3');
  assert.equal(v3.requestText, '[whispers] Hello [pause] world.');
  assert.equal(v3.spokenText, 'Hello world.');
  assert.equal(elevenLabs.prepareText('Say [brackets] aloud.', 'eleven_multilingual_v2').spokenText, 'Say [brackets] aloud.');
});

test('loads preset, account, and saved library voices with usage', async () => {
  const json = (data) => new Response(JSON.stringify(data), { status: 200, headers: { 'Content-Type': 'application/json' } });
  response = (url) => {
    if (url.includes('/user/subscription')) return json({ tier: 'creator', character_count: 25, character_limit: 100 });
    if (url.includes('/v1/models')) return json([{ model_id: 'eleven_v3', name: 'Eleven v3', can_do_text_to_speech: true }]);
    if (url.includes('/pronunciation-dictionaries')) return json({ pronunciation_dictionaries: [], has_more: false });
    if (url.includes('voice_type=default')) return json({ voices: [{ voice_id: 'preset1', name: 'Preset' }], has_more: false });
    if (url.includes('voice_type=non-community')) return json({ voices: [{ voice_id: 'mine1', name: 'Mine', category: 'professional', fine_tuning: { state: {} } }], has_more: false });
    if (url.includes('voice_type=community')) return json({ voices: [{ voice_id: 'library1', name: 'Saved' }], has_more: false });
    throw new Error(`Unexpected request: ${url}`);
  };
  const catalog = await elevenLabs.catalog();
  assert.deepEqual(Array.from(catalog.voices, (voice) => voice.group), ['preset', 'mine', 'library']);
  assert.equal(catalog.usage.remaining, 75);
  assert.equal(catalog.models[0].id, 'eleven_v3');
  assert.deepEqual(Object.keys(catalog.voices[1].fineTuningState), []);
  assert.equal(catalog.voices[0].fineTuningState, null);
});

test('keeps only the spoken script and provider metadata in the recovery manifest', () => {
  const audioPath = path.join(root, 'spoken.mp3');
  const generation = {
    kind: 'voice', script: 'Hello world.', scriptScope: 'clip', scriptSource: 'generated',
    voiceId: 'mine1', provider: 'elevenlabs', modelId: 'eleven_v3', requestId: 'request123', creditCost: 24,
  };
  const placed = {
    clip: { id: 'clip1', voiceGeneration: generation },
    asset: { id: 'asset1', voiceGeneration: generation },
  };
  const job = { id: 'job1', voiceId: 'mine1', provider: 'elevenlabs', text: '[whispers] Hello [P 1.5] world.', spokenText: 'Hello world.' };
  assert.equal(voiceScripts.takeScript(job), 'Hello world.');
  voiceScripts.writeScriptManifest(audioPath, placed, job);
  const recovered = voiceScripts.readScriptManifest(audioPath);
  assert.equal(recovered.script, 'Hello world.');
  assert.equal(recovered.provider, 'elevenlabs');
  assert.equal(recovered.creditCost, 24);
});
