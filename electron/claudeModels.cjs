function normalizeModels(rows) {
  const seen = new Set();
  return (Array.isArray(rows) ? rows : []).flatMap((row) => {
    const id = String(row.resolvedModel || row.id || row.value || '').trim();
    if (!id || seen.has(id)) return [];
    seen.add(id);
    const genericName = /^(default|opus|sonnet|fable|haiku)(\s*\(.*\))?$/i.test(row.displayName || '');
    const label = row.display_name || (!genericName && row.displayName)
      || (row.description && row.description.split(' · ')[0]) || row.displayName || id;
    return [{ id, label: String(label) }];
  });
}

async function listClaudeModels(options = {}, { resolveBinary, runProcess, fetchImpl = fetch } = {}) {
  if (options.transport === 'api') {
    if (!options.apiKey) return { models: [], source: 'fallback' };
    const base = (options.baseUrl || 'https://api.anthropic.com').replace(/\/+$/, '').replace(/\/v1$/, '');
    const rows = [];
    let after;
    do {
      const url = new URL(`${base}/v1/models`);
      url.searchParams.set('limit', '1000');
      if (after) url.searchParams.set('after_id', after);
      const response = await fetchImpl(url, {
        headers: { 'x-api-key': options.apiKey, 'anthropic-version': '2023-06-01' },
        signal: AbortSignal.timeout(15000),
      });
      if (!response.ok) throw new Error(`Claude model discovery failed (${response.status}).`);
      const page = await response.json();
      rows.push(...(page.data || []));
      const next = page.has_more ? page.last_id : null;
      if (next === after) break;
      after = next;
    } while (after);
    return { models: normalizeModels(rows), source: 'claude-api' };
  }
  const bin = await resolveBinary('claude', options.binPath);
  if (!bin) return { models: [], source: 'fallback' };
  // The initialize handshake lists account models without sending an LLM prompt.
  const requestId = 'cuetwin-model-list';
  const result = await runProcess(bin, [
    '-p', '--input-format', 'stream-json', '--output-format', 'stream-json',
    '--verbose', '--no-session-persistence',
  ], {
    input: JSON.stringify({ type: 'control_request', request_id: requestId, request: { subtype: 'initialize' } }) + '\n',
    timeoutMs: 60000,
  });
  for (const line of result.stdout.split(/\r?\n/)) {
    try {
      const message = JSON.parse(line);
      if (message.type !== 'control_response' || message.response?.request_id !== requestId) continue;
      const models = normalizeModels(message.response.response?.models);
      if (models.length) return { models, source: 'claude-cli' };
    } catch { /* Ignore non-JSON startup output. */ }
  }
  return { models: [], source: 'fallback' };
}

module.exports = { listClaudeModels, normalizeModels };
