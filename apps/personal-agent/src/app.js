import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { watchApprovals } from './approvals.js';
import { feishuRoute } from './feishu.js';
import { hash, HttpError, json, parse, readJson, uuidPattern } from './http.js';
import { createActorVerifier, createMemory } from './memory.js';
import { callbackRoute, notificationRoutes } from './notifications.js';
import { createOidc } from './oidc.js';
import { memoryRoutes } from './memories.js';
import { scheduleRoutes } from './scheduler.js';
import { createSessions } from './store.js';
import { createVela } from './vela.js';

const submission = z.strictObject({
  requestId: z.uuid(),
  prompt: z.string().trim().min(1).refine((prompt) => !prompt.includes('\0') && prompt.isWellFormed() && Buffer.byteLength(prompt) <= 64 * 1024),
});
const sessionPath = /^\/api\/sessions\/([a-z0-9-]{1,63})\/(rotate|requests)$/;
const studioSessionPath = /^\/api\/sessions\/[a-z0-9-]{1,63}\/requests$/;
const webRoot = new URL('../web/dist/', import.meta.url);
const contentTypes = { js: 'text/javascript', css: 'text/css' };

export function createApp(pool, options) {
  const oidc = createOidc(pool, options);
  const sessions = createSessions(pool, options);
  const vela = createVela(options);
  const memory = createMemory(pool, vela, createActorVerifier(options));

  const schedules = scheduleRoutes(pool, options, sessions);
  const notifications = notificationRoutes(pool, options);
  const memories = memoryRoutes(pool, options);
  const callback = callbackRoute(pool, options, vela);
  const feishu = feishuRoute(pool, options, vela);
  const studioCredential = options.studioToken && Buffer.from(hash(`Bearer ${options.studioToken}`));

  // Studio is a trusted server-side client. It can only read session history for
  // the verified OIDC subject it asserts; all ownership checks remain below.
  function studioIdentity(req, url) {
    if (!studioCredential || req.method !== 'GET' ||
        (url.pathname !== '/api/sessions' && !studioSessionPath.test(url.pathname))) return undefined;
    const supplied = Buffer.from(hash(req.headers.authorization ?? ''));
    const subject = req.headers['x-studio-subject'];
    if (!timingSafeEqual(supplied, studioCredential) || req.headers['x-studio-issuer'] !== options.issuerId ||
        typeof subject !== 'string' || !subject || subject.length > 512 || subject.includes('\0') || !subject.isWellFormed()) {
      throw new HttpError(401, 'login required');
    }
    return { issuer: req.headers['x-studio-issuer'], subject };
  }

  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url, options.publicUrl);
      const { pathname } = url;
      const method = req.method;
      if (await feishu(req, res, url)) return;
      if (await callback(req, res, url)) return;
      if (method === 'GET' && pathname === '/healthz') return json(res, 200, { status: 'ok' });
      if (pathname === '/mcp') return await memory(req, res);
      if (method === 'GET' && pathname === '/auth/callback' && req.headers['sec-fetch-mode'] === 'navigate' &&
          req.headers.accept?.includes('text/html') && await webFile('index.html')) {
        const writeHead = res.writeHead.bind(res);
        // The OIDC handler owns the callback. Only change the landing page for browser navigation.
        res.writeHead = (status, headers) => writeHead(status,
          status === 303 && headers?.Location === '/auth/session' ? { ...headers, Location: '/' } : headers);
      }
      if (await oidc.route(req, res, url)) return;
      if (!pathname.startsWith('/api/')) {
        if (await serveWeb(req, res, pathname)) return;
        throw new HttpError(404, 'route not found');
      }
      const user = await oidc.identity(req) ?? studioIdentity(req, url);
      if (!user) throw new HttpError(401, 'login required');
      if (method === 'POST') {
        oidc.assertWrite(req, user);
        if (url.search) throw new HttpError(400, 'unexpected query parameters');
      }

      if (await schedules(req, res, url, user, oidc.assertWrite)) return;
      if (await notifications(req, res, url, user, assertEmpty)) return;
      if (await memories(req, res, url, user)) return;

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
          await watchApprovals(pool, options, result.request);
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

async function webFile(path) {
  try {
    return await readFile(new URL(path, webRoot));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

async function serveWeb(req, res, pathname) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return false;
  const asset = /^\/assets\/[\w-]+-[\w-]+\.(js|css)$/.exec(pathname);
  if (!asset && pathname !== '/' && pathname !== '/signed-out') return false;
  const file = await webFile(asset ? pathname.slice(1) : 'index.html');
  if (!file) return false;
  res.writeHead(200, {
    'Content-Type': `${asset ? contentTypes[asset[1]] : 'text/html'}; charset=utf-8`,
    'Content-Length': file.length,
    'Cache-Control': asset ? 'public, max-age=31536000, immutable' : 'no-cache',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
  });
  res.end(req.method === 'HEAD' ? undefined : file);
  return true;
}

const empty = z.strictObject({});
async function assertEmpty(req) {
  if (req.headers['transfer-encoding'] || Number(req.headers['content-length']) > 0) {
    parse(empty, await readJson(req, 1024));
  }
}
