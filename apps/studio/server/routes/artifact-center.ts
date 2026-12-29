import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { isDocsEditable } from '../../shared/docs-poc.ts';
import type { DocsPoc } from '../docs-editor-host.ts';
import type { ArtifactFeedback, CenterArtifact } from '../../shared/artifact-center.ts';
import { HttpError, idParam, sendJson } from '../http.ts';
import { ownedAggregateIds } from '../ownership.ts';
import { iso, type RouteContext } from '../route-context.ts';
import { velaKeyJson } from '../vela.ts';
import { ownedRequest, strictlyOlder } from './vela-v1.ts';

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
  createdAt?: string;
}

const CENTER_PAGE_SIZE = 20;
const VELA_PAGE_SIZE = 100;
const MAX_ARTIFACT_PAGES = 5;
const REQUEST_BATCH_SIZE = 10;
const MAX_REQUEST_DETAILS = 20;
const MAX_CACHED_REQUESTS = 10_000;
const RETRY_LOOKUP = Symbol('retry request lookup');
type RequestLookup = OwnedRequest | null | typeof RETRY_LOOKUP;
const requestAggregates = new WeakMap<RouteContext['vela'], Map<string, string>>();
const EDITOR_CACHE_MS = 5_000;
const editorProbes = new WeakMap<RouteContext['vela'], { expires: number; ready: Promise<boolean> }>();

interface CenterCursor {
  anchor: string | null;
  after?: { id: string; t: string };
}

// The upstream anchor can identify another owner's artifact. Authenticate and encrypt it,
// binding continuation to the same account, tenant and filter.
function centerCursor(key: string, owner: string, tenant: string, editable: boolean) {
  const secret = createHmac('sha256', key).update('studio/artifact-center/cursor/v1').digest();
  const scope = Buffer.from(JSON.stringify([owner, tenant, editable]));
  return {
    seal(cursor: CenterCursor): string {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', secret, iv).setAAD(scope);
      const ciphertext = Buffer.concat([cipher.update(JSON.stringify(cursor)), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString('base64url');
    },
    open(raw: string): CenterCursor {
      try {
        if (raw.length > 4096) throw new Error('oversized cursor');
        const bytes = Buffer.from(raw, 'base64url');
        if (bytes.length <= 28 || bytes.toString('base64url') !== raw) throw new Error('invalid encoding');
        const decipher = createDecipheriv('aes-256-gcm', secret, bytes.subarray(0, 12))
          .setAAD(scope).setAuthTag(bytes.subarray(12, 28));
        return JSON.parse(Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString('utf8'));
      } catch {
        throw new HttpError(400, 'invalid cursor');
      }
    },
  };
}

type EditorOrigins = Pick<DocsPoc, 'editorOrigin' | 'editorServiceOrigin'>;

async function probeEditor({ editorOrigin, editorServiceOrigin }: EditorOrigins): Promise<boolean> {
  try {
    const target = editorServiceOrigin ? `${editorServiceOrigin}/__open-artifacts/health` : editorOrigin;
    const headers = editorServiceOrigin ? {
      'x-forwarded-host': new URL(editorOrigin).host,
      'x-forwarded-proto': 'https',
    } : undefined;
    const response = await fetch(target, { headers, redirect: 'manual', signal: AbortSignal.timeout(1500) });
    await response.body?.cancel();
    return editorServiceOrigin ? response.ok : response.status >= 200 && response.status < 400;
  } catch {
    return false;
  }
}

async function editorReachable(ctx: RouteContext, editor?: EditorOrigins): Promise<boolean> {
  if (!editor) return false;
  const cached = editorProbes.get(ctx.vela);
  if (cached && cached.expires > ctx.now().valueOf()) return cached.ready;
  const entry = { expires: Infinity, ready: probeEditor(editor) };
  editorProbes.set(ctx.vela, entry);
  return entry.ready.finally(() => { entry.expires = ctx.now().valueOf() + EDITOR_CACHE_MS; });
}

function toArtifact(ctx: RouteContext, request: OwnedRequest, artifact: ArtifactMetadata, editable: boolean, editorReady: boolean): CenterArtifact {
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
    edit: !editable ? 'unsupported'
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
  const ids = new Set(rows.flatMap((row) => row.vela_request_id ? [row.vela_request_id] : []));
  const statuses = new Map<string, string>();
  if (ids.size) {
    const result = await velaKeyJson<{
      items: Array<Pick<OwnedRequest, 'id' | 'tenantId' | 'aggregateId' | 'agentId' | 'status'>>;
    }>(ctx.vela, {
      path: '/v1/requests',
      query: { aggregateId: request.aggregateId, agentId: request.agentId, limit: VELA_PAGE_SIZE },
    }).catch(() => null);
    if (result?.ok && Array.isArray(result.data?.items)) {
      for (const followUp of result.data.items) {
        if (followUp && ids.has(followUp.id) && followUp.tenantId === request.tenantId &&
            followUp.aggregateId === request.aggregateId && followUp.agentId === request.agentId &&
            typeof followUp.status === 'string') {
          statuses.set(followUp.id, followUp.status);
        }
      }
    }
  }
  // Preserve receipt history when a follow-up is outside the latest Vela page or unavailable.
  return rows.map((row) => ({
    threadId: row.thread_id, messageId: row.message_id, version: row.version,
    requestId: row.vela_request_id, status: statuses.get(row.vela_request_id ?? '') ?? null,
    createdAt: iso(row.created_at), summary: commentSummary(row.prompt),
  }));
}

async function scanArtifacts(ctx: RouteContext, owner: string, tenantId: string, onlyEditable: boolean, initial: CenterCursor) {
  const found: Array<{ item: ArtifactMetadata; request: OwnedRequest }> = [];
  const owned = await ownedAggregateIds(ctx.db, owner);
  if (owned.size === 0) return { found, next: null };

  let aggregates = requestAggregates.get(ctx.vela);
  if (!aggregates) {
    aggregates = new Map();
    requestAggregates.set(ctx.vela, aggregates);
  }
  const cache = aggregates;
  const requests = new Map<string, Promise<RequestLookup>>();
  let remaining = MAX_REQUEST_DETAILS;
  let { anchor } = initial;
  const { after } = initial;

  async function loadRequest(id: string, key: string): Promise<RequestLookup> {
    const result = await velaKeyJson<{ request: OwnedRequest }>(ctx.vela, {
      path: `/v1/requests/${encodeURIComponent(id)}`,
    }).catch(() => null);
    if (result?.status === 404) return null;
    if (!result?.ok) return RETRY_LOOKUP;
    const request = result.data?.request;
    if (request?.id !== id || request.tenantId !== tenantId || !request.aggregateId) return RETRY_LOOKUP;
    // Cache immutable routing only. Check current Studio ownership every time,
    // and use live request details to verify artifact membership on owned rows.
    if (!cache.has(key) && cache.size >= MAX_CACHED_REQUESTS) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    cache.set(key, request.aggregateId);
    return owned.has(request.aggregateId) ? request : null;
  }

  function getRequest(id: string) {
    const existing = requests.get(id);
    if (existing) return existing;
    const key = JSON.stringify([tenantId, id]);
    const aggregate = cache.get(key);
    if (aggregate && !owned.has(aggregate)) return Promise.resolve(null);
    if (remaining === 0) return undefined;
    remaining -= 1;
    const pending = loadRequest(id, key);
    requests.set(id, pending);
    return pending;
  }

  function resumeAfter(item: ArtifactMetadata): CenterCursor {
    if (!item.createdAt) throw new HttpError(502, 'Vela 产物暂不可用');
    return { anchor, after: { id: item.id, t: item.createdAt } };
  }

  function pauseBefore(previous?: ArtifactMetadata) {
    // Both the lookup budget and a retryable failure end the page at the last consumed candidate.
    return { found, next: previous ? resumeAfter(previous) : { anchor, after } };
  }

  for (let pageNumber = 0; pageNumber < MAX_ARTIFACT_PAGES; pageNumber += 1) {
    const page = await velaKeyJson<{ items: Array<{ artifact: ArtifactMetadata }>; nextCursor?: string }>(ctx.vela, {
      path: '/v1/artifacts',
      query: { source: 'agent', limit: VELA_PAGE_SIZE, cursor: anchor ?? undefined },
    });
    if (!page.ok || !Array.isArray(page.data?.items)) throw new HttpError(502, 'Vela 产物暂不可用');
    const { items, nextCursor } = page.data;
    const candidates = items.flatMap((entry, index) => {
      const item = entry?.artifact;
      if (!item?.requestId || item.tenantId !== tenantId || (onlyEditable && !isDocsEditable(item.mediaType))) return [];
      if (after && (!item.createdAt || !strictlyOlder({ id: item.id, t: item.createdAt }, after))) return [];
      return [{ item, index, requestId: item.requestId }];
    });
    let start = 0;
    while (start < candidates.length) {
      const batch: Array<Promise<RequestLookup>> = [];
      for (const { requestId } of candidates.slice(start, start + REQUEST_BATCH_SIZE)) {
        const pending = getRequest(requestId);
        if (!pending) break;
        batch.push(pending);
      }
      if (batch.length === 0) return pauseBefore(candidates[start - 1]?.item);
      const details = await Promise.all(batch);
      for (const [offset, request] of details.entries()) {
        const position = start + offset;
        if (request === RETRY_LOOKUP) return pauseBefore(candidates[position - 1]?.item);
        const { item, index } = candidates[position]!;
        if (!request?.producedArtifacts?.some((entry) => entry?.artifact?.id === item.id)) continue;
        found.push({ item, request });
        if (found.length < CENTER_PAGE_SIZE) continue;
        if (index === items.length - 1) return { found, next: nextCursor ? { anchor: nextCursor } : null };
        return { found, next: resumeAfter(item) };
      }
      start += batch.length;
    }
    if (!nextCursor) return { found, next: null };
    anchor = nextCursor;
  }
  return { found, next: { anchor, after } };
}

export async function artifactCenterRoutes(
  ctx: RouteContext,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  ids: string[],
  editor?: EditorOrigins,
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
      source = { id: artifactId, state: current?.status === 410 ? 'expired' : 'unavailable' };
    }
    const editable = !artifact || isDocsEditable(source.mediaType);
    const [feedback, ready] = await Promise.all([
      readFeedback(ctx, request, artifactId),
      editorReachable(ctx, editable && source.state === 'uploaded' ? editor : undefined),
    ]);
    sendJson(res, 200, { artifact: toArtifact(ctx, request, source, editable, ready), feedback });
    return;
  }
  if (ids.length) throw new HttpError(404, 'not found');

  const onlyEditable = url.searchParams.get('editable') === 'true';
  const cursor = centerCursor(ctx.vela.key, ctx.ownerSubject, tenantId, onlyEditable);
  const rawCursor = url.searchParams.get('cursor');
  const { found, next } = await scanArtifacts(ctx, ctx.ownerSubject, tenantId, onlyEditable,
    rawCursor === null ? { anchor: null } : cursor.open(rawCursor));
  const ready = await editorReachable(ctx, found.some(({ item }) =>
    isDocsEditable(item.mediaType) && item.state === 'uploaded') ? editor : undefined);
  sendJson(res, 200, {
    items: found.map(({ item, request }) => toArtifact(ctx, request, item, isDocsEditable(item.mediaType), ready)),
    nextCursor: next ? cursor.seal(next) : null,
  });
}
