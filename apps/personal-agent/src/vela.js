import { aggregatePattern, HttpError, uuidPattern } from './http.js';

export function createVela({ velaUrl, tenantKey, adminToken, tenantId, agentId }) {
  const agent = `/v1/agents/${agentId}`;
  async function call(path, { credential = tenantKey, timeout = 5000, body, deadline = Infinity } = {}) {
    try {
      const headers = { Authorization: `Bearer ${credential}`, Accept: 'application/json' };
      if (body) headers['Content-Type'] = 'application/json';
      const payload = body && JSON.stringify(body);
      const remaining = Math.floor(Math.min(timeout, deadline - performance.now()));
      if (remaining <= 0) throw new HttpError(503, 'Vela submission deadline exceeded');
      const response = await fetch(new URL(path, velaUrl), {
        method: body ? 'POST' : 'GET', headers, body: payload,
        redirect: 'error', signal: AbortSignal.timeout(remaining),
      });
      if (!response.ok) {
        await response.body?.cancel();
        if (response.status === 404) throw new HttpError(404, 'Vela resource not found');
        if (response.status === 409) throw new HttpError(409, 'Vela request conflict');
        if (response.status === 429) throw new HttpError(429, 'Vela request rate limit or quota exceeded');
        throw new HttpError(503, 'Vela unavailable');
      }
      return await response.json();
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(503, 'Vela unavailable');
    }
  }

  function validateRequest(request, aggregateId = request?.aggregateId) {
    if (request?.tenantId !== tenantId || request.agentId !== agentId ||
        typeof aggregateId !== 'string' || !aggregatePattern.test(aggregateId) || request.aggregateId !== aggregateId ||
        typeof request.id !== 'string' || !uuidPattern.test(request.id)) {
      throw new HttpError(404, 'request not found');
    }
  }

  return {
    async assertDedicated(deadline) {
      const result = await call(agent, { deadline });
      if (result.agent?.id !== agentId || result.agent.tenantId !== tenantId ||
          result.agent.isolationPolicy !== 'dedicated' || result.agent.enabled !== true) {
        throw new HttpError(503, 'configured Vela agent must be enabled and dedicated');
      }
    },
    async submit(body, deadline) {
      const result = await call(`${agent}/requests`, { body, timeout: 70_000, deadline });
      validateRequest(result.request, body.aggregateId);
      if (result.request.requestId !== body.requestId) throw new HttpError(503, 'unexpected Vela response');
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
    async list(aggregateId, cursor) {
      const query = new URLSearchParams({ aggregateId });
      if (cursor) query.set('cursor', cursor);
      const result = await call(`${agent}/requests?${query}`);
      for (const item of result.items) validateRequest(item, aggregateId);
      return result;
    },
    async request(id) {
      const result = await call(`/v1/requests/${id}`);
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
