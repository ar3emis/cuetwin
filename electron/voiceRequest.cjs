async function packResponse(response) {
  return {
    ok: true,
    status: response.status,
    statusText: response.statusText,
    contentType: response.headers.get('content-type'),
    bodyBase64: Buffer.from(await response.arrayBuffer()).toString('base64'),
  };
}

/** Fixed local endpoint; never replay a generation POST after a lost response. */
async function voiceRequest(payload, runtime, fetcher = fetch, authorize, beforeSpeech) {
  const { route, method = 'GET', body } = payload || {};
  const id = '[a-zA-Z0-9][a-zA-Z0-9_.-]{0,199}';
  const routes = {
    GET: new RegExp(`^/(voices|outputs|design/runtime|train/${id}|voices/${id}/reference(?:\\?generated=true)?|job/${id}(?:/chunk/\\d+)?|audio/${id})$`),
    POST: new RegExp(`^/(generate|clone|train|design|design/(warm|install)|(?:train|design)/${id}/cancel|voices/${id}/clone-saved|job/${id}/cancel)$`),
    DELETE: new RegExp(`^/voices/${id}$`),
  };
  if (typeof route !== 'string' || !Object.hasOwn(routes, method) || !routes[method].test(route)) {
    return { ok: false, error: 'Invalid local voice request.' };
  }
  // Refusals are not network failures and must happen before any engine startup.
  let authorization = {};
  try { if (authorize) authorization = await authorize({ route, method, body }) || {}; }
  catch (error) { return { ok: false, error: error.message }; }
  try {
    // Listing voices must not cold-start the clone engine. Script drafts used
    // to wait minutes here while Qwen loaded, so chat looked frozen.
    if (route === '/voices' && method === 'GET') {
      const response = await fetcher(`${runtime.BACKEND_URL}${route}`, {
        method,
        signal: AbortSignal.timeout(4000),
      });
      return await packResponse(response);
    }
    if (method === 'POST' && ['/generate', '/clone', '/train', '/design', '/design/warm'].includes(route)) await beforeSpeech?.();
    await runtime.ensureBackend();
    if (route === '/generate') {
      const ready = await runtime.ensureRunning(JSON.parse(body || '{}').voice || '');
      if (!ready.ok) return ready;
    }
    if (Object.keys(authorization).length) {
      await require('./voiceAuthorization.cjs').requireGuardedBackend(runtime.BACKEND_URL, fetcher);
      // Cold-starting a model can take minutes; issue the capability at send time.
      authorization = await authorize({ route, method, body }) || {};
    }
    const response = await fetcher(`${runtime.BACKEND_URL}${route}`, {
      method, body, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...authorization },
      signal: AbortSignal.timeout(45000),
    });
    return await packResponse(response);
  } catch (error) {
    return { ok: false, error: route === '/generate'
      ? `The local voice service disconnected before confirming the take. No duplicate request was sent. Retry when it is ready. (${error.message})`
      : `Could not reach the local voice service. Retry when it is ready. (${error.message})` };
  }
}
module.exports = { voiceRequest };
