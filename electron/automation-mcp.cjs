#!/usr/bin/env node
// MCP stdio transport: one JSON-RPC message per line; stdout is protocol only.
const readline = require('node:readline');
const { request } = require('./automation-client.cjs');
const object = (properties = {}, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const string = { type: 'string' };
const tools = [
  { name: 'cuetwin_state', description: 'Read live project, sequence, revision, timeline, media, and session. No desktop input. Pass project (absolute .cuetwin.json path) to read a project that is not the one in front: it opens in a background editor, so the user keeps working undisturbed. Its lane says which: "front" or "background:...". Also pass project for the project that IS in front once you have used switch_sequence to reach a sequence the user is not viewing: that sequence is edited in a hidden editor (lane "shadow:..."), and only a state read that names the project follows you there - without project you get what the user is looking at. headless.visibleSequenceId is the sequence the user is viewing.', inputSchema: object({ project: string }) },
  { name: 'cuetwin_tools', description: 'Discover all CueTwin editing commands and their argument schemas.', inputSchema: object() },
  { name: 'cuetwin_call', description: 'Run a discovered CueTwin command. Pass session/context from state and a unique requestId. Returns a job: poll cuetwin_job until completed or failed. Reuse the same requestId only for identical retries. To edit a project that is not in front, pass the same project you read state with: the command runs in its background editor, is saved to disk straight away, and never switches, locks or waits on the editor window the user is working in. The project in front works the same way for any sequence the user is not viewing: switch_sequence (or create_section) never moves the user, it gives you a hidden editor for that sequence, whose changes are merged into the open project and saved after every command.', inputSchema: object({ name: string, arguments: { type: 'object' }, requestId: string, session: string, project: string, context: object({ projectPath: string, sequenceId: string, revision: { type: 'integer' } }, ['projectPath', 'sequenceId', 'revision']) }, ['name', 'arguments', 'requestId', 'session', 'context']) },
  { name: 'cuetwin_job', description: 'Read job status, progress and result. Inspect after every command. Completed view_timeline jobs include source frame images.', inputSchema: object({ id: string }, ['id']) },
  { name: 'cuetwin_cancel', description: 'Request cooperative cancellation. Some operations finish their current step before stopping. Poll the job afterwards.', inputSchema: object({ id: string }, ['id']) },
];
async function handle(message) {
  if (message.jsonrpc !== '2.0' || typeof message.method !== 'string') throw Object.assign(new Error('Invalid request.'), { code: -32600 });
  if (message.method === 'initialize') return { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'cuetwin', version: '1.0.0' }, instructions: 'Read state and tool catalog first. Commands use the live app. Poll each job. Do not blindly retry with a new ID; read state after failures. No mouse/keyboard control is necessary.' };
  if (message.method === 'ping') return {};
  if (message.method === 'tools/list') return { tools };
  if (message.method === 'tools/call') {
    try {
      const { name, arguments: args = {} } = message.params || {};
      let value;
      if (name === 'cuetwin_state') value = await request(args.project ? `/v1/state?project=${encodeURIComponent(args.project)}` : '/v1/state');
      else if (name === 'cuetwin_tools') value = await request('/v1/tools');
      else if (name === 'cuetwin_call') value = await request('/v1/call', args);
      else if (['cuetwin_job', 'cuetwin_cancel'].includes(name) && /^[a-zA-Z0-9_-]+$/.test(args.id)) value = await request(`/v1/jobs/${args.id}`, null, name === 'cuetwin_cancel' ? 'DELETE' : 'GET');
      else throw new Error('Unknown tool or invalid job ID.');
      const content = [];
      if (name === 'cuetwin_job' && value.result?.frames) {
        for (const frame of value.result.frames) {
          if (frame.dataBase64) content.push({ type: 'image', data: frame.dataBase64, mimeType: 'image/jpeg' });
          delete frame.dataBase64;
        }
      }
      content.unshift({ type: 'text', text: JSON.stringify(value) });
      return { content, isError: value.status === 'failed' };
    } catch (error) { return { content: [{ type: 'text', text: error.message }], isError: true }; }
  }
  throw Object.assign(new Error('Method not found.'), { code: -32601 });
}
async function respond(message) {
  if (message && !Object.hasOwn(message, 'id') && message.method?.startsWith('notifications/')) return null;
  try { return { jsonrpc: '2.0', id: message?.id ?? null, result: await handle(message) }; }
  catch (error) { return { jsonrpc: '2.0', id: message?.id ?? null, error: { code: error.code || -32603, message: error.message } }; }
}
readline.createInterface({ input: process.stdin, crlfDelay: Infinity }).on('line', async line => {
  let output;
  try {
    const message = JSON.parse(line);
    output = Array.isArray(message) ? (await Promise.all(message.map(respond))).filter(Boolean) : await respond(message);
  } catch { output = { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error.' } }; }
  if (output && (!Array.isArray(output) || output.length)) process.stdout.write(JSON.stringify(output) + '\n');
});
