const http = require('node:http');

/**
 * Who owns <userData>/automation.json. Pure rules first, so they are testable
 * without Electron; probeOwner() is the only part that touches the network.
 */

/** Does this discovery file still belong to the server that wrote `session`? */
function ownsDiscovery(existing, session) {
  return !!existing && typeof existing === 'object' && !!session && existing.session === session;
}

/**
 * May a starting server replace `existing`?
 *   existing   parsed automation.json, or null when absent/unreadable
 *   selfPid    this process
 *   pidAlive   (pid) => boolean
 *   ownerReachable  whether the recorded server still answers on its url
 *
 * A live, reachable server in a different process keeps its file: overwriting
 * it is how a second launch used to strand the running editor's automation
 * server on a port nobody could find. Anything stale (dead pid, pid reused by
 * an unrelated process, unreadable file) is replaced.
 */
function canReplaceDiscovery({ existing, selfPid, pidAlive, ownerReachable }) {
  if (!existing || typeof existing !== 'object') return { replace: true, reason: 'none' };
  const pid = Number(existing.pid);
  if (!Number.isInteger(pid) || pid <= 0) return { replace: true, reason: 'no-pid' };
  if (pid === selfPid) return { replace: true, reason: 'self' };
  if (!pidAlive(pid)) return { replace: true, reason: 'dead-pid' };
  if (!ownerReachable) return { replace: true, reason: 'unreachable' };
  return { replace: false, reason: 'live-owner', pid };
}

function pidIsAlive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { return error?.code === 'EPERM'; }
}

/** True when anything answers HTTP at the recorded loopback url (a 401 counts). */
function probeOwner(existing, timeoutMs = 1000) {
  return new Promise((resolve) => {
    let target;
    try { target = new URL(existing.url); } catch { return resolve(false); }
    // The file is user-writable; never make requests to a host it names.
    if (target.protocol !== 'http:' || (target.hostname !== '127.0.0.1' && target.hostname !== 'localhost')) return resolve(false);
    const req = http.get({ hostname: target.hostname, port: target.port, path: '/v1/state', timeout: timeoutMs }, (res) => { res.resume(); resolve(true); });
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.on('error', () => resolve(false));
  });
}

async function evaluateDiscovery({ existing, selfPid = process.pid, pidAlive = pidIsAlive, probe = probeOwner }) {
  const pid = Number(existing?.pid);
  const alive = !!existing && Number.isInteger(pid) && pid > 0 && pid !== selfPid && pidAlive(pid);
  const ownerReachable = alive ? await probe(existing) : false;
  return canReplaceDiscovery({ existing, selfPid, pidAlive, ownerReachable });
}

module.exports = { ownsDiscovery, canReplaceDiscovery, evaluateDiscovery, pidIsAlive, probeOwner };
