const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync(require.resolve('../electron/voiceClone.cjs'), 'utf8');

test('Chatterbox readiness uses the backend, without launching GPT-SoVITS on a cold start', async () => {
  const state = {};
  const context = {
    BACKEND_URL: 'backend', F5_URL: 'f5', QWEN_URL: 'qwen', SOVITS_URL: 'sovits',
    SOVITS_PY: 'sovits.exe', QWEN_PY: 'qwen.exe', F5_PY: 'f5.exe',
    setState: patch => Object.assign(state, patch), state,
    ensureBackend: async () => {}, pauseDesignModel: async () => true,
    defaultVoiceEngine: async () => 'chatterbox',
    resolveVoiceEngine: async () => 'chatterbox',
    alive: async url => url === 'backend',
    fs: {existsSync: () => true},
    spawnPy: () => { throw new Error('Chatterbox tried to launch another voice engine'); },
  };
  const routing = source.slice(source.indexOf('function engineUrl('), source.indexOf('async function ensureRunning('));
  const startup = source.slice(source.indexOf('async function startEngines('), source.indexOf('async function shutdown('));
  vm.createContext(context);
  vm.runInContext(`${routing}\n${startup}`, context);
  assert.equal(context.engineUrl('chatterbox'), 'backend');
  const result = await context.startEngines('jameel');
  assert.equal(result.ok, true);
  assert.equal(state.status, 'ready');
});

test('closing an app that adopted running services does not unload another app’s voice', async () => {
  const context={backendProc:{kill:()=>{throw new Error('Shared backend must survive app exit')}},f5Proc:null,sovitsProc:null,qwenProc:null,
    fetch:()=>{throw new Error('Tried to stop an external service')},setState:()=>{},process,spawn:()=>{throw new Error('No owned process should stop')}};
  vm.createContext(context);
  const shutdown=source.slice(source.indexOf('async function shutdown('),source.indexOf('async function releaseModels('));
  const owned=source.slice(source.indexOf('async function stopOwnedVoiceProcesses('),source.indexOf('async function finishVoiceGeneration('));
  vm.runInContext(shutdown+'\n'+owned,context);
  await context.shutdown();
});

test('the editor starts the voice engine as soon as the window can paint', () => {
  const main = fs.readFileSync(require.resolve('../electron/main.cjs'), 'utf8');
  assert.match(main, /voiceClone\.ensureBackend\(\)/);
  assert.match(main, /voiceClone\.warmUp\(\)/);
  assert.match(main, /ready-to-show/);
  assert.doesNotMatch(main, /Do not load CUDA voice models at launch/);
});
