import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { afterEach, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

/**
 * Store-level regression tests for the per-request model selection.
 * Node's test runner does not understand the `@/` alias or extensionless TS
 * imports used by the app sources, so resolve them here before importing the
 * stores.
 */
registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (error) {
      let target: string | undefined;
      if (specifier.startsWith('@/')) {
        target = fileURLToPath(new URL(`../src/${specifier.slice(2)}`, import.meta.url));
      } else if (
        (specifier.startsWith('./') || specifier.startsWith('../')) &&
        context.parentURL?.endsWith('.ts')
      ) {
        target = fileURLToPath(new URL(specifier, context.parentURL));
      }
      if (target) {
        for (const candidate of [`${target}.ts`, `${target}/index.ts`, target]) {
          if (existsSync(candidate)) {
            return { url: pathToFileURL(candidate).href, shortCircuit: true };
          }
        }
      }
      throw error;
    }
  },
});

const { useChatStore } = await import('../src/stores/chat.ts');
const { useAuthStore } = await import('../src/stores/auth.ts');
const { effectiveModel, newChatKey } = await import('../src/data/vela.ts');
import type { AgentModelCatalog, ModelRef, VelaRequest } from '../src/api/types.ts';

const originalFetch = globalThis.fetch;

const modelA: ModelRef = { provider: 'agentgateway', id: 'model-a' };
const modelB: ModelRef = { provider: 'agentgateway', id: 'model-b' };
const modelC: ModelRef = { provider: 'agentgateway', id: 'model-c' };

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function installFetch(handler: (url: string, init: RequestInit) => Response | Promise<Response>): void {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    return handler(url, init ?? {});
  }) as typeof fetch;
}

function resetStore(oidc = true): void {
  useAuthStore.setState({ oidc });
  useChatStore.setState({
    mode: 'vela',
    ready: true,
    agents: [],
    sessions: [],
    streamingSessionId: null,
    loadingSessionId: null,
    error: null,
    modelCatalogs: {},
    selectedModels: {},
  });
}

function settle(ms = 40): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function completedRequest(id: string, aggregateId: string, model: ModelRef | null): VelaRequest {
  const now = new Date().toISOString();
  return {
    id,
    tenantId: 't',
    agentId: 'agent-1',
    harnessId: 'h',
    requestId: `req-${id}`,
    aggregateId,
    promptHash: 'hash',
    promptPreview: 'question',
    promptTruncated: false,
    status: 'completed',
    model,
    answer: { text: 'ok', provider: model?.provider, model: model?.id },
    createdAt: now,
    updatedAt: now,
  };
}

afterEach(() => {
  globalThis.fetch = originalFetch;
  resetStore();
});

test('creating a new chat consumes the temporary model so the next new chat preselects default', async () => {
  resetStore();
  const catalog: AgentModelCatalog = { selectable: true, models: [modelA, modelB], default: modelA };
  const posts: Array<Record<string, unknown>> = [];
  let seq = 0;
  installFetch((url, init) => {
    if (url === '/api/v1/agents/agent-1/models') return json(200, catalog);
    if (url === '/api/v1/agents/agent-1/requests') {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      posts.push(body);
      seq += 1;
      const model = (body.model as ModelRef | undefined) ?? null;
      return json(202, {
        request: completedRequest(`r-${seq}`, `chat-${seq}`, model),
        created: true,
      });
    }
    return json(404, { error: 'not found' });
  });

  await useChatStore.getState().ensureModelCatalog('agent-1');
  useChatStore.getState().setSelectedModel(newChatKey('agent-1'), modelB);

  const sessionA = await useChatStore.getState().startSession('question A', 'agent-1');
  assert.deepEqual(posts[0].model, modelB);
  let state = useChatStore.getState();
  // A 保留原选择，新会话临时选择被消费
  assert.deepEqual(state.selectedModels[sessionA], modelB);
  assert.equal(newChatKey('agent-1') in state.selectedModels, false);
  assert.deepEqual(effectiveModel(state.modelCatalogs['agent-1'], state.selectedModels[sessionA]), modelB);

  // 新建 B：预选默认并发默认模型，而不是沿用 A 的非默认选择
  const sessionB = await useChatStore.getState().startSession('question B', 'agent-1');
  assert.notEqual(sessionB, sessionA);
  assert.deepEqual(posts[1].model, modelA);
  state = useChatStore.getState();
  assert.deepEqual(effectiveModel(state.modelCatalogs['agent-1'], state.selectedModels[sessionB]), modelA);
  assert.equal(newChatKey('agent-1') in state.selectedModels, false);
});

test('failed new chat submission keeps the temporary model selection', async () => {
  resetStore();
  const catalog: AgentModelCatalog = { selectable: true, models: [modelA, modelB], default: modelA };
  installFetch((url) => {
    if (url === '/api/v1/agents/agent-1/models') return json(200, catalog);
    if (url === '/api/v1/agents/agent-1/requests') return json(503, { error: 'unavailable' });
    return json(404, { error: 'not found' });
  });

  await useChatStore.getState().ensureModelCatalog('agent-1');
  useChatStore.getState().setSelectedModel(newChatKey('agent-1'), modelB);

  await assert.rejects(() => useChatStore.getState().startSession('question', 'agent-1'));
  const state = useChatStore.getState();
  assert.deepEqual(state.selectedModels[newChatKey('agent-1')], modelB);
  assert.equal(state.sessions.length, 0);
});

test('non-OIDC new chat consumes the temporary model only after submit succeeds', async () => {
  resetStore(false);
  const catalog: AgentModelCatalog = { selectable: true, models: [modelA, modelB], default: modelA };
  const posts: Array<Record<string, unknown>> = [];
  let failSubmit = false;
  installFetch((url, init) => {
    if (url === '/api/v1/agents/agent-1/models') return json(200, catalog);
    if (url === '/api/v1/agents/agent-1/requests') {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      posts.push(body);
      if (failSubmit) return json(503, { error: 'unavailable' });
      const model = (body.model as ModelRef | undefined) ?? null;
      return json(202, {
        request: completedRequest(`r-${posts.length}`, String(body.aggregateId), model),
        created: true,
      });
    }
    return json(404, { error: 'not found' });
  });

  await useChatStore.getState().ensureModelCatalog('agent-1');
  useChatStore.getState().setSelectedModel(newChatKey('agent-1'), modelB);

  const sessionA = await useChatStore.getState().startSession('question A', 'agent-1');
  await settle();
  assert.deepEqual(posts[0].model, modelB);
  let state = useChatStore.getState();
  assert.deepEqual(state.selectedModels[sessionA], modelB);
  assert.equal(newChatKey('agent-1') in state.selectedModels, false);

  // 提交失败（非目录类错误）时保留临时选择，不写入会话
  failSubmit = true;
  useChatStore.getState().setSelectedModel(newChatKey('agent-1'), modelB);
  const sessionB = await useChatStore.getState().startSession('question B', 'agent-1');
  await settle();
  state = useChatStore.getState();
  assert.deepEqual(state.selectedModels[newChatKey('agent-1')], modelB);
  assert.equal(sessionB in state.selectedModels, false);
  assert.equal(posts.length, 2);
});

test('temporary model selection is scoped per agent', async () => {
  resetStore();
  const catalogOne: AgentModelCatalog = { selectable: true, models: [modelA, modelB], default: modelA };
  const catalogTwo: AgentModelCatalog = { selectable: true, models: [modelC], default: modelC };
  const posts: Array<{ agentId: string; body: Record<string, unknown> }> = [];
  installFetch((url, init) => {
    const models = /^\/api\/v1\/agents\/([^/]+)\/models$/.exec(url);
    if (models) return json(200, models[1] === 'agent-1' ? catalogOne : catalogTwo);
    const submit = /^\/api\/v1\/agents\/([^/]+)\/requests$/.exec(url);
    if (submit) {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      posts.push({ agentId: submit[1], body });
      const model = (body.model as ModelRef | undefined) ?? null;
      return json(202, {
        request: { ...completedRequest(`r-${posts.length}`, `chat-${posts.length}`, model), agentId: submit[1] },
        created: true,
      });
    }
    return json(404, { error: 'not found' });
  });

  await useChatStore.getState().ensureModelCatalog('agent-1');
  await useChatStore.getState().ensureModelCatalog('agent-2');
  useChatStore.getState().setSelectedModel(newChatKey('agent-1'), modelB);

  // agent-1 的临时选择存在时，在 agent-2 新建会话不得复用该选择
  await useChatStore.getState().startSession('question for agent 2', 'agent-2');
  assert.equal(posts[0].agentId, 'agent-2');
  assert.deepEqual(posts[0].body.model, modelC);
  assert.equal(newChatKey('agent-2') in useChatStore.getState().selectedModels, false);
  // agent-1 的临时选择仍在，随后在 agent-1 新建使用它
  assert.deepEqual(useChatStore.getState().selectedModels[newChatKey('agent-1')], modelB);
  await useChatStore.getState().startSession('question for agent 1', 'agent-1');
  assert.deepEqual(posts[1].body.model, modelB);
  assert.equal(newChatKey('agent-1') in useChatStore.getState().selectedModels, false);
});

test('transient catalog failures are not cached and recover on retry', async () => {
  resetStore();
  let calls = 0;
  let mode: 'network' | '503' | 'ok' = 'network';
  const catalog: AgentModelCatalog = { selectable: true, models: [modelA], default: modelA };
  installFetch((url) => {
    if (url === '/api/v1/agents/agent-1/models') {
      calls += 1;
      if (mode === 'network') throw new TypeError('network down');
      if (mode === '503') return json(503, { error: 'unavailable' });
      return json(200, catalog);
    }
    return json(404, { error: 'not found' });
  });

  // 网络错误不写入永久缓存
  await useChatStore.getState().ensureModelCatalog('agent-1');
  assert.equal(calls, 1);
  assert.equal(useChatStore.getState().modelCatalogs['agent-1'], undefined);

  // 5xx 同样可恢复
  mode = '503';
  await useChatStore.getState().ensureModelCatalog('agent-1');
  assert.equal(calls, 2);
  assert.equal(useChatStore.getState().modelCatalogs['agent-1'], undefined);

  mode = 'ok';
  await useChatStore.getState().ensureModelCatalog('agent-1');
  assert.equal(calls, 3);
  assert.equal(useChatStore.getState().modelCatalogs['agent-1']?.selectable, true);

  // 已成功加载的目录仍走缓存
  await useChatStore.getState().ensureModelCatalog('agent-1');
  assert.equal(calls, 3);
});

test('catalog 404 from an older control plane stays cached as not selectable', async () => {
  resetStore();
  let calls = 0;
  installFetch(() => {
    calls += 1;
    return json(404, { error: 'not found' });
  });

  await useChatStore.getState().ensureModelCatalog('agent-1');
  await useChatStore.getState().ensureModelCatalog('agent-1');
  assert.equal(calls, 1);
  assert.deepEqual(useChatStore.getState().modelCatalogs['agent-1'], {
    selectable: false,
    models: [],
    default: null,
  });
});

test('400 model not allowed invalidates and refreshes the catalog, falls back to default, and never auto-resends', async () => {
  resetStore();
  let catalogCalls = 0;
  let submitCalls = 0;
  let currentCatalog: AgentModelCatalog = { selectable: true, models: [modelA, modelB], default: modelA };
  let rejectNextSubmit = false;
  installFetch((url, init) => {
    if (url === '/api/v1/agents/agent-1/models') {
      catalogCalls += 1;
      return json(200, currentCatalog);
    }
    if (url === '/api/v1/agents/agent-1/requests') {
      submitCalls += 1;
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      if (rejectNextSubmit) return json(400, { error: 'model not allowed' });
      const model = (body.model as ModelRef | undefined) ?? null;
      return json(202, {
        request: completedRequest(`r-${submitCalls}`, 'chat-1', model),
        created: true,
      });
    }
    return json(404, { error: 'not found' });
  });

  await useChatStore.getState().ensureModelCatalog('agent-1');
  useChatStore.getState().setSelectedModel(newChatKey('agent-1'), modelB);
  const sessionId = await useChatStore.getState().startSession('first turn', 'agent-1');
  assert.equal(submitCalls, 1);
  assert.deepEqual(useChatStore.getState().selectedModels[sessionId], modelB);

  // 管理员移除了 model-b，下一次提交被拒绝
  currentCatalog = { selectable: true, models: [modelA, modelC], default: modelA };
  rejectNextSubmit = true;
  useChatStore.getState().sendInSession(sessionId, 'second turn');
  await settle();

  assert.equal(submitCalls, 2);
  // 目录失效并刷新一次，被拒选择被清除并退回当前默认
  const state = useChatStore.getState();
  assert.equal(catalogCalls, 2);
  assert.deepEqual(state.modelCatalogs['agent-1'], currentCatalog);
  assert.equal(sessionId in state.selectedModels, false);
  assert.deepEqual(effectiveModel(state.modelCatalogs['agent-1'], state.selectedModels[sessionId]), modelA);

  // 未自动重发被拒消息（等待后请求数与目录请求数都不再增长）
  await settle(80);
  assert.equal(submitCalls, 2);
  assert.equal(catalogCalls, 2);
  const session = useChatStore.getState().sessions.find((item) => item.id === sessionId);
  const lastAssistant = session?.messages.filter((message) => message.role === 'assistant').at(-1);
  assert.ok(lastAssistant?.role === 'assistant');
  assert.ok(
    lastAssistant.blocks.some(
      (block) => block.type === 'notice' && block.text.includes('model not allowed'),
    ),
  );
});
