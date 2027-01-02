import type { IncomingMessage, ServerResponse } from 'node:http';
import { HttpError, sendJson } from '../http.ts';
import { assertAggregateId } from '../route-context.ts';

export interface PersonalAgentContext {
  ownerSubject?: string;
  issuer?: string;
  base?: string;
  token?: string;
  fetchImpl: typeof fetch;
}

/** Read-only Studio bridge. Personal Agent retains the authoritative user → aggregate mapping. */
export async function personalAgentRoutes(
  ctx: PersonalAgentContext,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  rest: string[],
): Promise<void> {
  if (!ctx.ownerSubject || !ctx.issuer) throw new HttpError(404, 'not found');
  if ((req.method ?? 'GET') !== 'GET') throw new HttpError(405, 'method not allowed');
  if (!ctx.base || !ctx.token) throw new HttpError(503, 'Personal Agent is not configured');

  let path: string;
  if (rest.length === 1 && rest[0] === 'sessions') {
    if (url.search) throw new HttpError(400, 'unexpected query parameters');
    path = '/api/sessions';
  } else if (rest.length === 3 && rest[0] === 'sessions' && rest[2] === 'requests') {
    try { assertAggregateId(rest[1]); } catch { throw new HttpError(400, 'invalid aggregateId'); }
    if ([...url.searchParams.keys()].some((key) => key !== 'cursor')) {
      throw new HttpError(400, 'invalid query');
    }
    path = `/api/sessions/${encodeURIComponent(rest[1])}/requests${url.search}`;
  } else {
    throw new HttpError(404, 'not found');
  }

  let response: Response;
  try {
    response = await ctx.fetchImpl(`${ctx.base.replace(/\/+$/, '')}${path}`, {
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${ctx.token}`,
        'X-Studio-Subject': ctx.ownerSubject,
        'X-Studio-Issuer': ctx.issuer,
      },
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    throw new HttpError(502, 'Personal Agent is unavailable');
  }
  const data = await response.json().catch(() => null) as { error?: unknown } | null;
  if (!response.ok) {
    const status = response.status === 400 || response.status === 404 ? response.status : 502;
    throw new HttpError(status, typeof data?.error === 'string' ? data.error : 'Personal Agent request failed');
  }
  if (data === null) throw new HttpError(502, 'Personal Agent returned an invalid response');
  sendJson(res, 200, data, { 'Cache-Control': 'no-store' });
}
