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
let sourceExpired = false;
let editorReady = true;
const quota = {
  effective: { maxConcurrent: 16, rpm: 60, dailyTokens: 10_000_000 },
  usage: { concurrent: 3, rpm: 7, dailyTokens: 1_520_033, day: '2026-12-27' },
};
const calls: Array<{ path: string; auth: string | null; cookie: string | null }> = [];
const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
  const headers = new Headers(init?.headers);
  calls.push({ path: url.pathname, auth: headers.get('authorization'), cookie: headers.get('cookie') });
  const json = (status: number, body: unknown) => Response.json(body, { status });
  if (url.pathname === '/v1/quota') return json(200, quota);
  if (url.pathname === '/v1/artifacts') {
    assert.equal(url.searchParams.get('source'), 'agent');
    if (url.searchParams.get('cursor') === 'next-artifacts') return json(200, { items: [], nextCursor: null });
    return json(200, { items: [
      { ...artifact, artifact: { ...artifact.artifact, tenantId: options.tenantId, requestId: 'req-1' } },
      ...(sourceExpired ? [] : [docs]), foreignDocs,
    ], nextCursor: 'next-artifacts' });
  }
  if (url.pathname === '/v1/artifacts/art-docs' && sourceExpired) return json(410, { error: 'expired' });
  if (url.pathname === '/v1/requests' && url.searchParams.get('aggregateId') === 'agg-u1') {
    return json(200, { items: [{ id: 'req-1', aggregateId: 'agg-u1', status: 'completed' }], nextCursor: null });
  }
  if (url.pathname === '/v1/requests/req-1') {
    return json(200, { request: { id: 'req-1', tenantId: options.tenantId, aggregateId: 'agg-u1', agentId: 'agent-a',
      status: 'completed', producedArtifacts: sourceExpired ? [artifact] : [artifact, docs] } });
  }
  if (url.pathname === '/v1/requests/req-2') {
    return json(200, { request: { id: 'req-2', tenantId: options.tenantId, aggregateId: 'agg-u2', agentId: 'agent-a',
      status: 'completed', producedArtifacts: [foreignDocs] } });
  }
  if (url.pathname === '/v1/requests/req-feedback') {
    return json(200, { request: { id: 'req-feedback', tenantId: options.tenantId, aggregateId: 'agg-u1',
      agentId: 'agent-a', status: 'completed' } });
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
  editor = createServer((_req, res) => res.writeHead(editorReady ? 200 : 503).end());
  await new Promise<void>((resolve) => editor.listen(0, '127.0.0.1', resolve));
  let app: ReturnType<typeof createApp>;
  server = createServer((req, res) => void app(req, res));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  app = createApp({ db, oidc, velaBase: 'http://vela.test', velaKey: 'server-only-tenant-key', fetchImpl,
    docsPoc: { studioOrigin: base, editorOrigin: `http://127.0.0.1:${(editor.address() as AddressInfo).port}`, secret: 'b'.repeat(64) } });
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
    await claimAggregate(db, 'user-1', { aggregateId: 'agg-u1' });
  });
  assert.equal((await request(center)).status, 401);
  const all = await request(center, alice);
  assert.equal(all.status, 200);
  assert.match(all.text, /report\.txt/);
  assert.doesNotMatch(all.text, /art-foreign/);
  const filtered = await request(`${center}?editable=true`, alice);
  assert.deepEqual(JSON.parse(filtered.text).items.map(({ id, edit }: { id: string; edit: string }) => [id, edit]), [
    ['art-docs', 'ready'],
  ]);
  assert.equal(JSON.parse(filtered.text).nextCursor, 'next-artifacts');
  assert.deepEqual((await request(`${center}?cursor=next-artifacts`, alice)).body, { items: [], nextCursor: null });
  assert.doesNotMatch((await request(center, bob)).text, /art-docs|notes\.zip/);
  assert.equal((await request(detail, bob)).status, 404);
  assert.equal((await request(`${center}/req-1/art-foreign`, alice)).status, 404);
  assert.deepEqual(JSON.parse((await request(detail, alice)).text).feedback, []);

  const createdAt = '2026-12-28T01:02:03.000Z';
  await db.query(`INSERT INTO docs_copies VALUES ($1,'user-1','req-1','art-docs','digest','agent-a','agg-u1','art_copy')`, [options.tenantId]);
  await db.query(`INSERT INTO docs_feedback
    (editor_id, thread_id, message_id, author_subject, version, request_key, prompt, created_at, vela_request_id)
    VALUES ('art_copy','thread','sent','user-1','version','key-1',$1,$2,'req-feedback'),
           ('art_copy','thread','pending','user-1','version','key-2',$1,$3,NULL),
           ('art_copy','thread','foreign','user-2','version','key-3',$1,$2,NULL)`,
  ['User-approved feedback.\n{"comment":{"text":"Clarify   this date."},"document":"private-draft"}', createdAt, '2026-12-27T01:02:03Z']);
  const receipts = await request('/api/studio/docs-poc/req-1/art-docs/receipts', alice);
  const history = await request(detail, alice);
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
  assert.equal(JSON.parse((await request(detail, alice)).text).artifact.edit, 'unavailable');
  const download = await request('/api/studio/artifacts/produced/req-1/art-docs/download', alice);
  assert.equal(download.status, 200);
  assert.equal(download.text, 'synthetic docs bytes');
  sourceExpired = true;
  const expired = JSON.parse((await request(detail, alice)).text);
  assert.equal(expired.artifact.edit, 'expired');
  assert.deepEqual(expired.feedback, feedback);
  await db.query("DELETE FROM aggregate_ownership WHERE aggregate_id = 'agg-u1'");
  assert.equal((await request(detail, alice)).status, 404);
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
