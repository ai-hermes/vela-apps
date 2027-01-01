import { aggregatePattern, HttpError, uuidPattern } from './http.js';

export class VelaError extends HttpError {
  constructor(status, message, code, retryable = false) {
    super(status, message);
    this.code = code;
    this.retryable = retryable;
  }
}

async function rejection(response) {
  const { status } = response;
  if (status === 400) {
    const body = await response.json().catch(() => null);
    if (body?.error === 'callback endpoint not registered') {
      return new VelaError(400, body.error, 'callback_endpoint_not_registered');
    }
    return new VelaError(400, 'invalid Vela request', 'vela_http_400');
  }
  await response.body?.cancel().catch(() => {});
  if (status === 404) return new VelaError(404, 'Vela resource not found', 'vela_http_404');
  if (status === 409) return new VelaError(409, 'Vela request conflict', 'request_conflict');
  if (status === 429) return new VelaError(429, 'Vela request rate limit or quota exceeded', 'vela_http_429', true);
  if (status >= 400 && status < 500) {
    return new VelaError(status, 'Vela rejected the request', `vela_http_${status}`, status === 408);
  }
  return new VelaError(503, 'Vela unavailable', `vela_http_${status}`, status >= 500);
}

export function createVela({ velaUrl, tenantKey, adminToken, tenantId, agentId }) {
  const agent = `/v1/agents/${agentId}`;
  async function call(path, { credential = tenantKey, timeout = 5000, body, deadline = Infinity } = {}) {
    try {
      const headers = { Authorization: `Bearer ${credential}`, Accept: 'application/json' };
      if (body) headers['Content-Type'] = 'application/json';
      const payload = body && JSON.stringify(body);
      const remaining = Math.floor(Math.min(timeout, deadline - performance.now()));
      if (remaining <= 0) throw new VelaError(503, 'Vela deadline exceeded', 'vela_timeout', true);
      const response = await fetch(new URL(path, velaUrl), {
        method: body ? 'POST' : 'GET', headers, body: payload,
        redirect: 'manual', signal: AbortSignal.timeout(remaining),
      });
      if (!response.ok) throw await rejection(response);
      return await response.json();
    } catch (error) {
      if (error instanceof VelaError) throw error;
      const code = error.name === 'TimeoutError' ? 'vela_timeout' :
        error instanceof SyntaxError ? 'vela_invalid_response' : 'vela_network';
      throw new VelaError(503, 'Vela unavailable', code, true);
    }
  }

  function matchesRequest(request, aggregateId = request?.aggregateId) {
    return request?.tenantId === tenantId && request.agentId === agentId &&
      typeof aggregateId === 'string' && aggregatePattern.test(aggregateId) && request.aggregateId === aggregateId &&
      typeof request.id === 'string' && uuidPattern.test(request.id);
  }

  function validateRequest(request, aggregateId) {
    if (!matchesRequest(request, aggregateId)) {
      throw new HttpError(404, 'request not found');
    }
  }

  return {
    async assertDedicated(deadline) {
      const result = await call(agent, { deadline });
      if (result?.agent?.id !== agentId || result.agent.tenantId !== tenantId ||
          result.agent.isolationPolicy !== 'dedicated' || result.agent.enabled !== true) {
        throw new VelaError(503, 'configured Vela agent must be enabled and dedicated', 'vela_agent_not_dedicated');
      }
    },
    async submit(body, deadline) {
      const result = await call(`${agent}/requests`, { body, timeout: 70_000, deadline });
      if (!matchesRequest(result?.request, body.aggregateId) || result.request.requestId !== body.requestId) {
        throw new VelaError(503, 'unexpected Vela response', 'vela_invalid_response', true);
      }
      return result;
    },
    async hasActiveRequests(aggregateId) {
      // Check queued first, so a request moving from queued to admitted cannot evade both queries.
      for (const status of ['queued', 'admitted']) {
        const query = new URLSearchParams({ aggregateId, status, limit: '1' });
        const result = await call(`${agent}/requests?${query}`);
        if (!Array.isArray(result.items) || result.items.some((item) => item.status !== status)) {
          throw new HttpError(503, 'unexpected Vela request list');
        }
        for (const item of result.items) validateRequest(item, aggregateId);
        if (result.items.length) return true;
      }
      return false;
    },
    async list(aggregateId, cursor, deadline) {
      const query = new URLSearchParams({ aggregateId });
      if (cursor) query.set('cursor', cursor);
      const result = await call(`${agent}/requests?${query}`, { deadline });
      if (!Array.isArray(result?.items) || result.items.some((item) => !matchesRequest(item, aggregateId))) {
        throw new VelaError(503, 'unexpected Vela request list', 'vela_invalid_response', true);
      }
      return result;
    },
    async input(id, body, deadline) {
      return call(`/v1/requests/${id}/input`, { body, deadline });
    },
    async request(id, deadline) {
      const result = await call(`/v1/requests/${id}`, { deadline });
      validateRequest(result.request);
      if (result.request.id !== id) throw new HttpError(404, 'request not found');
      return result;
    },
    async lookup(actor) {
      let binding;
      try {
        binding = await call(`/admin/v1/actor-bindings/lookup?${new URLSearchParams(actor)}`, { credential: adminToken });
      } catch (error) {
        if (error.status === 404) throw new HttpError(403, 'actor has no current personal session');
        throw new HttpError(503, 'actor binding lookup unavailable');
      }
      if (binding.tenantId !== tenantId || binding.agentId !== agentId || binding.isolation !== 'dedicated' ||
          typeof binding.aggregateId !== 'string' || !aggregatePattern.test(binding.aggregateId) ||
          !Number.isSafeInteger(binding.generation) || binding.generation < 1) {
        throw new HttpError(403, 'actor has no current personal session');
      }
      return binding;
    },
  };
}
