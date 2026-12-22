const { app, BrowserWindow } = require('electron');
const { buildSync } = require('esbuild');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cuetwin-regen-selection-'));
app.setPath('userData', profile);
let bundle = buildSync({
  stdin: { resolveDir: path.resolve(__dirname, '..'), sourcefile: 'regen-test.tsx', loader: 'tsx', contents: `
    import React from 'react';
    import { createRoot } from 'react-dom/client';
    import { VoiceCloneTab } from './src/components/VoiceCloneTab';
    import { useProjectStore } from './src/store/projectStore';
    import { ELEVENLABS_DEFAULTS, ELEVENLABS_KEY_CHANGED } from './src/media/elevenLabs';
    localStorage.setItem('cuetwin_voice_provider', 'elevenlabs');
    localStorage.setItem('cuetwin_opened_path', 'C:/test/project.cuetwin.json');
    localStorage.setItem('cuetwin_elevenlabs_voice_prefs', JSON.stringify({ ...ELEVENLABS_DEFAULTS, voiceId: 'pro' }));
    const pro = { id: 'pro', name: 'Sameek Pro', category: 'professional', group: 'mine', fineTuningState: {}, labels: {}, settings: null };
    const bella = { id: 'bella', name: 'Bella', category: 'premade', group: 'preset', labels: {}, settings: null };
    window.catalog = { voices: [bella, pro], models: [{ id: 'eleven_multilingual_v2', name: 'v2', languages: [] }], dictionaries: [], usage: { remaining: 100 } };
    window.queued = [];
    window.cuetwin = {
      elevenLabsCatalog: async () => ({ ok: true, ...window.catalog }),
      listVoiceJobs: async () => [], onVoiceJob: () => () => {},
      voiceEngineState: async () => ({ status: 'idle' }),
      enqueueVoiceJob: async payload => { window.queued.push(payload); return { ok: false, error: 'Provider refused test request' }; },
    };
    window.fetch = async () => new Response(JSON.stringify({ voices: [], default: '' }));
    const clip = { id: 'clip', assetId: 'asset', kind: 'audio', trackId: 'audio', name: 'Bella line', startFrame: 120, durationFrames: 120, trimBefore: 0, volume: 1,
      voiceGeneration: { kind: 'voice', scriptScope: 'clip', script: 'Keep these exact words.', voiceId: 'bella', voiceName: 'Bella', provider: 'elevenlabs' } };
    useProjectStore.setState({ clips: [clip], assets: [{ id: 'asset', kind: 'audio', durationFrames: 120 }], tracks: [{ id: 'audio', kind: 'audio' }], selectedClipId: 'clip', selectedClipIds: ['clip'], activeSequenceId: 'seq' });
    window.refreshCatalog = () => window.dispatchEvent(new Event(ELEVENLABS_KEY_CHANGED));
    window.store = useProjectStore;
    createRoot(document.getElementById('root')).render(<VoiceCloneTab />);
  ` },
  bundle: true, write: false, format: 'iife', platform: 'browser',
}).outputFiles[0].text;
let installedRuntime = '';
if (process.argv.includes('--installed')) {
  const asar = require('@electron/asar');
  const archive = path.join(process.env.LOCALAPPDATA, 'Programs/CueTwin/resources/app.asar');
  const html = asar.extractFile(archive, path.join('dist', 'index.html')).toString();
  const renderer = asar.extractFile(archive, path.join('dist', html.match(/src="\.\/([^\"]+\.js)"/)[1])).toString();
  const boot = renderer.search(/const \w+=window\.location\.hash\.startsWith\("#overlay-render"\)/);
  if (boot < 0) throw Error('Installed renderer entry point changed; inspect before testing');
  const rootModule = renderer.slice(boot).match(/(\w+)\.createRoot\(document.getElementById/)[1];
  installedRuntime = renderer.slice(0, boot) + ';window.__cueRuntime={React:b,createRoot:' + rootModule + '.createRoot,VoiceCloneTab:wie,store:q};void 0;';
  const fixture = fs.readFileSync(__filename, 'utf8').match(/contents: `([\s\S]*?)` },/)[1]
    .replace("import React from 'react';", 'const React = window.__cueRuntime.React;')
    .replace("import { createRoot } from 'react-dom/client';", 'const createRoot = window.__cueRuntime.createRoot;')
    .replace("import { VoiceCloneTab } from './src/components/VoiceCloneTab';", 'const VoiceCloneTab = window.__cueRuntime.VoiceCloneTab;')
    .replace("import { useProjectStore } from './src/store/projectStore';", 'const useProjectStore = window.__cueRuntime.store;');
  bundle = buildSync({ stdin: { resolveDir: path.resolve(__dirname, '..'), sourcefile: 'installed-regen-test.tsx', loader: 'tsx', contents: fixture }, bundle: true, write: false, format: 'iife', platform: 'browser' }).outputFiles[0].text;
}
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, webPreferences: { offscreen: true, backgroundThrottling: false } });
  win.webContents.on('console-message', (_e, _l, message) => { if (/Error|error/.test(message)) console.error(message); });
  try {
    const html = path.join(profile, 'test.html');
    fs.writeFileSync(html, '<div id="root"></div>');
    await win.loadFile(html);
    if (installedRuntime) await win.webContents.executeJavaScript(installedRuntime);
    await win.webContents.executeJavaScript(bundle);
    console.log(await win.webContents.executeJavaScript(`(async () => {
      const waitFor = async predicate => { for (let i = 0; i < 100; i++) { if (predicate()) return; await new Promise(r => setTimeout(r, 20)); } throw Error('UI wait timed out'); };
      const check = (ok, message) => { if (!ok) throw Error(message); };
      const regenerate = () => [...document.querySelectorAll('button')].find(b => b.textContent === 'Regenerate');
      await waitFor(() => document.body.textContent.includes('no completed professional voice training'));
      check(document.querySelector('.voice-take-banner').textContent.includes('Current audio: Bella. Next take: Sameek Pro.'), 'Current and requested voices are confused');
      regenerate().click();
      await waitFor(() => document.querySelector('.voice-take-banner [role="alert"]'));
      check(window.queued.length === 0, 'Untrained clone sent a paid request');
      check(window.store.getState().clips[0].voiceGeneration.voiceId === 'bella', 'Failure relabelled the old audio');
      window.catalog.voices[1].fineTuningState = { eleven_multilingual_v2: 'fine_tuned' };
      window.refreshCatalog();
      await waitFor(() => ![...document.querySelectorAll('.eleven-voice-settings [role="alert"]')].some(e => e.textContent.includes('no completed professional voice training')));
      await new Promise(r => setTimeout(r, 80));
      regenerate().click();
      await waitFor(() => window.queued.length === 1);
      check(window.queued[0].voiceId === 'pro' && window.queued[0].replaceClipId === 'clip', 'Regenerate used old take voice or lost replacement');
      check(window.queued[0].text === 'Keep these exact words.', 'Saved per-clip script changed');
      await waitFor(() => document.querySelector('.voice-take-banner').textContent.includes('Provider refused test request'));
      check(!regenerate().disabled, 'Failure blocked retry');
      regenerate().click();
      await waitFor(() => window.queued.length === 2);
      window.catalog.voices = [window.catalog.voices[0]];
      window.refreshCatalog();
      await waitFor(() => document.body.textContent.includes('selected voice is unavailable'));
      check(JSON.parse(localStorage.getItem('cuetwin_elevenlabs_voice_prefs')).voiceId === 'pro', 'Account refresh silently fell back to Bella');
      regenerate().click();
      await new Promise(r => setTimeout(r, 60));
      check(window.queued.length === 2, 'Missing voice silently generated Bella');
      return 'PASS: training guard, current/next labels, exact script, selected Pro replacement, failed retry, no Bella fallback';
    })()`));
    app.exit(0);
  } catch (error) { console.error(error.stack || error); app.exit(1); }
});
