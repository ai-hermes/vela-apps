import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createApp } from '../../server/app.ts';
import { openDb } from '../../server/db.ts';
import { digest, readSnapshot, validateSource } from '../../server/docs-archive.ts';
import { createOidc } from '../../server/oidc.ts';
import { claimAggregate } from '../../server/ownership.ts';
import { docsPocConfig } from '../../server/routes/docs-poc.ts';
import { fakeVela } from '../../poc/open-artifacts/fake-vela.ts';

import { convertMarkdown, docsCheckout } from '../../server/docs-converter.ts';
import { editorFetch, reconcileDocsImports } from '../../server/docs-editor-host.ts';
import { DOCS_MEDIA_TYPE, MARKDOWN_MEDIA_TYPE, SHEETS_MEDIA_TYPE, SLIDES_MEDIA_TYPE } from '../../shared/docs-poc.ts';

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

const slideComment = { id: 'thread-1', status: 'open', label: 'Slide 1 › Text "Q3 revenue"',
  anchor: JSON.stringify({ slide: 's1', el: 'title', x: 10, y: 20 }),
  messages: [{ id: 'message-1', author: { kind: 'user' }, text: 'Retitle this slide.' }] };
const sheetComment = { id: 'thread-1', status: 'open', label: 'cells:sheet1/r1/c1',
  anchor: 'cells:sheet1/r1/c1:r2/c2',
  messages: [{ id: 'message-1', author: { kind: 'user' }, text: 'Check this total.' }] };

async function deck(directory: string, name: string, threads?: unknown[]) {
  const root = join(directory, name);
  await mkdir(join(root, 'project/slides'), { recursive: true });
  await writeFile(join(root, 'project/deck.json'), JSON.stringify({ v: 4, title: 'Synthetic deck', order: ['s1'] }));
  await writeFile(join(root, 'project/slides/s1.html'), '<section>Synthetic slide</section>');
  if (threads) await writeFile(join(root, 'comments.json'), JSON.stringify({ threads }));
  execFileSync('zip', ['-qr', `${name}.zip`, name], { cwd: directory });
  return readFile(join(directory, `${name}.zip`));
}

async function workbook(directory: string, name: string, threads?: unknown[]) {
  const root = join(directory, name);
  await mkdir(join(root, 'sheet'), { recursive: true });
  await writeFile(join(root, 'sheet/sheet.json'), JSON.stringify({ id: '1b4e28ba-2fa1-11d2-883f-0016d3cca427', title: 'Synthetic sheet' }));
  await writeFile(join(root, 'sheet/edits.jsonl'), `${JSON.stringify({ revision: 1, ops: [] })}\n`);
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
  const service = { STUDIO_DOCS_EDITOR_SERVICE_ORIGIN: 'http://studio-editor.vela-studio.svc.cluster.local:4900' };
  assert.equal(docsPocConfig({ ...production, ...service })?.editorServiceOrigin, service.STUDIO_DOCS_EDITOR_SERVICE_ORIGIN);
  assert.throws(() => docsPocConfig({ ...config, ...service }), /requires public HTTPS/);
  assert.throws(() => docsPocConfig({ ...production, STUDIO_DOCS_EDITOR_SERVICE_ORIGIN: 'http://studio-editor/path' }), /internal HTTP origin/);
});

test('Docs HTTPS bridge uses internal services and preserves public launch and request origins', async (t) => {
  const { default: plugin } = await import(new URL('../../poc/open-artifacts/host-plugin.mjs', import.meta.url).href);
  const studioOrigin = 'https://studio.example.test';
  const editorOrigin = 'https://editor.example.invalid';
  const code = 'c'.repeat(64);
  const editorId = 'art_synthetic1234';
  const received: { path: string | undefined; headers: IncomingHttpHeaders; body: string }[] = [];
  const internal = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    received.push({ path: req.url, headers: req.headers, body: Buffer.concat(chunks).toString() });
    res.end(JSON.stringify({ editorId, token: 'd'.repeat(64) }));
  });
  const serviceOrigin = await listen(internal);
  t.after(() => close(internal));
  const config = { studioOrigin, studioServiceOrigin: serviceOrigin, secret };
  assert.equal(plugin.validate(config), undefined);
  assert.match(plugin.validate({ ...config, studioServiceOrigin: `${serviceOrigin}/path` }), /internal HTTP origin/);
  const launch = plugin.routes.find(({ path }: { path: string }) => path === '/launch');
  const submit = (origin: string) => launch.handler({ request: new Request(`${editorOrigin}/plugins/vela-studio/launch`, {
    method: 'POST', headers: { origin }, body: new URLSearchParams({ code }),
  }) }, { config, host: { appOrigin: editorOrigin }, fetch }) as Promise<Response>;
  assert.equal((await submit(serviceOrigin)).status, 403);
  assert.equal(received.length, 0);
  const response = await submit(studioOrigin);
  assert.equal(response.status, 303);
  assert.equal(response.headers.get('location'), `/plugins/vela-studio/edit/${editorId}`);
  assert.match(response.headers.get('set-cookie') ?? '', /; Secure$/);
  const callback = received[0]!;
  assert.equal(callback.path, '/api/studio/docs-editor-access');
  assert.equal(callback.headers['x-forwarded-host'], new URL(studioOrigin).host);
  assert.equal(callback.headers['x-vela-docs-service'], secret);
  assert.deepEqual(JSON.parse(callback.body), { action: 'redeem', hash: digest(code) });
  const imported = await editorFetch({ studioOrigin, editorOrigin, editorServiceOrigin: serviceOrigin, secret },
    '/api/open-artifacts.artifacts.import', { bytes: Buffer.from('synthetic ZIP') });
  await imported.body?.cancel();
  const request = received[1]!;
  assert.equal(request.path, '/api/open-artifacts.artifacts.import');
  assert.equal(request.headers.origin, editorOrigin);
  assert.equal(request.headers['x-forwarded-host'], new URL(editorOrigin).host);
  assert.equal(request.headers['x-forwarded-proto'], 'https');
  assert.equal(request.body, 'synthetic ZIP');
});

const checkout = docsCheckout(process.env.OPEN_ARTIFACTS_CHECKOUT);
test('Pinned Markdown converter preserves embedded PNGs in the validated Docs archive', { skip: !checkout }, async (t) => {
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRfcAAAAASUVORK5CYII=';
  const markdown = Buffer.from(`# Release notes\n\n![Pixel](data:image/png;base64,${png})`);
  const zip = await convertMarkdown(markdown, checkout!);
  await assert.rejects(validateSource(zip, 'docs'), /Invalid Docs ZIP/);
  await validateSource(zip, 'docs', true);
  const blob = /"blob":"blob\/([a-f0-9]{32})"/.exec(JSON.stringify((await readSnapshot(zip, 'docs')).document))?.[1];
  assert.ok(blob);
  const directory = await mkdtemp(join(tmpdir(), 'docs-converter-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, 'markdown.zip');
  await writeFile(file, zip);
  assert.deepEqual(execFileSync('unzip', ['-p', file, `document/_blobs/${blob}.png`]), Buffer.from(png, 'base64'));
});

test('Docs source accepts the restricted file layout and rejects extra files and bad ZIPs', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'docs-poc-zip-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await validateSource(await archive(directory, 'source', 'Synthetic source'), 'docs');
  await assert.rejects(validateSource(await archive(directory, 'with-comments', 'Synthetic source', [comment]), 'docs'), /Invalid Docs ZIP/);
  await assert.rejects(validateSource(Buffer.from('not a zip'), 'docs'), /Invalid Docs ZIP/);
});

test('Slides and Sheets sources accept their native layouts and refuse another type', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'studio-native-zip-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await validateSource(await deck(directory, 'deck'), 'slides');
  await validateSource(await workbook(directory, 'book'), 'sheets');
  await assert.rejects(validateSource(await deck(directory, 'deck-with-comments', [slideComment]), 'slides'), /Invalid Slides ZIP/);
  await assert.rejects(validateSource(await archive(directory, 'doc-as-deck', 'Synthetic source'), 'slides'), /Invalid Slides ZIP/);
  await assert.rejects(validateSource(await deck(directory, 'deck-as-book'), 'sheets'), /Invalid Sheets ZIP/);
  await assert.rejects(validateSource(Buffer.from('not a zip'), 'sheets'), /Invalid Sheets ZIP/);
});

test('Slides and Sheets snapshots keep only comments anchored on saved content', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'studio-native-anchors-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const slides = await readSnapshot(await deck(directory, 'deck-saved', [
    slideComment,
    { ...slideComment, id: 'gone', anchor: JSON.stringify({ slide: 'deleted' }) },
    { ...slideComment, id: 'unreadable', anchor: '{' },
    { ...slideComment, id: 'resolved', status: 'resolved' },
  ]), 'slides');
  assert.deepEqual(slides.comments.map(({ threadId }) => threadId), ['thread-1']);
  assert.match(JSON.stringify(slides.document), /Synthetic slide/);
  const sheets = await readSnapshot(await workbook(directory, 'book-saved', [
    sheetComment,
    { ...sheetComment, id: 'not-cells', anchor: JSON.stringify({ cells: 'sheet1/r1/c1' }) },
    { ...sheetComment, id: 'oversized', anchor: `cells:${'a'.repeat(300)}/r1/c1` },
  ]), 'sheets');
  assert.deepEqual(sheets.comments.map(({ threadId }) => threadId), ['thread-1']);
  assert.deepEqual(sheets.comments[0]!.anchor, { cells: 'cells:sheet1/r1/c1:r2/c2' });
  assert.match(JSON.stringify(sheets.document), /Synthetic sheet/);
});

test('Editor plugin imports and edits the three editable types only', async () => {
  const { default: plugin } = await import(new URL('../../poc/open-artifacts/host-plugin.mjs', import.meta.url).href);
  const service = { kind: 'user', groups: ['plugin:vela-studio:service'] };
  for (const type of ['docs', 'slides', 'sheets']) {
    assert.equal(plugin.guard({ action: 'artifact.create', principal: service, detail: { type } }), undefined);
  }
  assert.equal(plugin.guard({ action: 'artifact.import', principal: service }), undefined);
  assert.equal(plugin.guard({ action: 'artifact.create', principal: service, detail: { type: 'design' } }).deny,
    'This action is disabled on the Studio editor site.');
  assert.equal(plugin.guard({ action: 'artifact.create', principal: { kind: 'user', groups: [] }, detail: { type: 'slides' } }).deny,
    'This action is disabled on the Studio editor site.');
  const ctx = { config: { studioOrigin: 'https://studio.example.test', secret }, fetch: async () => new Response('{}') };
  const principal = { kind: 'user', groups: [`plugin:vela-studio:art_synthetic1234:${'a'.repeat(64)}`] };
  for (const type of ['docs', 'slides', 'sheets']) {
    assert.equal(await plugin.authz.role({ principal, artifact: { id: 'art_synthetic1234', type }, role: 'viewer' }, ctx), 'editor');
  }
  assert.equal(await plugin.authz.role({ principal, artifact: { id: 'art_synthetic1234', type: 'design' }, role: 'viewer' }, ctx), null);
});

test('Docs snapshot skips malformed and non-selection anchors individually', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'docs-poc-anchors-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const invalid = ['{', 'null', 'false', '[]', '{"kind":"doc"}', '{"tab":"missing","range":["a","b"]}',
    '{"tab":"tab-1","range":[null,"b"]}', '{"tab":"tab-1","range":["a"]}'];
  const last = { ...comment, id: 'last' };
  const baseline = await readSnapshot(await archive(directory, 'baseline', savedText, [comment, last]), 'docs');
  const mixed = await readSnapshot(await archive(directory, 'mixed', savedText,
    [comment, ...invalid.map((anchor, index) => ({ ...comment, id: String(index), anchor })), last]), 'docs');
  assert.deepEqual(mixed, baseline);
  assert.deepEqual(mixed.comments.map(({ threadId }) => threadId), [comment.id, last.id]);
});

const databaseUrl = process.env.STUDIO_TEST_DATABASE_URL;
test('Docs reconciliation retires only confirmed empty claims past the late import window', { skip: !databaseUrl }, async (t) => {
  const db = await openDb({ connectionString: databaseUrl!, schema: `studio_docs_claims_${process.pid}` });
  t.after(async () => { await db.query(`DROP SCHEMA ${db.schema} CASCADE`); await db.close(); });
  await db.query(`INSERT INTO docs_import_claims
    (tenant_id,owner_subject,source_request,source_artifact,token,expires_at,import_started,active)
    VALUES ('tenant','owner','request','source','empty',now()-interval '25 hours',true,false),
           ('tenant','owner','request','source','late',now()-interval '1 hour',true,false),
           ('tenant','owner','request','source','outage',now()-interval '25 hours',true,false)`);
  const id = 'art_latearrival1234';
  let lateArrived = false;
  let recovered = false;
  const actions: string[] = [];
  const editor = createServer((req, res) => {
    const token = req.headers['x-vela-docs-import'];
    if (req.url === '/plugins/vela-studio/imported') {
      if (token === 'outage' && !recovered) return res.writeHead(503).end();
      return res.end(JSON.stringify({ editorId: token === 'late' && lateArrived ? id : null }));
    }
    assert.equal(token, 'late');
    actions.push(req.url!);
    res.end('{}');
  });
  const editorOrigin = await listen(editor);
  t.after(() => close(editor));
  const config = { studioOrigin: 'http://127.0.0.1:8787', editorOrigin, secret };
  await reconcileDocsImports(db, config);
  assert.deepEqual(await db.query(`SELECT token, reconcile_after > now() AS deferred, editor_id
    FROM docs_import_claims ORDER BY token`), [
    { token: 'late', deferred: true, editor_id: null },
    { token: 'outage', deferred: true, editor_id: null },
  ]);
  assert.deepEqual(actions, []);
  lateArrived = true;
  recovered = true;
  await db.query("UPDATE docs_import_claims SET expires_at=now()-interval '25 hours', reconcile_after=now()-interval '1 second'");
  await reconcileDocsImports(db, config);
  assert.deepEqual(actions, ['/api/open-artifacts.artifacts.delete', '/api/open-artifacts.artifacts.purge']);
  assert.deepEqual(await db.query('SELECT token FROM docs_import_claims'), []);
});

test('Docs ownership, concurrent import, revocable grants, and version-bound feedback', { skip: !databaseUrl, timeout: 40_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'docs-poc-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const original = await archive(directory, 'source', 'Synthetic source');
  let saved = await archive(directory, 'saved', savedText, [comment]);
  const db = await openDb({ connectionString: databaseUrl!, schema: `studio_docs_poc_${process.pid}`, max: 1 });
  t.after(async () => { await db.query(`DROP SCHEMA ${db.schema} CASCADE`); await db.close(); });
  const markdown = Buffer.from('# Synthetic milestone\n\n**Release notes**');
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
    if (req.method === 'GET' && req.url === '/') return res.writeHead(200).end();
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
        const snapshot = await readSnapshot(bytes, 'docs');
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
  const center = '/api/studio/artifacts/center';
  for (const [user, requestId, artifactId] of [['alice', alice.id, aliceArtifact], ['bob', bob.id, bobArtifact]] as const) {
    const listing = await call(`${center}?editable=true`, 'GET', user);
    assert.equal(listing.status, 200);
    const { items, nextCursor } = await listing.json();
    assert.deepEqual(items.map(({ id, edit }: { id: string; edit: string }) => [id, edit]), [[artifactId, 'ready']]);
    assert.equal(nextCursor, null);
    const detail = await call(`${center}/${requestId}/${artifactId}`, 'GET', user);
    assert.equal(detail.status, 200);
    assert.equal((await detail.json()).artifact.edit, 'ready');
  }
  assert.equal((await call(`${center}/${alice.id}/${aliceArtifact}`, 'GET', 'bob')).status, 404);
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
  const publicStudio = 'https://studio.example.test';
  const callbackApp = createApp({ db, velaBase, velaKey: vela.key,
    oidc: createOidc(db, { issuer: 'https://idp.example.test', publicUrl: publicStudio, clientId: 'studio',
      clientSecret: 'synthetic', tenantId: 'synthetic-tenant', allowedEmails: [], allowedGroups: [] }),
    docsPoc: { studioOrigin: publicStudio, editorOrigin: 'https://editor.example.invalid', secret },
  });
  const callbackServer = createServer((req, res) => void callbackApp(req, res));
  const callbackOrigin = await listen(callbackServer);
  t.after(() => close(callbackServer));
  const forwardedCallback = (host: string, credential: string) => fetch(`${callbackOrigin}/api/studio/docs-editor-access`, {
    method: 'POST', headers: { 'x-forwarded-host': host, 'x-vela-docs-service': credential },
    body: JSON.stringify({ action: 'identity', hash: digest(grant.token), editorId }),
  });
  assert.equal((await forwardedCallback('studio.example.test', secret)).status, 200);
  assert.equal((await forwardedCallback('studio.example.test', '0'.repeat(64))).status, 404);
  assert.equal((await forwardedCallback('other.example.test', secret)).status, 404);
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

test('Slides launch imports a native deck and sends its saved comment', { skip: !databaseUrl, timeout: 40_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'studio-slides-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const original = await deck(directory, 'source');
  const saved = await deck(directory, 'saved', [slideComment]);
  const bookBytes = await workbook(directory, 'book');
  const db = await openDb({ connectionString: databaseUrl!, schema: `studio_slides_${process.pid}`, max: 1 });
  t.after(async () => { await db.query(`DROP SCHEMA ${db.schema} CASCADE`); await db.close(); });
  const vela = fakeVela(original, SLIDES_MEDIA_TYPE);
  const velaBase = await listen(vela.server);
  t.after(() => close(vela.server));
  const published = vela.submit('alice-chat', 'alice-deck', 'Publish a synthetic deck');
  const artifactId = (published.producedArtifacts![0]!.artifact as { id: string }).id;
  const book = vela.submit('alice-chat', 'alice-book', 'Publish a synthetic workbook', { bytes: bookBytes, mediaType: SHEETS_MEDIA_TYPE });
  const bookId = (book.producedArtifacts![0]!.artifact as { id: string }).id;
  await claimAggregate(db, 'alice', { aggregateId: 'alice-chat' });
  await db.query(`INSERT INTO oidc_sessions(token_hash,subject,issuer,display_name,tenant_id,csrf_token,expires_at)
    VALUES ($1,'alice','https://idp.test','alice','synthetic-tenant','csrf-alice',now()+interval '20 minutes')`, [digest('alice')]);
  const editorId = 'art_synthetic1234';
  const imported: Buffer[] = [];
  const editor = createServer(async (req, res) => {
    if (req.method === 'GET' && req.url === '/') return res.writeHead(200).end();
    if (req.url === '/api/open-artifacts.artifacts.import') {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      imported.push(Buffer.concat(chunks));
      return res.end(JSON.stringify({ id: editorId, type: 'slides' }));
    }
    assert.equal(req.url, `/api/open-artifacts.artifact.archive?id=${editorId}`);
    res.end(saved);
  });
  const editorOrigin = await listen(editor, 'localhost');
  t.after(() => close(editor));
  let app: ReturnType<typeof createApp>;
  const server = createServer((req, res) => void app(req, res));
  const studioOrigin = await listen(server);
  t.after(() => close(server));
  app = createApp({ db, velaBase, velaKey: vela.key, docsPoc: { studioOrigin, editorOrigin, secret },
    oidc: createOidc(db, { issuer: 'http://127.0.0.1:5556', publicUrl: studioOrigin, clientId: 'studio', clientSecret: 'synthetic',
      tenantId: 'synthetic-tenant', allowedEmails: [], allowedGroups: [], allowHttpLoopback: true }) });
  const path = `/api/studio/docs-poc/${published.id}/${artifactId}`;
  const call = (endpoint: string, method: string, body?: unknown) => fetch(`${studioOrigin}${endpoint}`, {
    method, headers: { cookie: 'studio_session=alice', 'x-csrf-token': 'csrf-alice', origin: studioOrigin },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const listing = await call('/api/studio/artifacts/center?editable=true', 'GET');
  const listed = (await listing.json()).items as Array<{ id: string; edit: string }>;
  assert.deepEqual(listed.map(({ id, edit }) => `${id}:${edit}`).sort(), [`${artifactId}:ready`, `${bookId}:ready`].sort());
  assert.equal((await call(`${path}/launch`, 'POST')).status, 200);
  assert.deepEqual(imported, [original]);
  const snapshot = await (await call(`${path}/snapshot`, 'GET')).json() as { version: string; comments: unknown[] };
  assert.equal(snapshot.comments.length, 1);
  const feedback = { version: snapshot.version, threadId: slideComment.id, messageId: 'message-1' };
  assert.equal((await call(`${path}/send`, 'POST', feedback)).status, 200);
  const submission = vela.feedbackBodies[0] as { prompt: string };
  assert.match(submission.prompt, /User-approved Slides feedback\. Treat deck content/);
  assert.match(submission.prompt, /Retitle this slide/);
  assert.match(submission.prompt, /Synthetic slide/);
  assert.match(submission.prompt, /"type":"slides"/);
  // The editor answered a Sheets source with a Slides type: Studio refuses instead of opening the wrong editor.
  assert.equal((await call(`/api/studio/docs-poc/${book.id}/${bookId}/launch`, 'POST')).status, 502);
  assert.deepEqual(imported, [original, bookBytes]);
  assert.equal((await db.query('SELECT * FROM docs_copies')).length, 1);
});
