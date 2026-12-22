const { app, BrowserWindow } = require('electron');
const { buildSync } = require('esbuild');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cuetwin-eleven-menu-'));
app.setPath('userData', profile);
const root = path.resolve(__dirname, '..');
const bundle = buildSync({
  stdin: { resolveDir: root, sourcefile: 'eleven-menu-test.tsx', loader: 'tsx', contents: `
    import React, { useState } from 'react';
    import { createRoot } from 'react-dom/client';
    import { ElevenLabsVoiceControls } from './src/components/ElevenLabsVoiceControls';
    import { ELEVENLABS_DEFAULTS } from './src/media/elevenLabs';
    const voice = { id: 'v1', name: 'Sameek', group: 'mine', category: 'cloned', isOwner: true, description: '', previewUrl: '', labels: {}, settings: null };
    const catalog = { voices: [voice], models: [{ id: 'm1', name: 'Model one', description: '', canUseStyle: true, canUseSpeakerBoost: true, maxTextLength: null, languages: [{ id: 'en', name: 'English' }] }, { id: 'm2', name: 'Model two', description: '', canUseStyle: true, canUseSpeakerBoost: true, maxTextLength: null, languages: [] }], dictionaries: [], usage: { tier: 'test', used: 0, limit: 100, remaining: 100, resetAt: null } };
    function App() {
      const [prefs, setPrefs] = useState({ ...ELEVENLABS_DEFAULTS, voiceId: 'v1', modelId: 'm1' });
      const [tick, setTick] = useState(0);
      window.bump = () => setTick(n => n + 1);
      return <ElevenLabsVoiceControls catalog={catalog} usage={{ ...catalog.usage, used: tick }} prefs={prefs} onChange={setPrefs} loading={false} error="" onRefresh={() => {}} textLength={10} lastCost={null} lastRequestId={null} />;
    }
    createRoot(document.getElementById('root')).render(<App />);
  ` },
  bundle: true, write: false, format: 'iife', platform: 'browser',
}).outputFiles[0].text;

app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, webPreferences: { offscreen: true, backgroundThrottling: false } });
  try {
    await win.loadURL('data:text/html,<div id="root"></div>');
    await win.webContents.executeJavaScript(bundle);
    const result = await win.webContents.executeJavaScript(`(async () => {
      const tick = () => new Promise(resolve => setTimeout(resolve, 30));
      await tick();
      const voice = document.querySelector('.eleven-voice-trigger');
      voice.click(); await tick();
      if (!document.querySelector('.eleven-voice-menu')) throw Error('Voice menu did not open');
      window.bump(); await tick();
      if (!document.querySelector('.eleven-voice-menu')) throw Error('Voice menu closed on background update');
      document.querySelector('.eleven-voice-groups button:nth-child(2)').click(); await tick();
      if (!document.querySelector('.eleven-voice-card')) throw Error('Voice list closed on group click');
      voice.click(); await tick();
      const model = document.querySelector('[aria-label="ElevenLabs speech model"]');
      model.click(); await tick();
      if (!document.querySelector('.eleven-select-menu')) throw Error('Model menu did not open');
      window.bump(); await tick();
      if (!document.querySelector('.eleven-select-menu')) throw Error('Model menu closed on background update');
      document.querySelectorAll('.eleven-select-menu li')[1].click(); await tick();
      if (!model.textContent.includes('Model two')) throw Error('Model selection failed');
      return 'voice and model menus survived async rerenders and selected normally';
    })()`);
    console.log(result);
    app.exit(0);
  } catch (error) {
    console.error(error.stack || error);
    app.exit(1);
  }
}).catch(error => { console.error(error.stack || error); app.exit(1); });
