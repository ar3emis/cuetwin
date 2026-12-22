#!/usr/bin/env node
const fs = require('node:fs');
const { request } = require('./automation-client.cjs');
const [command, arg] = process.argv.slice(2);
(async () => {
  if (command === 'state') return request(arg ? `/v1/state?project=${encodeURIComponent(arg)}` : '/v1/state');
  if (command === 'tools') return request('/v1/tools');
  if (command === 'call') return request('/v1/call', JSON.parse(fs.readFileSync(arg || 0, 'utf8')));
  if (command === 'job' && /^[a-zA-Z0-9_-]+$/.test(arg)) return request(`/v1/jobs/${arg}`);
  if (command === 'cancel' && /^[a-zA-Z0-9_-]+$/.test(arg)) return request(`/v1/jobs/${arg}`, null, 'DELETE');
  throw new Error('Usage: node automation-cli.cjs state [project.cuetwin.json]|tools|call request.json|job ID|cancel ID');
})().then(value => console.log(JSON.stringify(value, null, 2))).catch(error => { console.error(error.message); process.exitCode = 1; });
