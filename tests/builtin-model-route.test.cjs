const {test}=require('node:test');
const assert=require('node:assert/strict');
const {buildSync}=require('esbuild');
global.window=global;
global.document={createElement:()=>({getContext:()=>null}),addEventListener(){},removeEventListener(){},body:{}};
global.localStorage={getItem:key=>key==='cuetwin_ai_settings'?JSON.stringify({provider:'builtin',model:'cuetwin',effort:'medium'}):null,setItem(){},removeItem(){}};
const out=buildSync({stdin:{contents:"export {runCuetwinAgent} from './src/ai/agent';export {takePendingScriptProposal} from './src/ai/tools';",resolveDir:process.cwd()},bundle:true,write:false,platform:'node',format:'cjs'});
const m={exports:{}};new Function('module','exports','require',out.outputFiles[0].text)(m,m.exports,require);
const {runCuetwinAgent:run,takePendingScriptProposal:take}=m.exports;
test('bundled route reports a missing runtime instead of silently using another provider',async()=>{
 global.cuetwin={ensureBuiltinAI:async()=>({ok:false,error:'Bundle is missing'})};
 await assert.rejects(run('hello'),/Bundle is missing/);
});
test('bundled route uses its owned endpoint and exposes every editing tool',async()=>{
 const oldFetch=global.fetch;let count=0;
 global.cuetwin={ensureBuiltinAI:async()=>({ok:true,baseUrl:'http://127.0.0.1:43210/v1',apiKey:'test-token',model:'cuetwin',contextSize:16384})};
 global.fetch=async(url,init)=>{count++;assert.equal(url,'http://127.0.0.1:43210/v1/chat/completions');assert.equal(init.headers.Authorization,'Bearer test-token');const body=JSON.parse(init.body);assert.equal(body.tools.length,37);return new Response(JSON.stringify({choices:[{message:{content:'The current project has no media.'},finish_reason:'stop'}]}));};
 try{assert.match(await run('What is in my project?'),/no media/);assert.equal(count,1);}finally{global.fetch=oldFetch;}
});

test('cancel during startup releases the acquired engine without making a request', async () => {
 const ac = new AbortController(); let releases = 0;
 global.cuetwin = { ensureBuiltinAI: async () => { ac.abort(); return { ok: true, baseUrl: 'http://127.0.0.1:43210/v1', apiKey: 'test-token', contextSize: 16384 }; }, releaseBuiltinAI: async () => { releases++; } };
 await assert.rejects(run('hello', undefined, ac.signal), /cancel/i);
 assert.equal(releases, 1);
});

test('a request larger than the runtime window releases its engine', async () => {
 let releases = 0;
 global.cuetwin = { ensureBuiltinAI: async () => ({ ok: true, baseUrl: 'http://127.0.0.1:43210/v1', apiKey: 'test-token', contextSize: 1024 }), releaseBuiltinAI: async () => { releases++; } };
 await assert.rejects(run('What is in my project?'), /too large/);
 assert.equal(releases, 1);
});

test('tool execution receives a released engine and the next round reacquires its endpoint', async () => {
 const oldFetch = global.fetch; let leases = 0; let starts = 0; let completions = 0; let voiceReads = 0;
 global.cuetwin = {
  ensureBuiltinAI: async () => { leases++; starts++; return { ok: true, baseUrl: `http://127.0.0.1:${43210 + starts}/v1`, apiKey: 'test-token', contextSize: 16384 }; },
  releaseBuiltinAI: async () => { await Promise.resolve(); leases--; },
  voiceRequest: async () => { voiceReads++; assert.equal(leases, 0, 'voice tool must run after awaited release'); return { ok: true, status: 200, bodyBase64: Buffer.from('{"voices":[]}').toString('base64') }; },
 };
 global.fetch = async (url) => {
  assert.equal(leases, 1);
  assert.equal(url, `http://127.0.0.1:${43211 + completions}/v1/chat/completions`);
  completions++;
  return new Response(JSON.stringify({ choices: [{ message: completions === 1
   ? { content: '', tool_calls: [{ id: 'voices', type: 'function', function: { name: 'list_voices', arguments: '{}' } }] }
   : { content: 'There are no saved voices.' }, finish_reason: completions === 1 ? 'tool_calls' : 'stop' }] }));
 };
 try { assert.match(await run('List my available voices.'), /no saved voices/); assert.equal(starts, 2); assert.equal(leases, 0); assert.equal(voiceReads, 1); }
 finally { global.fetch = oldFetch; }
});
// The Polish turn moved to prose in one round trip; tests/builtin-polish-route.test.cjs
// covers it (no tools sent, staged for approval, lead-in stripped).
