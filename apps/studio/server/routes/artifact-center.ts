import type { IncomingMessage, ServerResponse } from 'node:http';
import { DOCS_MEDIA_TYPE } from '../../shared/docs-poc.ts';
import type { ArtifactFeedback, CenterArtifact } from '../../shared/artifact-center.ts';
import { HttpError, idParam, sendJson } from '../http.ts';
import { iso, type RouteContext } from '../route-context.ts';
import { velaKeyJson } from '../vela.ts';
import { ownedRequest } from './vela-v1.ts';

type OwnedRequest = Awaited<ReturnType<typeof ownedRequest>>['request'];

interface ArtifactMetadata {
  id: string;
  requestId?: string;
  tenantId?: string;
  mediaType?: string;
  name?: string;
  size?: number;
  state: string;
  expiresAt?: string;
  updatedAt?: string;
}

async function editorReachable(origin?: string): Promise<boolean> {
  if (!origin) return false;
  try {
    const response = await fetch(origin, { redirect: 'manual', signal: AbortSignal.timeout(1500) });
    await response.body?.cancel();
    return response.status >= 200 && response.status < 400;
  } catch {
    return false;
  }
}

function toArtifact(ctx: RouteContext, request: OwnedRequest, artifact: ArtifactMetadata, editorReady: boolean): CenterArtifact {
  // The editor currently accepts ZIP only. Update this predicate from #14's editor capability when available.
  const expired = artifact.state === 'expired' ||
    (artifact.expiresAt && Date.parse(artifact.expiresAt) <= ctx.now().valueOf());
  return {
    id: artifact.id,
    requestId: request.id,
    aggregateId: request.aggregateId,
    session: typeof request.promptPreview === 'string' ? request.promptPreview : request.aggregateId,
    name: artifact.name || artifact.id,
    size: artifact.size,
    updatedAt: iso(artifact.updatedAt),
    expiresAt: artifact.expiresAt,
    edit: artifact.mediaType !== DOCS_MEDIA_TYPE ? 'unsupported'
      : expired ? 'expired' : artifact.state === 'uploaded' && editorReady ? 'ready' : 'unavailable',
  };
}

interface FeedbackRow {
  thread_id: string;
  message_id: string;
  version: string;
  vela_request_id: string | null;
  created_at: Date | string;
  prompt: string;
}

function commentSummary(prompt: string): string | null {
  // The receipt freezes the sent comment, even if the editor snapshot later changes.
  const payloadStart = prompt.indexOf('\n');
  if (payloadStart < 0) return null;
  try {
    const text: unknown = JSON.parse(prompt.slice(payloadStart + 1))?.comment?.text;
    return typeof text === 'string' ? Array.from(text.replace(/\s+/g, ' ').trim()).slice(0, 160).join('') : null;
  } catch {
    return null;
  }
}

async function readFeedback(ctx: RouteContext, request: OwnedRequest, artifactId: string): Promise<ArtifactFeedback[]> {
  const rows = await ctx.db.query<FeedbackRow>(
    `SELECT f.thread_id, f.message_id, f.version, f.vela_request_id, f.created_at, f.prompt
     FROM docs_copies c JOIN docs_feedback f USING (editor_id)
     JOIN aggregate_ownership o ON o.aggregate_id = c.aggregate_id AND o.owner_subject = c.owner_subject
     WHERE c.tenant_id = $1 AND c.owner_subject = $2 AND c.source_request = $3 AND c.source_artifact = $4
       AND c.aggregate_id = $5 AND c.agent_id = $6 AND f.author_subject = c.owner_subject
     ORDER BY f.created_at DESC, f.thread_id, f.message_id LIMIT 50`,
    [request.tenantId, ctx.ownerSubject, request.id, artifactId, request.aggregateId, request.agentId],
  );
  // Keep the receipt even if Vela cannot currently return the follow-up request.
  const feedback: ArtifactFeedback[] = [];
  for (let i = 0; i < rows.length; i += 10) {
    feedback.push(...await Promise.all(rows.slice(i, i + 10).map(async (row) => {
      const id = row.vela_request_id;
      const detail = id ? await ownedRequest(ctx, id).catch(() => null) : null;
      const followUp = detail?.request;
      const status = followUp?.id === id && followUp?.tenantId === request.tenantId &&
        followUp.aggregateId === request.aggregateId && followUp.agentId === request.agentId ? followUp.status : null;
      return {
        threadId: row.thread_id, messageId: row.message_id, version: row.version,
        requestId: id, status, createdAt: iso(row.created_at), summary: commentSummary(row.prompt),
      };
    })));
  }
  return feedback;
}

export async function artifactCenterRoutes(
  ctx: RouteContext,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  ids: string[],
  editorOrigin?: string,
) {
  if (!ctx.ownerSubject || !ctx.tenant || !ctx.vela.key) throw new HttpError(404, 'not found');
  if (req.method !== 'GET') throw new HttpError(405, 'method not allowed');
  res.setHeader('Cache-Control', 'no-store');
  const tenantId = ctx.tenant.tenantId;

  if (ids.length === 2) {
    const requestId = idParam(ids[0]);
    const artifactId = idParam(ids[1]);
    const { request } = await ownedRequest(ctx, requestId);
    if (request.id !== requestId || request.tenantId !== tenantId) throw new HttpError(404, 'not found');
    const artifact = request.producedArtifacts?.find((entry) => entry?.artifact?.id === artifactId)?.artifact;
    let source: ArtifactMetadata;
    if (artifact) {
      source = artifact;
    } else {
      // Vela drops expired artifacts from live request details. A known copy still has receipts.
      const copy = await ctx.db.one(
        `SELECT 1 FROM docs_copies WHERE tenant_id = $1 AND owner_subject = $2 AND source_request = $3
         AND source_artifact = $4 AND aggregate_id = $5 AND agent_id = $6`,
        [tenantId, ctx.ownerSubject, requestId, artifactId, request.aggregateId, request.agentId],
      );
      if (!copy) throw new HttpError(404, 'not found');
      const current = await velaKeyJson(ctx.vela, { path: `/v1/artifacts/${encodeURIComponent(artifactId)}` }).catch(() => null);
      source = { id: artifactId, mediaType: DOCS_MEDIA_TYPE, state: current?.status === 410 ? 'expired' : 'unavailable' };
    }
    const [feedback, ready] = await Promise.all([
      readFeedback(ctx, request, artifactId),
      editorReachable(source.mediaType === DOCS_MEDIA_TYPE && source.state === 'uploaded' ? editorOrigin : undefined),
    ]);
    sendJson(res, 200, { artifact: toArtifact(ctx, request, source, ready), feedback });
    return;
  }
  if (ids.length) throw new HttpError(404, 'not found');

  const page = await velaKeyJson<{ items: Array<{ artifact: ArtifactMetadata }>; nextCursor?: string }>(ctx.vela, {
    path: '/v1/artifacts',
    query: { source: 'agent', limit: 20, cursor: url.searchParams.get('cursor') ?? undefined },
  });
  if (!page.ok || !Array.isArray(page.data?.items)) throw new HttpError(502, 'Vela 产物暂不可用');

  const onlyEditable = url.searchParams.get('editable') === 'true';
  const candidates = page.data.items.map((entry) => entry?.artifact).filter(
    (item): item is ArtifactMetadata & { requestId: string } => Boolean(item?.requestId) &&
      item.tenantId === tenantId && (!onlyEditable || item.mediaType === DOCS_MEDIA_TYPE),
  );
  const [requests, ready] = await Promise.all([
    Promise.all([...new Set(candidates.map((item) => item.requestId))].map(async (id) => {
      try {
        const { request } = await ownedRequest(ctx, id);
        return request.id === id && request.tenantId === tenantId ? request : null;
      }
      catch (error) {
        if (error instanceof HttpError && error.status === 404) return null;
        throw error;
      }
    })),
    editorReachable(candidates.some((item) => item.mediaType === DOCS_MEDIA_TYPE) ? editorOrigin : undefined),
  ]);
  const byId = new Map(requests.flatMap((request) => request ? [[request.id, request]] : []));
  const items = candidates.flatMap((item) => {
    const request = byId.get(item.requestId);
    return request?.producedArtifacts?.some((entry) => entry?.artifact?.id === item.id)
      ? [toArtifact(ctx, request, item, ready)] : [];
  });
  sendJson(res, 200, { items, nextCursor: page.data.nextCursor ?? null });
}
