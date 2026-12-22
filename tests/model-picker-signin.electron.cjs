/**
 * Signing in to Claude Code from inside the app, in a real renderer.
 *
 * The old button shelled out to a console window and told the user to come
 * back and press "recheck" - which is exactly the flow that failed. This
 * drives the replacement: press sign in, the link goes to the browser, the
 * code prompt appears in the panel, and the account updates on its own.
 */
const { app, BrowserWindow } = require('electron');
const { buildSync } = require('esbuild');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cuetwin-signin-test-'));
app.setPath('userData', path.join(dir, 'profile'));
const root = path.resolve(__dirname, '..');

const source = `
import React from 'react';
import {createRoot} from 'react-dom/client';
import {ModelPicker} from './src/components/ModelPicker';

localStorage.setItem('cuetwin_ai_settings', JSON.stringify({provider:'claude', claudeTransport:'cli', model:'claude-opus-5', effort:'medium'}));

const calls = {signIn: [], submit: [], open: []};
let progress = null;
let loggedIn = false;
window.cuetwin = {
  detectAgents: async () => ({
    claude:{available:true,path:'claude.exe',version:'claude 2.0'},
    cursor:{available:false},
    grok:{available:false},
    ollama:{available:false,models:[]},
    codex:{available:false,models:[],signedIn:false},
  }),
  agentAuthStatus: async (backend) => loggedIn
    ? {ok:true, backend, available:true, loggedIn:true, account:'tester@example.com', plan:'max'}
    : {ok:true, backend, available:true, loggedIn:false, account:'', plan:''},
  agentSignIn: async (payload) => { calls.signIn.push(payload); return {ok:true, sessionId:'s1', backend:payload.backend}; },
  agentSignInSubmit: async (id, text) => { calls.submit.push([id, text]); return {ok:true}; },
  agentSignInOpen: async (id) => { calls.open.push(id); return {ok:true}; },
  agentSignInCancel: async () => ({ok:true}),
  onAgentSignInProgress: (handler) => { progress = handler; return () => { progress = null; }; },
  gpuMemory: async () => null,
};

const notices = [];
createRoot(document.getElementById('root')).render(<ModelPicker onNotice={(m)=>notices.push(m)} />);

const wait = (ms=60) => new Promise(r=>setTimeout(r, ms));
const text = () => document.body.innerText.replace(/\\s+/g,' ');
const button = (label) => [...document.querySelectorAll('button')].find(b=>b.textContent.trim()===label);
function check(ok, msg){ if(!ok) throw new Error(msg + ' :: ' + text()); }

window.testSignIn = async () => {
  for (let i=0;i<40 && !button('sign in');i++) await wait();
  check(/not signed in/i.test(text()), 'a signed-out CLI says so');
  check(!!button('sign in'), 'the sign-in button is offered');

  button('sign in').click();
  await wait();
  check(!!calls.signIn.length && calls.signIn[0].backend === 'claude', 'it signs in the selected assistant');
  check(!progress === false, 'the app listens for progress');

  progress({sessionId:'s1', backend:'claude', phase:'url', url:'https://claude.com/oauth/authorize?x=1'});
  await wait();
  check(/Finish in your browser/i.test(text()), 'the panel says what to do next');
  check(!!button('open page') && !!button('copy link'), 'the link can be reopened or copied');
  check(!/cmd|terminal|console/i.test(text()), 'no terminal is mentioned anywhere');

  button('open page').click();
  await wait();
  check(calls.open[0] === 's1', 'reopening asks for this session\\'s link');

  progress({sessionId:'s1', backend:'claude', phase:'prompt', prompt:'Paste code here'});
  await wait();
  const input = document.querySelector('.mp-signin-code input');
  check(!!input, 'the code prompt is answered in the app');
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype,'value').set;
  setter.call(input, 'ABC-123');
  input.dispatchEvent(new Event('input', {bubbles:true}));
  await wait();
  document.querySelector('.mp-signin-code').dispatchEvent(new Event('submit', {bubbles:true, cancelable:true}));
  await wait();
  check(calls.submit.length === 1 && calls.submit[0][1] === 'ABC-123', 'the code reaches the CLI: ' + JSON.stringify(calls.submit));

  loggedIn = true;
  progress({sessionId:'s1', backend:'claude', phase:'done', loggedIn:true,
    status:{ok:true, backend:'claude', available:true, loggedIn:true, account:'tester@example.com', plan:'max'}});
  await wait();
  check(!document.querySelector('.mp-signin'), 'the panel closes itself when the CLI is signed in');
  check(/tester@example.com/.test(text()) && /max/.test(text()), 'the account shows without pressing recheck');
  check(notices.some(n=>/Signed in to Claude Code/.test(n)), 'the user is told: ' + JSON.stringify(notices));
  check(!!button('re-auth'), 'a signed-in CLI offers re-auth instead');

  return 'PASS: sign in, link opened, code answered in-app, account refreshed on its own - no terminal.';
};
`;

fs.writeFileSync(
  path.join(dir, 'test.js'),
  buildSync({
    stdin: { contents: source, resolveDir: root, loader: 'tsx' },
    bundle: true,
    write: false,
    platform: 'browser',
    format: 'iife',
    define: { 'process.env.NODE_ENV': '"development"' },
  }).outputFiles[0].text,
);
fs.writeFileSync(path.join(dir, 'test.html'), '<div id="root"></div><script src="test.js"></script>');

const resultPath = path.join(root, 'scratch-signin-test.result.json');
function finish(ok, detail) {
  // Never log through stdout here: the launcher may already have closed it.
  try { fs.writeFileSync(resultPath, JSON.stringify({ ok, detail: String(detail), at: new Date().toISOString() })); }
  finally { app.exit(ok ? 0 : 1); }
}
process.on('uncaughtException', (error) => finish(false, error.stack || String(error)));
process.on('unhandledRejection', (error) => finish(false, String(error)));

app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, webPreferences: { backgroundThrottling: false } });
  try {
    await win.loadFile(path.join(dir, 'test.html'));
    finish(true, await win.webContents.executeJavaScript('window.testSignIn()'));
  } catch (err) {
    finish(false, err.stack || String(err));
  }
});
setTimeout(() => finish(false, 'Sign-in test timed out'), 30000).unref();
