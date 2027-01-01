import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { digest } from '../../server/docs-archive.ts';
import { readJson, sendJson } from '../../server/http.ts';
import { DOCS_MEDIA_TYPE, MARKDOWN_MEDIA_TYPE } from '../../shared/docs-poc.ts';

const agent = { id: 'synthetic-agent', name: 'Synthetic Docs', enabled: true, isDefault: true };
const key = 'synthetic-tenant-key';

export function fakeVela(bytes: Buffer, mediaType = DOCS_MEDIA_TYPE) {
  const artifacts = new Map<string, {
    id: string; tenantId: string; name: string; state: string; mediaType: string; digest: string;
    size: number; uri: string; requestId: string; createdAt: string; updatedAt: string;
  }>();
  const contents = new Map<string, Buffer>();
  interface RequestRow {
    id: string; agentId: string; tenantId: string; aggregateId: string; requestId: string; prompt: string; promptPreview: string;
    status: string; createdAt: string; answer?: { text: string }; producedArtifacts?: Array<{ artifact: unknown; ref: unknown }>;
  }
  const requests = new Map<string, RequestRow>();
  const feedbackBodies: unknown[] = [];
  let loseNextFeedbackReply = false;

  function submit(aggregateId: string, requestId: string, prompt: string,
    publication = { bytes, mediaType }): RequestRow {
    const row: RequestRow = {
      id: randomUUID(), agentId: agent.id, tenantId: 'synthetic-tenant', aggregateId, requestId, prompt,
      promptPreview: prompt.slice(0, 200), status: 'completed', createdAt: new Date().toISOString(),
    };
    if (requestId.startsWith('studio-docs-')) {
      row.answer = { text: 'Synthetic candidate: clarify the milestone and list the next step.' };
    } else {
      const id = randomUUID();
      const ref = { uri: `vela-artifact://artifacts/synthetic-tenant/${id}`,
        name: publication.mediaType === MARKDOWN_MEDIA_TYPE ? 'release-notes.md' : 'release-notes.zip',
        mediaType: publication.mediaType, digest: `sha256:${digest(publication.bytes)}`, size: publication.bytes.length };
      const artifact = { id, tenantId: row.tenantId, requestId: row.id, createdAt: row.createdAt,
        updatedAt: row.createdAt, state: 'uploaded', ...ref };
      artifacts.set(id, artifact);
      contents.set(id, publication.bytes);
      row.answer = { text: 'Published the synthetic release notes.' };
      row.producedArtifacts = [{ artifact, ref }];
    }
    requests.set(requestId, row);
    return row;
  }

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const path = url.pathname;
    if (path === '/healthz') return sendJson(res, 200, { status: 'ok' });
    if (path.startsWith('/v1/artifacts/download/')) {
      const artifact = artifacts.get(path.split('/').at(-1)!);
      if (!artifact || artifact.state !== 'uploaded') return sendJson(res, 410, { error: 'expired' });
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Disposition': `attachment; filename="${artifact.name}"` });
      return res.end(contents.get(artifact.id));
    }
    if (req.headers.authorization !== `Bearer ${key}`) return sendJson(res, 401, { error: 'unauthorized' });
    if (path === '/v1/agents') return sendJson(res, 200, { agents: [agent] });
    if (path === `/v1/agents/${agent.id}/requests` && req.method === 'POST') {
      const body = await readJson(req) as { requestId: string; aggregateId: string; prompt: string };
      if (body.requestId.startsWith('studio-docs-')) feedbackBodies.push(body);
      const existing = requests.get(body.requestId);
      if (existing && (existing.prompt !== body.prompt || existing.aggregateId !== body.aggregateId)) return sendJson(res, 409, { error: 'idempotency key conflict' });
      const row = existing ?? submit(body.aggregateId, body.requestId, body.prompt);
      if (body.requestId.startsWith('studio-docs-') && loseNextFeedbackReply) {
        loseNextFeedbackReply = false;
        return res.destroy();
      }
      return sendJson(res, 202, { request: row, created: !existing });
    }
    if (path === '/v1/requests') {
      const aggregate = url.searchParams.get('aggregateId');
      return sendJson(res, 200, { items: [...requests.values()].reverse().filter((row) => !aggregate || row.aggregateId === aggregate), nextCursor: null });
    }
    if (path.startsWith('/v1/requests/')) {
      const row = [...requests.values()].find(({ id }) => id === path.split('/')[3]);
      if (row && path.endsWith('/events')) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        return res.end(`event: request\ndata: ${JSON.stringify(row)}\n\n`);
      }
      if (row) return sendJson(res, 200, { request: row });
    }
    if (path === '/v1/artifacts' && req.method === 'GET') {
      const listed = [...artifacts.values()].filter((artifact) => artifact.state === 'uploaded').sort(
        (a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id),
      );
      const start = Math.max(0, listed.findIndex((artifact) => artifact.id === url.searchParams.get('cursor')) + 1);
      const limit = Number(url.searchParams.get('limit')) || 20;
      const page = listed.slice(start, start + limit);
      return sendJson(res, 200, {
        items: page.map((artifact) => ({ artifact })),
        nextCursor: start + page.length < listed.length ? page.at(-1)?.id : null,
      });
    }
    const id = /^\/v1\/artifacts\/([a-z0-9-]+)(\/download-url)?$/.exec(path);
    const artifact = id && artifacts.get(id[1]!);
    if (artifact) {
      if (artifact.state !== 'uploaded') return sendJson(res, 410, { error: 'expired' });
      return sendJson(res, 200, id[2] ? { download: { url: `/v1/artifacts/download/${artifact.id}` } } : { artifact });
    }
    return sendJson(res, 404, { error: 'not found' });
  }
  const server = createServer((req, res) => void handle(req, res).catch(() => sendJson(res, 500, { error: 'fake Vela request failed' })));
  return { server, submit, key, artifacts, requests, feedbackBodies, loseReply: () => { loseNextFeedbackReply = true; } };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const filename = process.argv[2]!;
  const { server } = fakeVela(await readFile(filename), filename.endsWith('.zip') ? DOCS_MEDIA_TYPE : MARKDOWN_MEDIA_TYPE);
  server.listen(8808, '127.0.0.1', () => console.log('Synthetic Vela listening on http://127.0.0.1:8808'));
}
