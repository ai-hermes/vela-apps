import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { openDb, type Db } from '../../server/db.ts';
import { createApp } from '../../server/app.ts';
import { createOidc, type OidcOptions } from '../../server/oidc.ts';
import { claimAggregate } from '../../server/ownership.ts';
import { DOCS_MEDIA_TYPE } from '../../shared/docs-poc.ts';

const DATABASE_URL = process.env.STUDIO_TEST_DATABASE_URL ?? process.env.DATABASE_URL;
const options: OidcOptions = {
  issuer: 'https://identity.example.test/dex', clientId: 'studio', clientSecret: 'test-secret',
  publicUrl: 'https://studio.example.test', tenantId: 'test-tenant',
  allowedEmails: ['member@example.test'], allowedGroups: [],
};
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const artifact = {
  artifact: { id: 'art-1', name: 'report.txt', mediaType: 'text/plain', size: 14,
    uri: 'vela-artifact://artifacts/test-tenant/art-1', state: 'uploaded' },
  ref: { uri: 'vela-artifact://artifacts/test-tenant/art-1', name: 'report.txt', size: 14 },
};
const docs = {
  artifact: { ...artifact.artifact, id: 'art-docs', name: 'notes.zip', mediaType: DOCS_MEDIA_TYPE,
    tenantId: options.tenantId, requestId: 'req-1' },
  ref: { ...artifact.ref, name: 'notes.zip' },
};
const foreignDocs = { artifact: { ...docs.artifact, id: 'art-foreign', requestId: 'req-2', name: 'other.zip' }, ref: docs.ref };
const plain = { ...artifact, artifact: { ...artifact.artifact, tenantId: options.tenantId, requestId: 'req-1' } };
type ListedArtifact = typeof docs & { artifact: { createdAt?: string } };
let artifactPages: Map<string | null, { items: ListedArtifact[]; nextCursor: string | null }> | undefined;
const requestDetailFailures = new Map<string, number>();
let sourceExpired = false;
let editorReady = true;
let editorProbes = 0;
let clockOffset = 0;
let feedbackStatus = 'completed';
let feedbackUnavailable = false;
const quota = {
  effective: { maxConcurrent: 16, rpm: 60, dailyTokens: 10_000_000 },
  usage: { concurrent: 3, rpm: 7, dailyTokens: 1_520_033, day: '2026-12-27' },
};
const calls: Array<{ path: string; auth: string | null; query: URLSearchParams }> = [];
const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
  const headers = new Headers(init?.headers);
  calls.push({ path: url.pathname, auth: headers.get('authorization'), query: url.searchParams });
  const json = (status: number, body: unknown) => Response.json(body, { status });
  if (url.pathname === '/v1/quota') return json(200, quota);
  if (url.pathname === '/v1/artifacts') {
    assert.equal(url.searchParams.get('source'), 'agent');
    assert.equal(url.searchParams.get('limit'), '100');
    const cursor = url.searchParams.get('cursor');
    if (artifactPages) {
      const page = artifactPages.get(cursor);
      return page ? json(200, page) : json(400, { error: 'unknown cursor' });
    }
    return json(200, { items: [plain, ...(sourceExpired ? [] : [docs]), foreignDocs], nextCursor: null });
  }
  if (url.pathname === '/v1/artifacts/art-docs' && sourceExpired) return json(410, { error: 'expired' });
  if (url.pathname === '/v1/requests' && url.searchParams.get('aggregateId') === 'agg-u1') {
    if (feedbackUnavailable) return json(503, { error: 'unavailable' });
    const row = { id: 'req-feedback', tenantId: options.tenantId, aggregateId: 'agg-u1', agentId: 'agent-a',
      status: feedbackStatus };
    return json(200, { items: [
      { id: 'req-1', aggregateId: 'agg-u1', status: 'completed' },
      row,
      { ...row, id: 'req-other-aggregate', aggregateId: 'agg-u2' },
      { ...row, id: 'req-other-tenant', tenantId: 'other-tenant' },
      { ...row, id: 'req-other-agent', agentId: 'agent-b' },
    ], nextCursor: 'older-requests' });
  }
  if (url.pathname === '/v1/requests/req-1') {
    return json(200, { request: { id: 'req-1', tenantId: options.tenantId, aggregateId: 'agg-u1', agentId: 'agent-a',
      status: 'completed', producedArtifacts: sourceExpired ? [artifact] : [artifact, docs,
        ...[...artifactPages?.values() ?? []].flatMap(({ items }) => items.filter(({ artifact: item }) =>
          item.requestId === 'req-1' && item.id !== 'art-unlinked')),
      ] } });
  }
  if (url.pathname.startsWith('/v1/requests/')) {
    const status = requestDetailFailures.get(url.pathname.split('/').at(-1)!);
    if (status) return json(status, { error: 'synthetic request failure' });
  }
  if (url.pathname === '/v1/requests/req-rate-limited') {
    return json(200, { request: { id: 'req-rate-limited', tenantId: options.tenantId, aggregateId: 'agg-u1',
      agentId: 'agent-a', producedArtifacts: [{ artifact: { id: 'art-rate-limited' } }] } });
  }
  if (url.pathname.startsWith('/v1/requests/req-bulk-')) {
    const id = url.pathname.split('/').at(-1)!;
    return json(200, { request: { id, tenantId: options.tenantId, aggregateId: 'agg-u2', agentId: 'agent-a',
      producedArtifacts: [{ artifact: { id: id.replace('req-', 'art-') } }] } });
  }
  if (url.pathname === '/v1/requests/req-2') {
    return json(200, { request: { id: 'req-2', tenantId: options.tenantId, aggregateId: 'agg-u2', agentId: 'agent-a',
      status: 'completed', producedArtifacts: [foreignDocs] } });
  }
  if (url.pathname === '/v1/artifacts/art-1/download-url') {
    return json(200, { download: { url: '/v1/artifacts/download/token-1' } });
  }
  if (url.pathname === '/v1/artifacts/art-docs/download-url') {
    return json(200, { download: { url: '/v1/artifacts/download/token-docs' } });
  }
  if (url.pathname === '/v1/artifacts/download/token-docs') {
    return new Response('synthetic docs bytes', { headers: { 'content-disposition': 'attachment; filename="notes.zip"' } });
  }
  if (url.pathname === '/v1/artifacts/download/token-1') {
    return new Response('hello artifact', { headers: {
      'content-type': 'text/plain', 'content-disposition': 'attachment; filename="report.txt"',
    } });
  }
  return json(404, { error: 'not found' });
}) as typeof fetch;

let db: Db;
let server: Server;
let editor: Server;
let base: string;
let schema = '';

async function request(path: string, token?: string) {
  const headers = new Headers(token ? { cookie: `studio_session=${token}` } : undefined);
  const response = await fetch(`${base}${path}`, { headers, redirect: 'manual' });
  const text = await response.text();
  const body = text.startsWith('{') ? (JSON.parse(text) as unknown) : undefined;
  return { status: response.status, headers: response.headers, text, body };
}

before(async () => {
  schema = `studio_produced_artifacts_test_${Date.now().toString(36)}`;
  db = await openDb({ connectionString: DATABASE_URL!, schema });
  const oidc = createOidc(db, options);
  await claimAggregate(db, 'user-1', { aggregateId: 'agg-u1' });
  await claimAggregate(db, 'user-2', { aggregateId: 'agg-u2' });
  editor = createServer((req, res) => {
    editorProbes += 1;
    assert.equal(req.url, '/__open-artifacts/health');
    assert.equal(req.headers['x-forwarded-host'], 'editor.example.test');
    assert.equal(req.headers['x-forwarded-proto'], 'https');
    assert.equal(req.headers['x-vela-docs-service'], undefined);
    res.writeHead(editorReady ? 200 : 503).end();
  });
  await new Promise<void>((resolve) => editor.listen(0, '127.0.0.1', resolve));
  let app: ReturnType<typeof createApp>;
  server = createServer((req, res) => void app(req, res));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  app = createApp({ db, oidc, velaBase: 'http://vela.test', velaKey: 'server-only-tenant-key', fetchImpl,
    now: () => new Date(Date.now() + clockOffset),
    docsPoc: { studioOrigin: base, editorOrigin: 'https://editor.example.test',
      editorServiceOrigin: `http://127.0.0.1:${(editor.address() as AddressInfo).port}`, secret: 'b'.repeat(64) } });
  await db.query(
    `INSERT INTO oidc_sessions(token_hash,subject,issuer,display_name,email,tenant_id,csrf_token,expires_at) VALUES
     ($1,$2,$3,$4,$5,$6,$7,now()+interval '1 hour'),($8,$9,$10,$11,$12,$13,$14,now()+interval '1 hour')`,
    [hash('token-user-1'), 'user-1', options.issuer, 'user-1', 'user-1@example.test', 'test-tenant', 'csrf-1',
      hash('token-user-2'), 'user-2', options.issuer, 'user-2', 'user-2@example.test', 'test-tenant', 'csrf-2'],
  );
});

after(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => editor.close(() => resolve()));
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await db.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); await db.close();
});

test('artifact center scopes listings, edit state and existing Docs receipts to the signed-in owner', {
  skip: !DATABASE_URL,
}, async (t) => {
  const center = '/api/studio/artifacts/center';
  const detail = `${center}/req-1/art-docs`;
  const alice = 'token-user-1';
  const bob = 'token-user-2';
  t.after(async () => {
    editorReady = true;
    sourceExpired = false;
    feedbackUnavailable = false;
    feedbackStatus = 'completed';
    clockOffset += 6_000;
    await claimAggregate(db, 'user-1', { aggregateId: 'agg-u1' });
  });
  assert.equal((await request(center)).status, 401);
  const probesBefore = editorProbes;
  const [all, concurrentDetail] = await Promise.all([request(center, alice), request(detail, alice)]);
  assert.equal(JSON.parse(concurrentDetail.text).artifact.edit, 'ready');
  assert.equal(all.status, 200);
  assert.match(all.text, /report\.txt/);
  assert.doesNotMatch(all.text, /art-foreign/);
  const filtered = await request(`${center}?editable=true`, alice);
  assert.deepEqual(JSON.parse(filtered.text).items.map(({ id, edit }: { id: string; edit: string }) => [id, edit]), [
    ['art-docs', 'ready'],
  ]);
  assert.equal(JSON.parse(filtered.text).nextCursor, null);
  assert.doesNotMatch((await request(center, bob)).text, /art-docs|notes\.zip/);
  assert.equal((await request(detail, bob)).status, 404);
  assert.equal((await request(`${center}/req-1/art-foreign`, alice)).status, 404);
  assert.deepEqual(JSON.parse((await request(detail, alice)).text).feedback, []);
  assert.equal(editorProbes, probesBefore + 1);

  const createdAt = '2026-12-28T01:02:03.000Z';
  await db.query(`INSERT INTO docs_copies VALUES ($1,'user-1','req-1','art-docs','digest','agent-a','agg-u1','art_copy')`, [options.tenantId]);
  await db.query(`INSERT INTO docs_feedback
    (editor_id, thread_id, message_id, author_subject, version, request_key, prompt, created_at, vela_request_id)
    VALUES ('art_copy','thread','sent','user-1','version','key-1',$1,$2,'req-feedback'),
           ('art_copy','thread','pending','user-1','version','key-2',$1,$3,NULL),
           ('art_copy','thread','foreign','user-2','version','key-3',$1,$2,NULL)`,
  ['User-approved feedback.\n{"comment":{"text":"Clarify   this date."},"document":"private-draft"}', createdAt, '2026-12-27T01:02:03Z']);
  const receipts = await request('/api/studio/docs-poc/req-1/art-docs/receipts', alice);
  const beforeHistory = calls.length;
  const history = await request(detail, alice);
  assert.deepEqual(calls.slice(beforeHistory).map(({ path }) => path), ['/v1/requests/req-1', '/v1/requests']);
  assert.deepEqual(Object.fromEntries(calls.at(-1)!.query), { aggregateId: 'agg-u1', agentId: 'agent-a', limit: '100' });
  assert.equal(receipts.status, 200);
  const { artifact: item, feedback } = JSON.parse(history.text);
  assert.equal(item.aggregateId, 'agg-u1');
  assert.equal(item.edit, 'ready');
  assert.deepEqual(feedback.map(({ threadId, messageId, version, requestId }: Record<string, string>) =>
    ({ threadId, messageId, version, requestId })), JSON.parse(receipts.text));
  assert.deepEqual(feedback[0], {
    threadId: 'thread', messageId: 'sent', version: 'version', requestId: 'req-feedback',
    createdAt, summary: 'Clarify this date.', status: 'completed',
  });
  assert.equal(feedback[1].status, null);
  assert.doesNotMatch(history.text, /private-draft|art_copy/);

  editorReady = false;
  assert.equal(JSON.parse((await request(detail, alice)).text).artifact.edit, 'ready');
  clockOffset += 6_000;
  assert.equal(JSON.parse((await request(detail, alice)).text).artifact.edit, 'unavailable');
  assert.equal(editorProbes, probesBefore + 2);
  editorReady = true;
  assert.equal(JSON.parse((await request(detail, alice)).text).artifact.edit, 'unavailable');
  clockOffset += 6_000;
  assert.equal(JSON.parse((await request(detail, alice)).text).artifact.edit, 'ready');
  assert.equal(editorProbes, probesBefore + 3);
  const download = await request('/api/studio/artifacts/produced/req-1/art-docs/download', alice);
  assert.equal(download.status, 200);
  assert.equal(download.text, 'synthetic docs bytes');
  sourceExpired = true;
  const expired = JSON.parse((await request(detail, alice)).text);
  assert.equal(expired.artifact.edit, 'expired');
  assert.deepEqual(expired.feedback, feedback);

  const mismatches = ['req-other-aggregate', 'req-other-tenant', 'req-other-agent', 'req-missing'];
  for (const id of mismatches) {
    await db.query(`INSERT INTO docs_feedback
      (editor_id, thread_id, message_id, author_subject, version, request_key, prompt, vela_request_id)
      VALUES ('art_copy','thread',$1,'user-1','version',$1,'receipt',$1)`, [id]);
  }
  const statuses = async () => Object.fromEntries(JSON.parse((await request(detail, alice)).text).feedback
    .map(({ messageId, status }: { messageId: string; status: string | null }) => [messageId, status]));
  feedbackStatus = 'admitted';
  const withoutStatuses = { pending: null, ...Object.fromEntries(mismatches.map((id) => [id, null])) };
  assert.deepEqual(await statuses(), { ...withoutStatuses, sent: 'admitted' });
  feedbackStatus = 'completed';
  assert.deepEqual(await statuses(), { ...withoutStatuses, sent: 'completed' });
  feedbackUnavailable = true;
  assert.deepEqual(await statuses(), { ...withoutStatuses, sent: null });
  await db.query("DELETE FROM aggregate_ownership WHERE aggregate_id = 'agg-u1'");
  const beforeDenied = calls.length;
  assert.equal((await request(detail, alice)).status, 404);
  assert.deepEqual(calls.slice(beforeDenied).map(({ path }) => path), ['/v1/requests/req-1']);
});

test('artifact center fills pages across mixed ownership and resumes after an opaque capped scan', {
  skip: !DATABASE_URL,
}, async (t) => {
  t.after(() => { artifactPages = undefined; });
  const center = '/api/studio/artifacts/center?editable=true';
  const alice = 'token-user-1';
  const bob = 'token-user-2';
  const listed = (id: string, seed = docs): ListedArtifact => ({
    ...seed, artifact: { ...seed.artifact, id, createdAt: '2026-12-28T00:00:00Z' },
  });
  const owned = Array.from({ length: 22 }, (_, i) => listed(`art-${String(99 - i)}`));
  const unlinked = listed('art-unlinked');
  const crossTenant = listed('art-wrong-tenant', { ...docs, artifact: { ...docs.artifact, tenantId: 'other' } });
  artifactPages = new Map([
    [null, { items: [foreignDocs, plain], nextCursor: 'page-2' }],
    ['page-2', { items: [foreignDocs, unlinked, crossTenant, ...owned.slice(0, 15)], nextCursor: 'page-3' }],
    ['page-3', { items: [foreignDocs, ...owned.slice(15)], nextCursor: null }],
  ]);
  function response(text: string) {
    const { items, nextCursor } = JSON.parse(text) as { items: Array<{ id: string }>; nextCursor: string | null };
    return { ids: items.map(({ id }) => id), cursor: nextCursor };
  }
  const beforeList = calls.length;
  const first = response((await request(center, alice)).text);
  assert.deepEqual(first.ids, owned.slice(0, 20).map(({ artifact: item }) => item.id));
  assert.ok(first.cursor);
  assert.equal(calls.slice(beforeList).filter(({ path }) => path === '/v1/requests/req-1').length, 1);
  const continuation = `&cursor=${first.cursor}`;
  assert.equal((await request(`${center}${continuation}`, bob)).status, 400);
  assert.equal((await request(`/api/studio/artifacts/center?cursor=${first.cursor}`, alice)).status, 400);
  const tampered = (first.cursor.startsWith('A') ? 'B' : 'A') + first.cursor.slice(1);
  assert.equal((await request(`${center}&cursor=${tampered}`, alice)).status, 400);
  assert.equal((await request(`${center}&cursor=page-3`, alice)).status, 400);
  // Newer rows and a disappearing marker must neither duplicate nor skip the still-unseen rows.
  artifactPages.set('page-3', { items: [listed('art-new'), foreignDocs, ...owned.slice(15, 19), ...owned.slice(20)], nextCursor: null });
  assert.deepEqual(response((await request(`${center}${continuation}`, alice)).text), {
    ids: owned.slice(20).map(({ artifact: item }) => item.id), cursor: null,
  });

  const hiddenAnchor = Buffer.from(JSON.stringify({ id: foreignDocs.artifact.id, createdAt: '2026-12-28T00:00:00Z' })).toString('base64url');
  artifactPages = new Map(Array.from({ length: 5 }, (_, i) =>
    [i === 0 ? null : `page-${i + 1}`, { items: [foreignDocs, plain], nextCursor: i === 4 ? hiddenAnchor : `page-${i + 2}` }]));
  artifactPages.set(hiddenAnchor, { items: [foreignDocs, owned[0]!], nextCursor: null });
  const beforeCap = calls.length;
  const capped = response((await request(center, alice)).text);
  assert.deepEqual(capped.ids, []);
  assert.ok(capped.cursor);
  assert.equal(calls.slice(beforeCap).filter(({ path }) => path === '/v1/artifacts').length, 5);
  assert.doesNotMatch(Buffer.from(capped.cursor, 'base64url').toString(), /art-foreign|2026-12-28/);
  assert.ok(!Buffer.from(capped.cursor, 'base64url').includes(hiddenAnchor));
  assert.deepEqual(response((await request(`${center}&cursor=${capped.cursor}`, alice)).text), {
    ids: [owned[0]!.artifact.id], cursor: null,
  });
});

test('artifact center bounds cold lookups, skips 404s and reuses foreign mappings', {
  skip: !DATABASE_URL,
}, async (t) => {
  t.after(() => {
    artifactPages = undefined;
    requestDetailFailures.clear();
  });
  const center = '/api/studio/artifacts/center';
  // Use Vela's createdAt/id order and put the second owned row after the budget boundary.
  const listed = Array.from({ length: 500 }, (_, index) => {
    const suffix = String(999 - index);
    const createdAt = new Date(Date.UTC(2026, 11, 28) - index * 1000).toISOString();
    if (index === 2) return { ...docs, artifact: { ...docs.artifact, createdAt } };
    if (index === 25) return { ...plain, artifact: { ...plain.artifact, createdAt } };
    return { ...foreignDocs, artifact: { ...foreignDocs.artifact, id: `art-bulk-${suffix}`,
      requestId: `req-bulk-${suffix}`, createdAt } };
  });
  artifactPages = new Map(Array.from({ length: 5 }, (_, index) => [
    index === 0 ? null : `bulk-${index}`,
    { items: listed.slice(index * 100, (index + 1) * 100), nextCursor: index < 4 ? `bulk-${index + 1}` : null },
  ]));
  requestDetailFailures.set('req-bulk-999', 404);

  async function load(path: string, token = 'token-user-1') {
    const before = calls.length;
    const page = await request(path, token);
    assert.equal(page.status, 200, page.text);
    const { items, nextCursor } = JSON.parse(page.text);
    return { ids: items.map((item: { id: string }) => item.id), nextCursor,
      details: calls.slice(before).filter(({ path: target }) => target.startsWith('/v1/requests/')).map(({ path: target }) => target) };
  }

  const first = await load(center);
  assert.deepEqual(first.ids, ['art-docs']);
  assert.equal(first.details.length, 20);
  assert.ok(first.nextCursor);
  const next = await load(`${center}?cursor=${first.nextCursor}`);
  assert.deepEqual(next.ids, ['art-1']);
  assert.equal(next.details.length, 20);
  assert.ok(next.nextCursor);

  // Successful foreign mappings need no detail call from Alice, even if Vela now fails that lookup.
  requestDetailFailures.set('req-bulk-995', 503);
  const warm = await load(center);
  assert.deepEqual(warm.ids, ['art-docs', 'art-1']);
  assert.ok(!warm.details.includes('/v1/requests/req-bulk-995'), 'skip a known foreign request');
  requestDetailFailures.delete('req-bulk-995');
  const bob = await load(center, 'token-user-2');
  assert.ok(bob.ids.includes('art-bulk-995'));
  assert.ok(bob.details.includes('/v1/requests/req-bulk-995'), 'verify live membership for the actual owner');
  assert.ok(!bob.details.includes('/v1/requests/req-1'));
});

test('artifact center resumes before an owned request that returned 429', { skip: !DATABASE_URL }, async (t) => {
  t.after(() => {
    artifactPages = undefined;
    requestDetailFailures.clear();
  });
  const center = '/api/studio/artifacts/center';
  const withTimestamp = (entry: ListedArtifact, second: number): ListedArtifact => ({
    ...entry, artifact: { ...entry.artifact, createdAt: `2026-12-28T00:00:0${second}Z` },
  });
  const rateLimited = { ...docs, artifact: { ...docs.artifact, id: 'art-rate-limited', requestId: 'req-rate-limited' } };
  artifactPages = new Map([[null, { items: [withTimestamp(docs, 3), withTimestamp(rateLimited, 2), withTimestamp(plain, 1)],
    nextCursor: null }]]);
  requestDetailFailures.set('req-rate-limited', 429);

  async function load(path: string) {
    const page = await request(path, 'token-user-1');
    assert.equal(page.status, 200, page.text);
    const { items, nextCursor } = JSON.parse(page.text);
    return { ids: items.map((item: { id: string }) => item.id), nextCursor };
  }

  const first = await load(center);
  assert.deepEqual(first.ids, ['art-docs']);
  assert.ok(first.nextCursor);
  requestDetailFailures.delete('req-rate-limited');
  assert.deepEqual(await load(`${center}?cursor=${first.nextCursor}`), {
    ids: ['art-rate-limited', 'art-1'], nextCursor: null,
  });
});

test('artifact center read API is unavailable in legacy mode', { skip: !DATABASE_URL }, async (t) => {
  const app = createApp({ db, velaBase: 'http://vela.test', fetchImpl });
  const legacy = createServer((req, res) => void app(req, res));
  await new Promise<void>((resolve) => legacy.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => legacy.close(() => resolve())));
  const root = `http://127.0.0.1:${(legacy.address() as AddressInfo).port}/api/studio/artifacts`;
  assert.equal((await fetch(`${root}/center`)).status, 404);
  assert.equal((await fetch(root)).status, 200);
});

test('OIDC quota, history access and produced artifact download', { skip: DATABASE_URL ? false : '需要 STUDIO_TEST_DATABASE_URL' }, async () => {
  const quotaResponse = await request('/api/v1/quota', 'token-user-1');
  assert.equal(quotaResponse.status, 200);
  assert.deepEqual(quotaResponse.body, quota);
  assert.equal(calls.find((call) => call.path === '/v1/quota')?.auth, 'Bearer server-only-tenant-key');
  assert.equal((await request('/api/v1/quota')).status, 401);
  const history = await request('/api/v1/requests?aggregateId=agg-u1', 'token-user-1');
  assert.equal(history.status, 200);
  assert.equal((await request('/api/v1/requests?aggregateId=agg-u1', 'token-user-2')).status, 404);
  assert.equal((await request('/api/v1/requests/req-1', 'token-user-2')).status, 404);
  const intentCalls = () => calls.filter((call) => call.path === '/v1/artifacts/art-1/download-url').length;
  const beforeIntent = intentCalls();
  assert.equal((await request('/api/studio/artifacts/produced/req-1/art-1/download', 'token-user-2')).status, 404);
  assert.equal(intentCalls(), beforeIntent);

  const download = await request('/api/studio/artifacts/produced/req-1/art-1/download', 'token-user-1');
  assert.equal(download.status, 200);
  assert.equal(download.text, 'hello artifact');
  assert.match(download.headers.get('content-disposition') ?? '', /report\.txt/);
  assert.equal(download.headers.get('location'), null);
  assert.equal(JSON.stringify([...download.headers]).includes('token-1'), false);
  assert.equal(calls.find((call) => call.path === '/v1/artifacts/art-1/download-url')?.auth, 'Bearer server-only-tenant-key');
  assert.equal((await request('/api/studio/artifacts/produced/req-1/art-other/download', 'token-user-1')).status, 404);
});
