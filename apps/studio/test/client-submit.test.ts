import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { getAgentModels, submitRequest } from '../src/api/client.ts';

/**
 * 前端提交请求的 body 契约：新会话（不带 aggregateId）时不得把客户端生成的 id 当作
 * 归属发上去——OIDC 模式下由 BFF 分配并登记归属，客户端只提交 prompt + 幂等 requestId；
 * 续聊（继续已有会话）才带上已归属的 aggregateId。
 */

const originalFetch = globalThis.fetch;

function stubFetch(capture: (init: RequestInit, url: string) => void): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    capture(init ?? {}, typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    return new Response(JSON.stringify({ request: { id: 'r-1', aggregateId: 'chat-resolved', status: 'queued' }, created: true }), {
      status: 202,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
}

afterEach(() => {
  globalThis.fetch = originalFetch;
});

test('submitRequest omits aggregateId/requestId when not provided', async () => {
  const seen: Array<{ init: RequestInit; url: string }> = [];
  globalThis.fetch = stubFetch((init, url) => seen.push({ init, url })) as typeof fetch;

  await submitRequest('agent-1', { prompt: 'hello' });

  assert.equal(seen.length, 1);
  const body = JSON.parse(String(seen[0].init.body)) as Record<string, unknown>;
  assert.equal(body.prompt, 'hello');
  assert.equal('aggregateId' in body, false);
  assert.equal('requestId' in body, false);
});

test('submitRequest includes aggregateId and requestId when continuing a conversation', async () => {
  const seen: Array<{ init: RequestInit; url: string }> = [];
  globalThis.fetch = stubFetch((init, url) => seen.push({ init, url })) as typeof fetch;

  await submitRequest('agent-1', { prompt: 'next turn', aggregateId: 'chat-owned', requestId: 'req-id' });

  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, '/api/v1/agents/agent-1/requests');
  const body = JSON.parse(String(seen[0].init.body)) as Record<string, unknown>;
  assert.equal(body.aggregateId, 'chat-owned');
  assert.equal(body.requestId, 'req-id');
  assert.equal('model' in body, false);
});

test('submitRequest sends the selected model on every request', async () => {
  const seen: Array<{ init: RequestInit; url: string }> = [];
  globalThis.fetch = stubFetch((init, url) => seen.push({ init, url })) as typeof fetch;
  const model = { provider: 'agentgateway', id: 'gpt-6-astra' };

  await submitRequest('agent-1', { prompt: 'use a model', requestId: 'req-1', model });

  assert.equal(seen.length, 1);
  const body = JSON.parse(String(seen[0].init.body)) as Record<string, unknown>;
  assert.deepEqual(body.model, model);
});

test('getAgentModels reads the agent model catalog', async () => {
  const seen: Array<{ init: RequestInit; url: string }> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    seen.push({ init: init ?? {}, url: typeof input === 'string' ? input : input instanceof URL ? input.href : input.url });
    return new Response(
      JSON.stringify({
        selectable: true,
        models: [{ provider: 'agentgateway', id: 'gpt-6-astra' }],
        default: { provider: 'agentgateway', id: 'gpt-6-astra' },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  }) as typeof fetch;

  const catalog = await getAgentModels('agent-1');

  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, '/api/v1/agents/agent-1/models');
  assert.equal(seen[0].init.method ?? 'GET', 'GET');
  assert.equal(catalog.selectable, true);
  assert.deepEqual(catalog.default, { provider: 'agentgateway', id: 'gpt-6-astra' });
});