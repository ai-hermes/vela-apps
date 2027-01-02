import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { deflateRawSync } from 'node:zlib';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, request as httpRequest, type Server } from 'node:http';
import { randomBytes, randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createApp } from '../../server/app.ts';
import { openDb, type Db } from '../../server/db.ts';
import { digest, readSnapshot } from '../../server/docs-archive.ts';
import { createOidc } from '../../server/oidc.ts';
import { claimAggregate } from '../../server/ownership.ts';
import { fakeVela } from '../../poc/open-artifacts/fake-vela.ts';
import { SHEETS_MEDIA_TYPE, SLIDES_MEDIA_TYPE } from '../../shared/docs-poc.ts';

/**
 * End-to-end verification against the real pinned Open Artifacts host: publish a
 * temporary native Slides deck and Sheets workbook, edit each through the
 * editor's HTTP APIs (a unique marker per run), confirm Studio's snapshot
 * version changes, then reopen both in a fresh Studio OIDC session and verify
 * the saved content is still there. This is the live-host counterpart of the
 * narrow editor fixture used elsewhere: it asserts content and versions, not
 * just HTTP 200.
 *
 * Requires the same isolated dependencies as the rest of the suite plus a
 * dependency-installed Open Artifacts v0.38.0 checkout (OPEN_ARTIFACTS_CHECKOUT):
 *   git clone --depth 1 --branch v0.38.0 https://github.com/openartifactsai/open-artifacts.git "$checkout"
 *   (cd "$checkout" && npm ci)
 * The host runs against stub shell pages (OA_UI_DIR) because only its API and
 * the artifact page APIs are exercised; no browser or build is needed.
 */

const secret = 'a'.repeat(64);
const databaseUrl = process.env.STUDIO_TEST_DATABASE_URL;
const checkout = process.env.OPEN_ARTIFACTS_CHECKOUT;
const hasCheckout = !!checkout && existsSync(join(checkout, 'node_modules'));

/** Minimal ZIP writer (deflate, UTF-8 names) so the test needs no system `zip` binary. */
function makeZip(files: Record<string, string>): Buffer {
  let crcTable: number[] | null = null;
  const crc32 = (bytes: Buffer) => {
    crcTable ??= Array.from({ length: 256 }, (_, n) => {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      return c >>> 0;
    });
    let crc = 0xffffffff;
    for (const byte of bytes) crc = crcTable[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
    return (crc ^ 0xffffffff) >>> 0;
  };
  const local: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const name of Object.keys(files).sort()) {
    const data = Buffer.from(files[name]!, 'utf8');
    const nameBuf = Buffer.from(name, 'utf8');
    const compressed = deflateRawSync(data);
    const crc = crc32(data);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(0x0800, 6);
    header.writeUInt16LE(8, 8);
    header.writeUInt32LE(crc, 14);
    header.writeUInt32LE(compressed.length, 18);
    header.writeUInt32LE(data.length, 22);
    header.writeUInt16LE(nameBuf.length, 26);
    local.push(header, nameBuf, compressed);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(0x0314, 4); // made by Unix, so the file mode below is read
    entry.writeUInt16LE(20, 6);
    entry.writeUInt16LE(0x0800, 8);
    entry.writeUInt16LE(8, 10);
    entry.writeUInt32LE(crc, 16);
    entry.writeUInt32LE(compressed.length, 20);
    entry.writeUInt32LE(data.length, 24);
    entry.writeUInt16LE(nameBuf.length, 28);
    entry.writeUInt32LE((0o100644 << 16) >>> 0, 38); // regular file, rw-r--r--
    entry.writeUInt32LE(offset, 42);
    central.push(entry, nameBuf);
    offset += header.length + nameBuf.length + compressed.length;
  }
  const centralSize = central.reduce((sum, part) => sum + part.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(central.length / 2, 8);
  end.writeUInt16LE(central.length / 2, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, ...central, end]);
}

async function listen(server: Server, host = '127.0.0.1') {
  await new Promise<void>((resolve) => server.listen(0, host, resolve));
  return `http://${host}:${(server.address() as AddressInfo).port}`;
}

async function close(server: Server) {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

async function waitFor(probe: () => boolean, ms: number, message: string) {
  const deadline = Date.now() + ms;
  for (;;) {
    if (probe()) return;
    if (Date.now() > deadline) throw new Error(message);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

/** A free TCP port for the editor host. */
async function freePort() {
  const server = createServer();
  const port = await new Promise<number>((resolve, reject) => {
    server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port));
    server.on('error', reject);
  });
  await close(server);
  return port;
}

/** HTTP call with an explicit Host header, so `{id}.content.localhost` reaches the loopback host. */
function raw(url: string, options: { method?: string; headers?: Record<string, string>; body?: string | Buffer } = {}) {
  return new Promise<{ status: number; body: Buffer; headers: NodeJS.Dict<string | string[]> }>((resolve, reject) => {
    const parsed = new URL(url);
    const req = httpRequest({
      hostname: '127.0.0.1', port: Number(parsed.port), path: parsed.pathname + parsed.search,
      method: options.method ?? 'GET',
      headers: { ...(options.headers ?? {}), host: parsed.host },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk) => chunks.push(chunk as Buffer));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks), headers: res.headers }));
    });
    req.on('error', reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

async function fixtureZip(folder: string, files: Record<string, string>): Promise<Buffer> {
  const rooted: Record<string, string> = {};
  for (const [rel, text] of Object.entries(files)) rooted[`${folder}/${rel}`] = text;
  return makeZip(rooted);
}

async function insertSession(db: Db, subject: string, token: string, csrf: string, tenant = 'synthetic-tenant') {
  await db.query(`INSERT INTO oidc_sessions(token_hash,subject,issuer,display_name,tenant_id,csrf_token,expires_at)
    VALUES ($1,$2,'https://idp.test',$2,$3,$4,now()+interval '20 minutes')`, [digest(token), subject, tenant, csrf]);
}

interface EditorHost {
  origin: string;
  child: ReturnType<typeof spawn>;
  logs: () => string;
}

async function startHost(dataDir: string, uiDir: string, assetsDir: string, port: number, studioOrigin: string): Promise<EditorHost> {
  const pluginPath = fileURLToPath(new URL('../../poc/open-artifacts/host-plugin.mjs', import.meta.url));
  const plugins = JSON.stringify([{ use: pluginPath, config: { studioOrigin, secret: { env: 'STUDIO_DOCS_SECRET' } } }]);
  const env: NodeJS.ProcessEnv = {
    ...process.env, OA_BIND: '127.0.0.1', OA_PORT: String(port), OA_DATA_DIR: dataDir, OA_UI_DIR: uiDir, OA_ASSETS_DIR: assetsDir,
    OA_APP_ORIGIN: `http://localhost:${port}`, OA_CONTENT_ORIGIN: `http://{id}.content.localhost:${port}`,
    OA_FRAME_ANCESTORS: `http://localhost:${port}`, OA_AUTH: '[]', OA_SIGNUP: 'open', OA_ACCOUNT_LINKING: 'off',
    OA_GUESTS: 'false', OA_PUBLIC_ACCESS: 'false', OA_SHARE_PEOPLE: 'none', OA_SAMPLE: 'off', OA_MEDIA: 'off',
    OA_PAGE_NETWORK: 'self', OA_TYPES_PUBLISH: 'off', OA_PLUGINS: plugins, STUDIO_DOCS_SECRET: secret,
  };
  delete env.NODE_OPTIONS;
  const child = spawn(process.execPath, [join(checkout!, 'packages/host/src/node/main.ts'), 'serve'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', (chunk) => { out += chunk; });
  child.stderr.on('data', (chunk) => { out += chunk; });
  await waitFor(() => /listening on/.test(out), 45_000, `Open Artifacts host did not start:\n${out}`);
  return { origin: `http://localhost:${port}`, child, logs: () => out };
}

test('Native Slides and Sheets: edit via the real editor, save, version change, and reopen in a new session',
  { skip: !databaseUrl || !hasCheckout, timeout: 180_000 }, async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'studio-native-e2e-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const marker = `vela-e2e-${randomBytes(6).toString('hex')}`;
    const deckZip = await fixtureZip('deck', {
      'project/deck.json': JSON.stringify({ v: 4, title: 'Synthetic deck', order: ['s1'] }),
      'project/slides/s1.html': '<section>Synthetic slide</section>',
    });
    const bookZip = await fixtureZip('book', {
      'sheet/sheet.json': JSON.stringify({ id: randomUUID(), createdAt: new Date().toISOString(), title: 'Synthetic workbook' }),
    });

    const db = await openDb({ connectionString: databaseUrl!, schema: `studio_native_e2e_${process.pid}` });
    t.after(async () => { await db.query(`DROP SCHEMA ${db.schema} CASCADE`); await db.close(); });
    const vela = fakeVela(deckZip, SLIDES_MEDIA_TYPE);
    const velaBase = await listen(vela.server);
    t.after(() => close(vela.server));
    const deck = vela.submit('alice-chat', 'alice-deck', 'Publish a synthetic deck');
    const book = vela.submit('alice-chat', 'alice-book', 'Publish a synthetic workbook', { bytes: bookZip, mediaType: SHEETS_MEDIA_TYPE });
    const deckId = (deck.producedArtifacts![0]!.artifact as { id: string }).id;
    const bookId = (book.producedArtifacts![0]!.artifact as { id: string }).id;
    await claimAggregate(db, 'alice', { aggregateId: 'alice-chat' });
    await insertSession(db, 'alice', 'alice', 'csrf-alice');

    // Studio BFF first (the editor host needs its origin for the plugin).
    let app: ReturnType<typeof createApp>;
    const server = createServer((req, res) => void app(req, res));
    const studioOrigin = await listen(server);
    t.after(() => close(server));
    const editorPort = await freePort();
    app = createApp({ db, velaBase, velaKey: vela.key,
      oidc: createOidc(db, { issuer: 'http://127.0.0.1:5556', publicUrl: studioOrigin, clientId: 'studio', clientSecret: 'synthetic',
        tenantId: 'synthetic-tenant', allowedEmails: [], allowedGroups: [], allowHttpLoopback: true }),
      docsPoc: { studioOrigin, editorOrigin: `http://localhost:${editorPort}`, secret } });

    // The real pinned host: stub UI dir, dedicated data dir.
    const uiDir = join(directory, 'ui/dist/daemon');
    await mkdir(join(uiDir, 'shell'), { recursive: true });
    await mkdir(join(uiDir, 'home'), { recursive: true });
    await writeFile(join(uiDir, 'shell/index.html'), '<!doctype html><html></html>');
    await writeFile(join(uiDir, 'home/index.html'), '<!doctype html><html></html>');
    const assetsDir = join(directory, 'assets/dist/server');
    await mkdir(join(assetsDir, 'editors'), { recursive: true });
    const dataDir = join(directory, 'editor-data');
    await mkdir(dataDir, { recursive: true });
    const host = await startHost(dataDir, uiDir, assetsDir, editorPort, studioOrigin);
    t.after(() => host.child.kill('SIGTERM'));
    t.after(() => { if (!/stop/i.test(host.logs()) && host.child.exitCode === null) host.child.kill('SIGKILL'); });

    const call = (endpoint: string, method: string, token: string, csrf: string, body?: unknown) =>
      fetch(`${studioOrigin}${endpoint}`, {
        method, headers: { cookie: `studio_session=${token}`, 'x-csrf-token': csrf, origin: studioOrigin },
        body: body === undefined ? undefined : JSON.stringify(body),
      });

    async function launch(path: string, token: string, csrf: string): Promise<{ cookie: string; editorId: string }> {
      const response = await call(`${path}/launch`, 'POST', token, csrf);
      assert.equal(response.status, 200);
      const { action, code } = await response.json() as { action: string; code: string };
      assert.equal(action, `${host.origin}/plugins/vela-studio/launch`);
      const redirect = await fetch(action, {
        method: 'POST', redirect: 'manual',
        headers: { origin: studioOrigin, 'content-type': 'application/x-www-form-urlencoded' },
        body: `code=${encodeURIComponent(code)}`,
      });
      assert.equal(redirect.status, 303);
      const setCookie = redirect.headers.get('set-cookie') ?? '';
      const cookie = setCookie.split(';')[0]!;
      assert.match(cookie, /^vela_docs_grant_art_[0-9a-z]{10,40}=[0-9a-f]{64}$/);
      return { cookie, editorId: cookie.slice('vela_docs_grant_'.length).split('=')[0]! };
    }

    async function pageUrlOf(editorId: string, cookie: string): Promise<string> {
      const boot = await fetch(`${host.origin}/api/open-artifacts.artifacts.boot?id=${editorId}`, { headers: { cookie } });
      assert.equal(boot.status, 200);
      const { pageUrl, id } = await boot.json() as { pageUrl: string; id: string };
      assert.equal(id, editorId);
      assert.match(pageUrl, new RegExp(`^http://${editorId.replace(/_/g, '[-_]')}\\.content\\.localhost:${editorPort}/`));
      return pageUrl;
    }

    const snapshot = async (path: string, token: string, csrf: string) => {
      const response = await call(`${path}/snapshot`, 'GET', token, csrf);
      assert.equal(response.status, 200);
      return response.json() as Promise<{ version: string }>;
    };
    /** The saved export Studio hashes, read back from the host to verify actual content. */
    const savedArchive = async (editorId: string, type: 'slides' | 'sheets') => {
      const copy = await db.one<{ import_token: string }>('SELECT import_token FROM docs_copies WHERE editor_id=$1', [editorId]);
      assert.ok(copy?.import_token, 'Studio recorded the import token');
      const response = await fetch(`${host.origin}/api/open-artifacts.artifact.archive?id=${editorId}`,
        { headers: { 'x-vela-docs-service': secret, 'x-vela-docs-import': copy.import_token } });
      assert.equal(response.status, 200);
      return readSnapshot(Buffer.from(await response.arrayBuffer()), type);
    };
    const getJson = async <T>(base: string, api: string) => {
      const { status, body } = await raw(`${base}${api}`);
      assert.equal(status, 200);
      return JSON.parse(body.toString('utf8')) as T;
    };
    const postJson = async <T>(base: string, api: string, payload: unknown) => {
      const { status, body } = await raw(`${base}${api}`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload),
      });
      assert.equal(status, 200, `${api} -> ${body.toString('utf8').slice(0, 200)}`);
      return JSON.parse(body.toString('utf8')) as T;
    };

    // -------- Slides: edit, save, version change, reopen in a new session --------
    const deckPath = `/api/studio/docs-poc/${deck.id}/${deckId}`;
    const slidesGrant = await launch(deckPath, 'alice', 'csrf-alice');
    const slidesPage = await pageUrlOf(slidesGrant.editorId, slidesGrant.cookie);
    const before = await snapshot(deckPath, 'alice', 'csrf-alice');
    const slidesFiles = await getJson<{ files: Record<string, { sha256: string }> }>(slidesPage, '_api/files');
    assert.ok(slidesFiles.files['project/slides/s1.html'], 'deck lists its slide file');
    const slideBefore = await raw(`${slidesPage}_api/file?path=${encodeURIComponent('project/slides/s1.html')}`);
    assert.equal(slideBefore.status, 200);
    assert.match(slideBefore.body.toString('utf8'), /Synthetic slide/);
    const markedSlide = `<section>${marker}</section>`;
    await postJson(slidesPage, '_api/publish', {
      files: { 'project/slides/s1.html': { content: markedSlide, ifMatch: slidesFiles.files['project/slides/s1.html']!.sha256 } },
      client: 'vela-e2e',
    });
    const slideAfter = await raw(`${slidesPage}_api/file?path=${encodeURIComponent('project/slides/s1.html')}`);
    assert.equal(slideAfter.status, 200);
    assert.match(slideAfter.body.toString('utf8'), new RegExp(marker), 'saved slide holds the marker');
    assert.notEqual(slideAfter.headers['x-open-artifacts-sha256'], slideBefore.headers['x-open-artifacts-sha256'], 'saved slide hash moved');
    const after = await snapshot(deckPath, 'alice', 'csrf-alice');
    assert.notEqual(after.version, before.version, 'Studio snapshot version changed after the edit');
    const savedDeck = await savedArchive(slidesGrant.editorId, 'slides');
    assert.match(JSON.stringify(savedDeck.document), new RegExp(marker), 'saved export carries the marker');
    assert.equal(savedDeck.version, after.version, 'Studio snapshot version matches the saved export');
    // A fresh OIDC session reopens the same artifact and still sees the saved content.
    await insertSession(db, 'alice', 'alice-2', 'csrf-alice-2');
    const slidesGrant2 = await launch(deckPath, 'alice-2', 'csrf-alice-2');
    const slidesPage2 = await pageUrlOf(slidesGrant2.editorId, slidesGrant2.cookie);
    const reopened = await raw(`${slidesPage2}_api/file?path=${encodeURIComponent('project/slides/s1.html')}`);
    assert.equal(reopened.status, 200);
    assert.match(reopened.body.toString('utf8'), new RegExp(marker), 'new session still reads the saved marker');
    const reopenedDeck = await savedArchive(slidesGrant2.editorId, 'slides');
    assert.match(JSON.stringify(reopenedDeck.document), new RegExp(marker), 'new session export still carries the marker');
    const after2 = await snapshot(deckPath, 'alice-2', 'csrf-alice-2');
    assert.equal(after2.version, after.version, 'new session sees the same saved version');

    // -------- Sheets: edit through the workbook API, save, version change, reopen --------
    const bookPath = `/api/studio/docs-poc/${book.id}/${bookId}`;
    const bookGrant = await launch(bookPath, 'alice', 'csrf-alice');
    const bookPage = await pageUrlOf(bookGrant.editorId, bookGrant.cookie);
    const bookBefore = await snapshot(bookPath, 'alice', 'csrf-alice');
    const first = await postJson<{ revision: number }>(bookPage, '_api/sheet/read', { kind: 'snapshot' });
    const sent = await postJson<{ kind: string; revision: number; refusal?: string }>(bookPage, '_api/sheet/send', {
      opId: 'vela-e2e', base: first.revision,
      edits: [{ kind: 'addSheet', name: 'Sheet1' }, { kind: 'writeCells', sheet: 'Sheet1', topLeft: 'A1', rows: [[marker]] }],
    });
    assert.equal(sent.kind, 'saved', `sheet edit saved (refusal: ${sent.refusal ?? 'none'})`);
    const sheets = await postJson<{ sheets: unknown[] }>(bookPage, '_api/sheet/read', { kind: 'sheets' });
    assert.match(JSON.stringify(sheets.sheets), /"filledRange":"A1"/, 'workbook reports A1 filled');
    const sheetOps = await postJson<{ ops: unknown[] }>(bookPage, '_api/sheet/read', { kind: 'load', from: 0 });
    assert.match(JSON.stringify(sheetOps.ops), new RegExp(marker), 'workbook ops hold the marker');
    const bookAfter = await snapshot(bookPath, 'alice', 'csrf-alice');
    assert.notEqual(bookAfter.version, bookBefore.version, 'Sheets Studio snapshot version changed after the edit');
    const savedBook = await savedArchive(bookGrant.editorId, 'sheets');
    assert.match(JSON.stringify(savedBook.document), new RegExp(marker), 'saved workbook export carries the marker');
    assert.equal(savedBook.version, bookAfter.version, 'Sheets snapshot version matches the saved export');
    // Reopen in the fresh session and confirm the saved workbook is still there.
    const bookGrant2 = await launch(bookPath, 'alice-2', 'csrf-alice-2');
    const bookPage2 = await pageUrlOf(bookGrant2.editorId, bookGrant2.cookie);
    const sheets2 = await postJson<{ sheets: unknown[] }>(bookPage2, '_api/sheet/read', { kind: 'sheets' });
    assert.match(JSON.stringify(sheets2.sheets), /"filledRange":"A1"/, 'new session still reports A1 filled');
    const sheetOps2 = await postJson<{ ops: unknown[] }>(bookPage2, '_api/sheet/read', { kind: 'load', from: 0 });
    assert.match(JSON.stringify(sheetOps2.ops), new RegExp(marker), 'new session workbook ops still hold the marker');
    const reopenedBook = await savedArchive(bookGrant2.editorId, 'sheets');
    assert.match(JSON.stringify(reopenedBook.document), new RegExp(marker), 'new session export still carries the marker');
    const bookAfter2 = await snapshot(bookPath, 'alice-2', 'csrf-alice-2');
    assert.equal(bookAfter2.version, bookAfter.version, 'new session sees the same saved Sheets version');
  });
