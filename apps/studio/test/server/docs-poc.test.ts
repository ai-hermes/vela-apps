import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createApp } from '../../server/app.ts';
import { openDb } from '../../server/db.ts';
import { digest, readDocsSnapshot, validateDocsSource } from '../../server/docs-archive.ts';
import { createOidc } from '../../server/oidc.ts';
import { claimAggregate } from '../../server/ownership.ts';
import { docsPocConfig } from '../../server/routes/docs-poc.ts';
import { fakeVela } from '../../poc/open-artifacts/fake-vela.ts';

import { convertMarkdown, docsCheckout } from '../../server/docs-converter.ts';
import { reconcileDocsImports } from '../../server/docs-editor-host.ts';
import { DOCS_MEDIA_TYPE, MARKDOWN_MEDIA_TYPE } from '../../shared/docs-poc.ts';

const secret = 'b'.repeat(64);
const savedText = 'The synthetic milestone is now on Monday.';
const comment = { id: 'thread-1', status: 'open', label: 'synthetic milestone',
  anchor: JSON.stringify({ tab: 'tab-1', range: ['a.1', 'a.2'] }),
  messages: [{ id: 'message-1', author: { kind: 'user' }, text: 'Clarify this date.' }] };

async function archive(directory: string, name: string, text: string, threads?: unknown[]) {
  const root = join(directory, name);
  await mkdir(join(root, 'doc/tabs'), { recursive: true });
  await writeFile(join(root, 'doc/doc.json'), JSON.stringify({ format: 'open-artifacts-docs', version: 1, tabs: { 'tab-1': {} } }));
  await writeFile(join(root, 'doc/tabs/tab-1.json'), JSON.stringify({ text }));
  if (threads) await writeFile(join(root, 'comments.json'), JSON.stringify({ threads }));
  execFileSync('zip', ['-qr', `${name}.zip`, name], { cwd: directory });
  return readFile(join(directory, `${name}.zip`));
}

async function listen(server: Server, host = '127.0.0.1') {
  await new Promise<void>((resolve) => server.listen(0, host, resolve));
  return `http://${host}:${(server.address() as AddressInfo).port}`;
}

async function close(server: Server) {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

test('Docs editor is off by default and requires OIDC and isolated editor origins', () => {
  const config = { STUDIO_DOCS_EDITOR: 'true', STUDIO_PUBLIC_URL: 'http://127.0.0.1:8787',
    STUDIO_DOCS_EDITOR_ORIGIN: 'http://localhost:4900', STUDIO_DOCS_SECRET: secret, STUDIO_OIDC_ISSUER: 'http://127.0.0.1:5556' };
  assert.equal(docsPocConfig({}), undefined);
  assert.equal(docsPocConfig(config)?.editorOrigin, config.STUDIO_DOCS_EDITOR_ORIGIN);
  assert.equal(docsPocConfig({ ...config, STUDIO_DOCS_EDITOR: undefined, STUDIO_DOCS_POC: 'true' })?.editorOrigin, config.STUDIO_DOCS_EDITOR_ORIGIN);
  assert.equal(docsPocConfig({ ...config, STUDIO_DOCS_EDITOR: 'false', STUDIO_DOCS_POC: 'true' }), undefined);
  assert.throws(() => docsPocConfig({ ...config, OPEN_ARTIFACTS_CHECKOUT: '.' }), /v0.38.0/);
  assert.throws(() => docsPocConfig({ ...config, STUDIO_OIDC_ISSUER: '' }), /requires OIDC/);
  assert.throws(() => docsPocConfig({ ...config, STUDIO_DOCS_EDITOR_ORIGIN: config.STUDIO_PUBLIC_URL }), /distinct loopback/);
  assert.throws(() => docsPocConfig({ ...config, HOST: '0.0.0.0' }), /loopback/);
  const production = { ...config, STUDIO_OIDC_ISSUER: 'https://idp.example.test', STUDIO_PUBLIC_URL: 'https://studio.example.test',
    STUDIO_DOCS_EDITOR_ORIGIN: 'https://editor.example.invalid', HOST: '0.0.0.0' };
  assert.equal(docsPocConfig(production)?.editorOrigin, production.STUDIO_DOCS_EDITOR_ORIGIN);
  assert.throws(() => docsPocConfig({ ...production, STUDIO_DOCS_EDITOR_ORIGIN: 'https://studio.example.test:9443' }), /distinct HTTPS/);
  assert.throws(() => docsPocConfig({ ...production, STUDIO_DOCS_EDITOR_ORIGIN: 'https://editor.studio.example.test' }), /distinct HTTPS/);
  assert.throws(() => docsPocConfig({ ...production, STUDIO_DOCS_EDITOR_ORIGIN: 'http://editor.example.invalid' }), /distinct HTTPS/);
  assert.throws(() => docsPocConfig({ ...production, STUDIO_DOCS_EDITOR_ORIGIN: 'https://editor.example.invalid/path' }), /distinct HTTPS/);
});

test('Docs source accepts the restricted file layout and rejects extra files and bad ZIPs', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'docs-poc-zip-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await validateDocsSource(await archive(directory, 'source', 'Synthetic source'));
  await assert.rejects(validateDocsSource(await archive(directory, 'with-comments', 'Synthetic source', [comment])), /Invalid Docs ZIP/);
  await assert.rejects(validateDocsSource(Buffer.from('not a zip')), /Invalid Docs ZIP/);
});

test('Docs snapshot skips malformed and non-selection anchors individually', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'docs-poc-anchors-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const invalid = ['{', 'null', 'false', '[]', '{"kind":"doc"}', '{"tab":"missing","range":["a","b"]}',
    '{"tab":"tab-1","range":[null,"b"]}', '{"tab":"tab-1","range":["a"]}'];
  const last = { ...comment, id: 'last' };
  const baseline = await readDocsSnapshot(await archive(directory, 'baseline', savedText, [comment, last]));
  const mixed = await readDocsSnapshot(await archive(directory, 'mixed', savedText,
    [comment, ...invalid.map((anchor, index) => ({ ...comment, id: String(index), anchor })), last]));
  assert.deepEqual(mixed, baseline);
  assert.deepEqual(mixed.comments.map(({ threadId }) => threadId), [comment.id, last.id]);
});

const databaseUrl = process.env.STUDIO_TEST_DATABASE_URL;
test('Docs ownership, concurrent import, revocable grants, and version-bound feedback', { skip: !databaseUrl, timeout: 40_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'docs-poc-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const original = await archive(directory, 'source', 'Synthetic source');
  let saved = await archive(directory, 'saved', savedText, [comment]);
  const db = await openDb({ connectionString: databaseUrl!, schema: `studio_docs_poc_${process.pid}`, max: 1 });
  t.after(async () => { await db.query(`DROP SCHEMA ${db.schema} CASCADE`); await db.close(); });
  const markdown = Buffer.from('# Synthetic milestone\n\n**Release notes**');
  const checkout = docsCheckout(process.env.OPEN_ARTIFACTS_CHECKOUT);
  const vela = fakeVela(markdown, MARKDOWN_MEDIA_TYPE);
  const velaBase = await listen(vela.server);
  t.after(() => close(vela.server));
  const alice = vela.submit('alice-chat', 'alice-publication', 'Publish a synthetic doc');
  const bob = vela.submit('bob-chat', 'bob-publication', 'Publish a native doc', { bytes: original, mediaType: DOCS_MEDIA_TYPE });
  const aliceArtifact = (alice.producedArtifacts![0]!.artifact as { id: string }).id;
  const bobArtifact = (bob.producedArtifacts![0]!.artifact as { id: string }).id;
  for (const user of ['alice', 'bob']) {
    await claimAggregate(db, user, { aggregateId: `${user}-chat` });
    await db.query(`INSERT INTO oidc_sessions(token_hash,subject,issuer,display_name,tenant_id,csrf_token,expires_at)
      VALUES ($1,$2,'https://idp.test',$2,'synthetic-tenant',$3,now()+interval '20 minutes')`, [digest(user), user, `csrf-${user}`]);
  }
  const editorId = 'art_synthetic1234';
  let imports = 0;
  const deleted: string[] = [];
  const imported = new Map<string, { id: string; trashed: boolean }>();
  let failPurge = true;
  let signalImportStarted!: () => void;
  let finishFirstImport!: () => void;
  const firstImportStarted = new Promise<void>((resolve) => { signalImportStarted = resolve; });
  const firstImportMayFinish = new Promise<void>((resolve) => { finishFirstImport = resolve; });
  const editor = createServer(async (req, res) => {
    assert.equal(req.headers['x-vela-docs-service'], secret);
    assert.equal(req.headers.cookie, undefined);
    assert.equal(req.headers.authorization, undefined);
    const token = String(req.headers['x-vela-docs-import']);
    const entry = imported.get(token);
    if (req.url === '/plugins/vela-studio/imported') {
      res.end(JSON.stringify({ editorId: entry && !entry.trashed ? entry.id : null }));
    } else if (req.url === '/api/open-artifacts.artifacts.delete' || req.url === '/api/open-artifacts.artifacts.purge') {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      assert.equal(JSON.parse(Buffer.concat(chunks).toString()).id, entry?.id);
      if (req.url.endsWith('.delete')) {
        if (entry!.trashed) return res.writeHead(404).end();
        entry!.trashed = true;
      } else {
        assert.equal(entry!.trashed, true);
        if (failPurge) {
          failPurge = false;
          return res.writeHead(503).end();
        }
        deleted.push(entry!.id);
        imported.delete(token);
      }
      res.end('{}');
    } else if (req.url === '/api/open-artifacts.artifacts.import') {
      const buffers: Buffer[] = [];
      for await (const chunk of req) buffers.push(chunk);
      const bytes = Buffer.concat(buffers);
      imports++;
      if (imports === 1) {
        const snapshot = await readDocsSnapshot(bytes);
        assert.match(JSON.stringify(snapshot.document), checkout ? /Release notes/ : /Synthetic source/);
        signalImportStarted();
        await firstImportMayFinish;
      } else {
        assert.deepEqual(bytes, original);
      }
      const id = imports === 1 ? editorId : `art_synthetic${imports}678`;
      imported.set(token, { id, trashed: false });
      if (imports === 2) return res.destroy();
      res.end(JSON.stringify({ id, type: 'docs' }));
    } else {
      assert.equal(req.url, `/api/open-artifacts.artifact.archive?id=${editorId}`);
      assert.equal(entry?.id, editorId);
      res.end(saved);
    }
  });
  const editorOrigin = await listen(editor, 'localhost');
  t.after(() => close(editor));

  async function start(oidcMode = true) {
    let app: ReturnType<typeof createApp>;
    const server = createServer((req, res) => void app(req, res));
    const studioOrigin = await listen(server);
    const oidc = createOidc(db, { issuer: 'http://127.0.0.1:5556', publicUrl: studioOrigin, clientId: 'studio', clientSecret: 'synthetic',
      tenantId: 'synthetic-tenant', allowedEmails: [], allowedGroups: [], allowHttpLoopback: true });
    app = createApp({ db, oidc: oidcMode ? oidc : undefined, velaBase, velaKey: vela.key, allowAnonWrites: true,
      docsPoc: { studioOrigin, editorOrigin, secret, convert: async (bytes) => {
        if (bytes.equals(markdown)) return checkout ? convertMarkdown(bytes, checkout) : original;
        // An empty checkout fails conversion. A 1 ms deadline also exercises killing the subprocess.
        return convertMarkdown(bytes, directory, bytes.toString() === 'timeout' ? 1 : 5000);
      } } });
    return { server, studioOrigin };
  }
  let studio = await start();
  t.after(() => close(studio.server));
  const otherStudio = await start();
  t.after(() => close(otherStudio.server));
  const paths = (requestId: string, artifactId: string) => `/api/studio/docs-poc/${requestId}/${artifactId}`;
  const path = paths(alice.id, aliceArtifact);
  const call = (endpoint: string, method: string, user: string, body?: unknown, origin = studio.studioOrigin, base = studio.studioOrigin) => fetch(`${base}${endpoint}`, {
    method, headers: { cookie: `studio_session=${user}`, 'x-csrf-token': `csrf-${user}`, origin },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const service = (action: string, hash: string, id?: string) => fetch(`${studio.studioOrigin}/api/studio/docs-editor-access`, {
    method: 'POST', headers: { 'x-vela-docs-service': secret }, body: JSON.stringify({ action, hash, editorId: id }),
  });
  assert.equal((await call(`${path}/launch`, 'POST', 'bob')).status, 404);
  assert.equal((await call(`${paths(alice.id, bobArtifact)}/launch`, 'POST', 'alice')).status, 404);
  assert.equal((await call(`${path}/launch`, 'POST', 'unknown')).status, 401);
  assert.equal((await call(`${path}/launch`, 'POST', 'alice', undefined, editorOrigin)).status, 403);
  assert.equal(imports, 0);
  const nonOidc = await start(false);
  try {
    const response = await fetch(`${nonOidc.studioOrigin}${path}/launch`, { method: 'POST', headers: { cookie: 'vela_tenant=synthetic' } });
    assert.equal(response.status, 404);
  } finally { await close(nonOidc.server); }

  for (const [data, status, message] of [
    [Buffer.alloc(128 * 1024 + 1, 32), 413, /超过 128 KiB/],
    [Buffer.from('timeout'), 504, /转换超时/],
    [Buffer.from('failure'), 422, /转换失败/],
  ] as const) {
    const failed = vela.submit('alice-chat', `publication-${status}`, 'Publish Markdown', { bytes: data, mediaType: MARKDOWN_MEDIA_TYPE });
    const id = (failed.producedArtifacts![0]!.artifact as { id: string }).id;
    const response = await call(`${paths(failed.id, id)}/launch`, 'POST', 'alice');
    assert.equal(response.status, status);
    assert.match((await response.json()).error, message);
    const download = await call(`/api/studio/artifacts/produced/${failed.id}/${id}/download`, 'GET', 'alice');
    assert.equal(download.status, 200);
    assert.deepEqual(Buffer.from(await download.arrayBuffer()), data);
  }
  assert.equal(imports, 0);
  const firstLaunch = call(`${path}/launch`, 'POST', 'alice');
  const otherLaunch = call(`${path}/launch`, 'POST', 'alice', undefined, otherStudio.studioOrigin, otherStudio.studioOrigin);
  try {
    await firstImportStarted;
    const result = await fetch(`${studio.studioOrigin}${path}/receipts`, {
      headers: { cookie: 'studio_session=alice' }, signal: AbortSignal.timeout(2000),
    });
    assert.equal(result.status, 404);
  } finally {
    finishFirstImport();
  }
  const launches = await Promise.all([firstLaunch, otherLaunch]);
  assert.deepEqual(launches.map(({ status }) => status), [200, 200]);
  assert.equal(imports, 1);
  const launch = await launches[0]!.json() as { code: string; action: string };
  assert.equal(launch.action, `${editorOrigin}/plugins/vela-studio/launch`);
  assert.equal((await service('identity', digest(launch.code))).status, 404);
  const redemption = await service('redeem', digest(launch.code));
  assert.equal(redemption.status, 200);
  const grant = await redemption.json() as { token: string; editorId: string };
  assert.notEqual(grant.token, launch.code);
  assert.equal(grant.editorId, editorId);
  assert.equal((await service('redeem', digest(launch.code))).status, 404);
  assert.equal((await service('role', digest(grant.token), 'art_other123456')).status, 404);
  assert.equal((await service('role', digest(grant.token), editorId)).status, 200);
  const bobPath = paths(bob.id, bobArtifact);
  await db.query(`INSERT INTO docs_import_claims (tenant_id, owner_subject, source_request, source_artifact, token, expires_at)
    VALUES ('synthetic-tenant','bob',$1,$2,'abandoned',now()-interval '1 second')`, [bob.id, bobArtifact]);
  assert.equal((await call(`${bobPath}/launch`, 'POST', 'bob')).status, 502);
  assert.equal((await db.query('SELECT * FROM docs_copies')).length, 1);
  const orphan = await db.one<{ token: string }>('SELECT token FROM docs_import_claims WHERE import_started');
  assert.ok(orphan);
  await db.query("UPDATE docs_import_claims SET expires_at=now()-interval '1 second'");
  const bobLaunch = await call(`${bobPath}/launch`, 'POST', 'bob');
  assert.equal(bobLaunch.status, 200);
  assert.equal(imports, 3);
  // A failed purge must resume from the stored ID, even after the host hides the trashed copy.
  const config = { studioOrigin: studio.studioOrigin, editorOrigin, secret };
  await reconcileDocsImports(db, config);
  assert.deepEqual(deleted, []);
  assert.equal(imported.get(orphan.token)?.trashed, true);
  await db.query("UPDATE docs_import_claims SET reconcile_after=now()-interval '1 second' WHERE token=$1", [orphan.token]);
  const mapped = await db.one<{ import_token: string }>('SELECT import_token FROM docs_copies WHERE editor_id=$1', [editorId]);
  await db.query(`INSERT INTO docs_import_claims (tenant_id,owner_subject,source_request,source_artifact,token,expires_at,import_started,editor_id)
    VALUES ('synthetic-tenant','alice',$1,$2,$3,now()-interval '1 second',true,$4)`, [alice.id, aliceArtifact, mapped!.import_token, editorId]);
  await reconcileDocsImports(db, config);
  await reconcileDocsImports(db, config);
  assert.deepEqual(deleted, ['art_synthetic2678']);
  assert.equal(imported.get(mapped!.import_token)?.trashed, false);
  assert.equal((await db.query('SELECT * FROM docs_import_claims')).length, 0);
  assert.equal((await db.query('SELECT * FROM docs_copies')).length, 2);
  const bobGrant = await (await service('redeem', digest((await bobLaunch.json()).code))).json();
  const identify = (hashes: string[]) => fetch(`${studio.studioOrigin}/api/studio/docs-editor-access`, {
    method: 'POST', headers: { 'x-vela-docs-service': secret }, body: JSON.stringify({ action: 'identify', hashes }),
  });
  const oldIdentity = await (await identify([digest(grant.token)])).json();
  await db.query("UPDATE docs_grants SET expires_at=now()-interval '1 second' WHERE token_hash=$1", [digest(grant.token)]);
  assert.equal((await service('role', oldIdentity.grants[0].binding, editorId)).status, 404);
  const renewal = await (await service('redeem', digest((await launches[1]!.json()).code))).json();
  const newIdentity = await (await identify([digest(renewal.token)])).json();
  assert.equal(oldIdentity.subject, newIdentity.subject);
  assert.equal(oldIdentity.grants[0].binding, newIdentity.grants[0].binding);
  assert.equal((await service('identity', digest(grant.token), editorId)).status, 404);
  assert.equal((await service('role', oldIdentity.grants[0].binding, editorId)).status, 200);
  grant.token = renewal.token;
  const identified = await (await identify([digest(grant.token), digest(bobGrant.token)])).json();
  assert.equal(identified.grants.length, 1);
  assert.equal((await service('identity', digest(grant.token), bobGrant.editorId)).status, 404);
  await db.query("UPDATE docs_grants SET expires_at=now()-interval '1 second' WHERE token_hash=$1", [digest(bobGrant.token)]);
  assert.equal((await identify([digest(bobGrant.token)])).status, 404);
  assert.equal((await call(`${path}/snapshot`, 'GET', 'bob')).status, 404);
  const snapshot = await (await call(`${path}/snapshot`, 'GET', 'alice')).json() as { version: string; comments: unknown[] };
  assert.equal(snapshot.comments.length, 1);
  assert.equal(vela.feedbackBodies.length, 0);
  const feedback = { version: snapshot.version, threadId: comment.id, messageId: 'message-1' };
  assert.equal((await call(`${path}/send`, 'POST', 'bob', feedback)).status, 404);
  assert.equal((await call(`${path}/send`, 'POST', 'alice', { ...feedback, version: 'a'.repeat(64) })).status, 409);
  vela.loseReply();
  assert.equal((await call(`${path}/send`, 'POST', 'alice', feedback)).status, 502);
  assert.equal(vela.feedbackBodies.length, 1);
  const submission = vela.feedbackBodies[0] as { requestId: string; aggregateId: string; prompt: string };
  assert.equal(submission.aggregateId, alice.aggregateId);
  assert.match(submission.prompt, /synthetic milestone is now on Monday/);
  assert.match(submission.prompt, /Clarify this date/);
  assert.ok(submission.prompt.includes(snapshot.version));
  await close(studio.server);
  studio = await start();
  saved = await archive(directory, 'newer', 'A later edit', [comment]);
  const upstreamArtifact = vela.artifacts.get(aliceArtifact)!;
  upstreamArtifact.state = 'expired';
  assert.equal((await call(`${path}/snapshot`, 'GET', 'alice')).status, 410);
  assert.equal((await service('role', digest(grant.token), editorId)).status, 410);
  assert.equal((await call(`${path}/send`, 'POST', 'alice', { ...feedback, messageId: 'new-message' })).status, 410);
  assert.equal((await call(`${path}/receipts`, 'GET', 'bob')).status, 404);
  assert.equal((await call(`${path}/send`, 'POST', 'bob', feedback)).status, 404);
  await db.query('UPDATE aggregate_ownership SET owner_subject=$1 WHERE aggregate_id=$2', ['bob', alice.aggregateId]);
  assert.equal((await call(`${path}/receipts`, 'GET', 'alice')).status, 404);
  assert.equal((await call(`${path}/send`, 'POST', 'alice', feedback)).status, 404);
  assert.equal(vela.feedbackBodies.length, 1);
  await db.query('UPDATE aggregate_ownership SET owner_subject=$1 WHERE aggregate_id=$2', ['alice', alice.aggregateId]);
  assert.deepEqual(await (await call(`${path}/receipts`, 'GET', 'alice')).json(), [{ ...feedback, requestId: null }]);
  vela.requests.delete('alice-publication');
  const retry = await call(`${path}/send`, 'POST', 'alice', feedback);
  assert.equal(retry.status, 200);
  assert.deepEqual(vela.feedbackBodies, [submission, submission]);
  assert.equal(vela.requests.size, 5);
  assert.equal((await call(`${path}/send`, 'POST', 'alice', feedback)).status, 200);
  assert.equal(vela.feedbackBodies.length, 2);
  vela.requests.set('alice-publication', alice);
  upstreamArtifact.state = 'uploaded';
  assert.deepEqual(Buffer.from(await (await call(`/api/studio/artifacts/produced/${alice.id}/${aliceArtifact}/download`, 'GET', 'alice')).arrayBuffer()), markdown);
  await db.query('DELETE FROM oidc_sessions WHERE subject=$1', ['alice']);
  assert.equal((await service('role', oldIdentity.grants[0].binding, editorId)).status, 404);
  assert.equal((await call(`${path}/send`, 'POST', 'alice', feedback)).status, 401);
});
