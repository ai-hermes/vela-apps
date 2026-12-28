import { createServer } from 'node:http';
import { z } from 'zod';
import { HttpError, json, parse, readJson, uuidPattern } from './http.js';
import { createActorVerifier, createMemory } from './memory.js';
import { callbackRoute, notificationRoutes } from './notifications.js';
import { createOidc } from './oidc.js';
import { scheduleRoutes } from './scheduler.js';
import { createSessions } from './store.js';
import { createVela } from './vela.js';

const submission = z.strictObject({
  requestId: z.uuid(),
  prompt: z.string().trim().min(1).refine((prompt) => !prompt.includes('\0') && prompt.isWellFormed() && Buffer.byteLength(prompt) <= 64 * 1024),
});
const sessionPath = /^\/api\/sessions\/([a-z0-9-]{1,63})\/(rotate|requests)$/;

export function createApp(pool, options) {
  const oidc = createOidc(pool, options);
  const sessions = createSessions(pool, options);
  const vela = createVela(options);
  const memory = createMemory(pool, vela, createActorVerifier(options));

  const schedules = scheduleRoutes(pool, options, sessions);
  const notifications = notificationRoutes(pool, options);
  const callback = callbackRoute(pool, options, vela);

  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url, options.publicUrl);
      const { pathname } = url;
      const method = req.method;
      if (method === 'GET' && pathname === '/healthz') return json(res, 200, { status: 'ok' });
      if (pathname === '/mcp') return await memory(req, res);
      if (await oidc.route(req, res, url)) return;
      if (await callback(req, res, url)) return;
      if (!pathname.startsWith('/api/')) throw new HttpError(404, 'route not found');
      const user = await oidc.identity(req);
      if (!user) throw new HttpError(401, 'login required');
      if (method === 'POST') {
        oidc.assertWrite(req, user);
        if (url.search) throw new HttpError(400, 'unexpected query parameters');
      }

      if (await schedules(req, res, url, user, oidc.assertWrite)) return;
      if (await notifications(req, res, url, user, assertEmpty)) return;

      if (method === 'POST' && pathname === '/api/sessions/current') {
        await assertEmpty(req);
        return json(res, 200, { session: await sessions.current(user) });
      }
      if (method === 'GET' && pathname === '/api/sessions') {
        return json(res, 200, { sessions: await sessions.history(user) });
      }
      const path = sessionPath.exec(pathname);
      if (path) {
        const [, aggregateId, action] = path;
        if (method === 'POST' && action === 'rotate') {
          await assertEmpty(req);
          return json(res, 201, { session: await sessions.rotate(user, aggregateId, vela.hasActiveRequests) });
        }
        if (method === 'GET' && action === 'requests') {
          await sessions.assertOwned(user, aggregateId);
          const cursor = url.searchParams.get('cursor');
          if (cursor?.length > 1024) throw new HttpError(400, 'invalid cursor');
          return json(res, 200, await vela.list(aggregateId, cursor));
        }
        if (method === 'POST' && action === 'requests') {
          const input = parse(submission, await readJson(req));
          const requestId = input.requestId.toLowerCase();
          const result = await sessions.submit(user, aggregateId, { requestId, prompt: input.prompt }, async (deadline) => {
            await vela.assertDedicated(deadline);
            return vela.submit({ aggregateId, requestId: `${aggregateId}:${requestId}`, prompt: input.prompt }, deadline);
          });
          return json(res, 202, result);
        }
      }
      const id = /^\/api\/requests\/([^/]+)$/.exec(pathname)?.[1];
      if (method === 'GET' && id && uuidPattern.test(id)) {
        const result = await vela.request(id.toLowerCase());
        await sessions.assertOwned(user, result.request.aggregateId);
        return json(res, 200, result);
      }
      throw new HttpError(404, 'route not found');
    } catch (error) {
      if (error instanceof HttpError) return json(res, error.status, { error: error.message });
      console.error('personal-agent request failed', error.code ?? error.name);
      json(res, 503, { error: 'personal agent unavailable' });
    }
  });
}

const empty = z.strictObject({});
async function assertEmpty(req) {
  if (req.headers['transfer-encoding'] || Number(req.headers['content-length']) > 0) {
    parse(empty, await readJson(req, 1024));
  }
}
