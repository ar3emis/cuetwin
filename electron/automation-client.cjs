const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
function discoveryFile() {
  return process.env.CUETWIN_AUTOMATION_FILE || path.join(process.platform === 'win32' ? process.env.APPDATA : process.platform === 'darwin' ? path.join(os.homedir(), 'Library', 'Application Support') : process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'CueTwin', 'automation.json');
}
async function request(route, body, method) {
  let config;
  try { config = JSON.parse(fs.readFileSync(discoveryFile(), 'utf8')); } catch { throw new Error('Open an updated CueTwin build first. automation.json is unavailable.'); }
  const url = new URL(config.url);
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.username || url.password) throw new Error('Invalid local CueTwin endpoint.');
  const response = await fetch(`${config.url}${route}`, {
    method: method || (body ? 'POST' : 'GET'),
    headers: { Authorization: `Bearer ${config.token}`, 'Content-Type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(20000),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
  return data;
}
module.exports = { request, discoveryFile };
