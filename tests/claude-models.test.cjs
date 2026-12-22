const test = require('node:test');
const assert = require('node:assert/strict');
const { listClaudeModels } = require('../electron/claudeModels.cjs');

test('Claude CLI models come from initialize without sending a prompt', async () => {
  const result = await listClaudeModels({ transport: 'cli' }, {
    resolveBinary: async () => 'claude',
    runProcess: async (_bin, args, options) => {
      assert.ok(args.includes('--no-session-persistence'));
      const request = JSON.parse(options.input);
      assert.equal(request.type, 'control_request');
      assert.equal(request.request.subtype, 'initialize');
      return { stdout: JSON.stringify({ type: 'control_response', response: {
        request_id: request.request_id,
        response: { models: [
          { value: 'opus', resolvedModel: 'claude-opus-future', description: 'Opus future · Latest model' },
          { value: 'default', resolvedModel: 'claude-opus-future', displayName: 'Default' },
          { value: 'custom-model', displayName: 'Custom model' },
          { value: 'fable', resolvedModel: 'claude-fable-5-1', displayName: 'Fable 5.1', description: 'For your toughest challenges' },
        ] },
      } }) };
    },
  });
  assert.equal(result.source, 'claude-cli');
  assert.deepEqual(result.models, [
    { id: 'claude-opus-future', label: 'Opus future' },
    { id: 'custom-model', label: 'Custom model' },
    { id: 'claude-fable-5-1', label: 'Fable 5.1' },
  ]);
});

test('Claude API discovery follows model pages', async () => {
  let calls = 0;
  const result = await listClaudeModels({ transport: 'api', apiKey: 'test-key', baseUrl: 'https://api.anthropic.com/v1' }, {
    fetchImpl: async (url, options) => {
      assert.equal(url.pathname, '/v1/models');
      assert.equal(options.headers['x-api-key'], 'test-key');
      calls++;
      if (calls === 1) return { ok: true, json: async () => ({ data: [{ id: 'claude-new', display_name: 'New Claude' }], has_more: true, last_id: 'claude-new' }) };
      assert.equal(url.searchParams.get('after_id'), 'claude-new');
      return { ok: true, json: async () => ({ data: [{ id: 'claude-older', display_name: 'Older Claude' }], has_more: false }) };
    },
  });
  assert.equal(calls, 2);
  assert.deepEqual(result.models.map((model) => model.id), ['claude-new', 'claude-older']);
});
