const { app, BrowserWindow } = require('electron');
const { buildSync } = require('esbuild');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cuetwin-eleven-settings-'));
app.setPath('userData', profile);
const bundle = buildSync({
  stdin: { resolveDir: path.resolve(__dirname, '..'), sourcefile: 'eleven-settings-test.tsx', loader: 'tsx', contents: `
    import React from 'react';
    import { createRoot } from 'react-dom/client';
    import { ElevenLabsSettings } from './src/components/ElevenLabsSettings';
    import { ElevenLabsVoiceControls } from './src/components/ElevenLabsVoiceControls';
    import { ELEVENLABS_DEFAULTS, ELEVENLABS_KEY_CHANGED, elevenLabsAccountWarning } from './src/media/elevenLabs';
    window.billingUsage = { tier: 'starter', status: 'past_due', hasOpenInvoices: true, used: 34257, limit: 34257, remaining: 0, resetAt: null };
    window.accountResult = { ok: true, usage: window.billingUsage };
    window.cuetwin = {
      elevenLabsConnection: async () => ({ connected: true, secureStorageAvailable: true }),
      elevenLabsUsage: async () => {
        if (window.rejectUsage) throw Error('Account network check failed');
        return window.accountResult;
      },
      elevenLabsSaveKey: async () => ({ ok: true, connected: true }),
    };
    window.keyChanges = 0;
    window.addEventListener(ELEVENLABS_KEY_CHANGED, () => window.keyChanges++);
    window.warning = elevenLabsAccountWarning;
    createRoot(document.getElementById('root')).render(<ElevenLabsSettings />);
    createRoot(document.getElementById('voice')).render(<ElevenLabsVoiceControls
      catalog={{ voices: [], models: [], dictionaries: [], usage: window.billingUsage }}
      usage={window.billingUsage} prefs={ELEVENLABS_DEFAULTS} onChange={() => {}}
      loading={false} error="" onRefresh={() => {}} textLength={0} lastCost={null} lastRequestId={null} />);
  ` },
  bundle: true, write: false, format: 'iife', platform: 'browser',
}).outputFiles[0].text;

app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, webPreferences: { offscreen: true, backgroundThrottling: false } });
  try {
    await win.loadURL('data:text/html,<div id="root"></div><div id="voice"></div>');
    await win.webContents.executeJavaScript(bundle);
    const checks = await win.webContents.executeJavaScript(`(async () => {
      const waitFor = async predicate => {
        for (let i = 0; i < 100; i++) {
          if (predicate()) return;
          await new Promise(resolve => setTimeout(resolve, 20));
        }
        throw Error('Timed out waiting for account UI');
      };
      const check = (condition, message) => { if (!condition) throw Error(message); };
      const root = document.querySelector('#root');
      const refresh = () => [...root.querySelectorAll('button')].find(button => button.textContent === 'Check account');
      await waitFor(() => root.querySelector('[role="alert"]'));
      check(root.textContent.includes('Needs attention'), 'Past-due account appears connected');
      check(root.textContent.includes('outstanding invoice'), 'Missing billing explanation');
      check(document.querySelector('#voice').textContent.includes('outstanding invoice'), 'Voice panel hides billing issue');
      check(!root.textContent.includes('No included'), 'Credit warning hides payment failure');
      window.accountResult = { ok: false, error: 'ElevenLabs 401: Invalid API key' };
      refresh().click();
      await waitFor(() => root.textContent.includes('Invalid API key'));
      check(!root.querySelector('.eleven-settings-usage'), 'Failed check retained stale usage');
      window.rejectUsage = true;
      refresh().click();
      await waitFor(() => root.textContent.includes('Account network check failed'));
      window.rejectUsage = false;
      window.accountResult = { ok: true, usage: { ...window.billingUsage, status: 'active', hasOpenInvoices: false, remaining: 100 } };
      refresh().click();
      await waitFor(() => root.textContent.includes('100 credits remaining'));
      check(root.querySelector('.eleven-connection').textContent === 'Key saved', 'Account did not recover');
      check(!root.querySelector('.recorder-error'), 'Old warning remained after recovery');
      check(window.warning(null) === '', 'Missing usage should not invent a billing issue');
      check(window.warning(window.accountResult.usage) === '', 'Healthy account shows warning');
      check(window.warning({ ...window.accountResult.usage, remaining: 0 }).includes('No included'), 'Missing zero-credit warning');
      check(window.warning({ ...window.accountResult.usage, hasOpenInvoices: true }).includes('open invoice'), 'Missing invoice warning');
      const input = root.querySelector('input');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, 'test-key');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      const replace = [...root.querySelectorAll('button')].find(button => button.textContent === 'Replace key');
      await waitFor(() => !replace.disabled);
      window.accountResult = { ok: false, error: 'Usage permission unavailable' };
      replace.click();
      await waitFor(() => root.textContent.includes('Usage permission unavailable'));
      check(window.keyChanges === 1, 'Saved key change was hidden by failed usage check');
      check(input.value === '', 'Saved key remained in the input');
      return 'Billing warning, voice warning, failed checks, recovery, credit warning, and key-change notification passed';
    })()`);
    assert.ok(checks);
    console.log(checks);
    app.exit(0);
  } catch (error) {
    console.error(error.stack || error);
    app.exit(1);
  }
}).catch(error => { console.error(error.stack || error); app.exit(1); });
