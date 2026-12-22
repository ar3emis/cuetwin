const fs = require('fs');
const path = require('path');
const { randomBytes, createHmac, createHash } = require('crypto');

const AUTH_VERSION = 1;
const HEADER = 'X-CueTwin-Voice-Authorization';
const MAX_AGE_SECONDS = 300;

function readOrCreateKey(root) {
  const file = path.join(root, 'backend', '.cuetwin-auth-key');
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, randomBytes(32).toString('hex'), { flag: 'wx', mode: 0o600 });
  } catch (error) { if (error.code !== 'EEXIST') throw error; }
  const hex = fs.readFileSync(file, 'utf8').trim();
  if (!/^[a-f0-9]{64}$/.test(hex)) throw new Error('Voice authorization key is invalid. Repair the voice runtime.');
  return Buffer.from(hex, 'hex');
}

// Main/worker only. The exact request body, route and short expiry are signed;
// no license key or reusable authorization secret is sent to the renderer.
function signVoiceRequest(root, { route, body = '' }, now = Date.now) {
  const key = readOrCreateKey(root);
  const claims = Buffer.from(JSON.stringify({ version: AUTH_VERSION, route, creator: true,
    bodySha256: createHash('sha256').update(body).digest('hex'),
    expiresAt: Math.floor(now() / 1000) + MAX_AGE_SECONDS,
    nonce: randomBytes(16).toString('hex'),
  })).toString('base64url');
  const signature = createHmac('sha256', key).update(claims).digest('base64url');
  return { [HEADER]: `${claims}.${signature}` };
}

async function requireGuardedBackend(baseUrl, fetcher = fetch) {
  let response;
  try {
    const res = await fetcher(`${baseUrl}/health`, { signal: AbortSignal.timeout(8000) });
    if (res.ok) response = await res.json();
  } catch { /* A missing or old service must never silently grant paid access. */ }
  if (response?.cuetwin_authorization !== AUTH_VERSION) {
    throw new Error('This voice service needs the updated CueTwin runtime before using professional voices. Finish current voice tasks, then repair the runtime and restart CueTwin.');
  }
}

module.exports = { AUTH_VERSION, HEADER, signVoiceRequest, requireGuardedBackend };
