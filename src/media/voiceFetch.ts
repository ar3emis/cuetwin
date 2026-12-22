const BASE = 'http://127.0.0.1:7717';

/** Desktop requests survive renderer CORS/origin changes and start a cold backend. */
export async function voiceFetch(route: string, init?: RequestInit): Promise<Response> {
  const bridge = window.cuetwin?.voiceRequest;
  if (bridge) {
    const result = await bridge({ route, method: init?.method || 'GET', body: typeof init?.body === 'string' ? init.body : undefined });
    if (!result.ok) throw new Error(result.error || 'The local voice service could not be reached. Try again.');
    const bytes = Uint8Array.from(atob(result.bodyBase64 || ''), (c) => c.charCodeAt(0));
    return new Response(bytes, { status: result.status, statusText: result.statusText, headers: { 'Content-Type': result.contentType || 'application/json' } });
  }
  try {
    return await fetch(`${BASE}${route}`, init);
  } catch {
    throw new Error('The local voice service is unavailable. Open CueTwin and retry generation.');
  }
}
