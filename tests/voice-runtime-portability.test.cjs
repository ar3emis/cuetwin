const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { inspectVoiceRoot, getVoiceRoot } = require('../electron/voiceRuntime.cjs');
const { requirementsForTarget } = require('../electron/voiceRuntimeInstall.cjs');
const { voiceProcessEnv } = require('../electron/voiceProcessEnv.cjs');

test('partial model downloads are never reported as ready', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cuetwin-voice-ready-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  function put(file) { fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true }); fs.writeFileSync(path.join(root, file), 'test'); }
  for (const file of ['backend/server.py', 'backend/venv/Scripts/python.exe', 'backend/venv/pyvenv.cfg',
    'qwen3_service.py', 'qwenvenv/Scripts/python.exe', 'qwenvenv/pyvenv.cfg', 'models/Qwen3-TTS-12Hz-1.7B-Base/config.json']) put(file);
  assert.equal(inspectVoiceRoot(root).ready, false);
  assert.ok(inspectVoiceRoot(root).missing.some(file => file.endsWith('model.safetensors')));
  for (const file of ['model.safetensors', 'tokenizer_config.json', 'vocab.json', 'merges.txt',
    'speech_tokenizer/config.json', 'speech_tokenizer/model.safetensors']) put(`models/Qwen3-TTS-12Hz-1.7B-Base/${file}`);
  assert.equal(inspectVoiceRoot(root).ready, false, 'Cloning also requires offline transcription');
  for (const file of ['model.bin', 'config.json', 'tokenizer.json']) put(`models/whisper/large-v3/${file}`);
  assert.equal(inspectVoiceRoot(root).ready, true);
});
test('CPU setup excludes CUDA-pinned packages while preserving engine requirements', () => {
  const output = requirementsForTarget('torch==2.6.0+cu124\r\ntorchaudio==2.6.0+cu124\r\nnvidia-cublas-cu12==12.9\r\nqwen-tts==0.1.1\r\nfastapi==0.141.1');
  assert.equal(output, 'qwen-tts==0.1.1\nfastapi==0.141.1');
});
test('Python voice subprocesses inherit packaged FFmpeg without changing system PATH', t => {
  const resources = fs.mkdtempSync(path.join(os.tmpdir(), 'cuetwin-voice-env-'));
  t.after(() => fs.rmSync(resources, { recursive: true, force: true }));
  fs.mkdirSync(path.join(resources, 'ffmpeg'));
  fs.writeFileSync(path.join(resources, 'ffmpeg', 'ffmpeg.exe'), 'test');
  const parent = { Path: 'system-path' };
  const env = voiceProcessEnv('voice-root', parent, resources);
  assert.equal(env.Path, `${path.join(resources, 'ffmpeg')}${path.delimiter}system-path`);
  assert.equal(parent.Path, 'system-path');
  assert.equal(env.PATH, undefined);
  assert.equal(env.HF_HOME, path.join('voice-root', 'models', 'hf'));
});
test('isolated user data never searches the owner voice library', t => {
  const keys = ['CUETWIN_USER_DATA', 'CUETWIN_DATA_ROOT', 'CUETWIN_VOICE_ROOT', 'DOPPELCUT_VOICE_ROOT'];
  const saved = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  t.after(() => { for (const key of keys) { if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key]; } });
  const isolated = path.join(os.tmpdir(), 'cuetwin-isolated-profile');
  process.env.CUETWIN_USER_DATA = isolated;
  for (const key of keys.slice(1)) delete process.env[key];
  assert.equal(getVoiceRoot(), path.join(isolated, 'voice-runtime'));
});
