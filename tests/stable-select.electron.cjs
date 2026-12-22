const { app, BrowserWindow } = require('electron');
const { buildSync } = require('esbuild');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cuetwin-select-test-'));
app.setPath('userData', path.join(dir, 'profile'));
const root = path.resolve(__dirname, '..');
const source = `
import React from 'react';
import {createRoot} from 'react-dom/client';
import {flushSync} from 'react-dom';
import {StableSelect} from './src/components/StableSelect';
const root=createRoot(document.getElementById('root'));
let options=[{value:'a',label:'Alpha'},{value:'b',label:'Beta'},{value:'c',label:'Unavailable',disabled:true}], selected='a', changes=0;
function render(){flushSync(()=>root.render(<StableSelect title="Test dropdown" value={selected} onChange={v=>{selected=v;changes++;render();}}>{options.map(o=><option key={o.value} value={o.value} disabled={o.disabled}>{o.label}</option>)}</StableSelect>));}
const wait=()=>new Promise(r=>setTimeout(r,30));
function check(ok,msg){if(!ok)throw new Error(msg);}
const trigger=()=>document.querySelector('[role=combobox]');
const menu=()=>document.querySelector('[role=listbox]');
window.testDropdown=async()=>{
 render(); trigger().click(); await wait(); check(menu(),'opens');
 for(let i=0;i<10;i++){options=[{value:'a',label:'Alpha '+i},{value:'b',label:'Beta'},{value:'d',label:'Discovered'}];render();await wait();check(menu(),'stays open on background refresh');}
 check(menu().textContent==='AlphaBetaUnavailable','open options remain stable');
 document.querySelector('[role=option][aria-disabled=true]').click(); await wait();check(changes===0&&menu(),'disabled option cannot change selection');
 trigger().dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowDown',bubbles:true}));await wait();
 trigger().dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}));await wait();check(selected==='b'&&changes===1&&!menu(),'keyboard selection commits exactly once');
 trigger().click();await wait();trigger().dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));await wait();check(!menu(),'escape dismisses');
 trigger().click();await wait();document.body.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true}));await wait();check(!menu(),'outside pointer dismisses');
 trigger().click();await wait();options=options.filter(o=>o.value!=='a');render();document.querySelector('[role=option]').click();await wait();check(changes===1&&!menu(),'removed options cannot be selected');
 return 'PASS: dropdown remains open through 10 refreshes; stable options, disabled/removal protection, keyboard selection, Escape and outside dismissal.';
};`;
fs.writeFileSync(path.join(dir,'test.js'),buildSync({stdin:{contents:source,resolveDir:root,loader:'tsx'},bundle:true,write:false,platform:'browser',format:'iife'}).outputFiles[0].text);
fs.writeFileSync(path.join(dir,'test.html'),'<div id="root"></div><script src="test.js"></script>');
const resultPath = path.join(root, 'scratch-select-test.result.json');
function finish(ok, detail) {
  // The launcher may already have closed stdout/stderr. Never log through
  // those pipes from a detached Electron process (console.log caused EPIPE).
  try { fs.writeFileSync(resultPath, JSON.stringify({ ok, detail, at: new Date().toISOString() })); }
  finally { app.exit(ok ? 0 : 1); }
}
process.on('uncaughtException', error => finish(false, error.stack || String(error)));
process.on('unhandledRejection', error => finish(false, String(error)));
app.whenReady().then(async()=>{
 const win=new BrowserWindow({show:false,webPreferences:{backgroundThrottling:false}});
 try{await win.loadFile(path.join(dir,'test.html'));finish(true, await win.webContents.executeJavaScript('window.testDropdown()')); }
 catch(e){finish(false, e.stack || String(e));}
});
setTimeout(()=>finish(false, 'Dropdown test timed out'),15000).unref();
