// Local browser acceptance only. Run with a fresh, disposable PostgreSQL database.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { Pool } from 'pg';
import { createApp } from '../src/app.js';
import { migrate } from '../src/store.js';

const database = new URL(process.env.PERSONAL_TEST_DATABASE_URL);
assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(database.hostname));
const pool = new Pool({ connectionString: database.href });
const { rows: [role] } = await pool.query('SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user');
assert.deepEqual(role, { rolsuper: false, rolbypassrls: false });
assert.equal((await pool.query("SELECT to_regnamespace('personal_agent') AS schema")).rows[0].schema, null);
await migrate(pool);

const { privateKey, publicKey } = await generateKeyPair('RS256');
const jwk = { ...await exportJWK(publicKey), kid: 'fixture', alg: 'RS256' };
const clientId = 'personal-browser-test';
const clientSecret = 'local-oidc-only';
const tenantId = 'local-test';
const agentId = randomUUID();
const codes = new Map();
const requests = new Map();
const json = (res, data) => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
async function body(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks).toString();
}
function present(request, full = false) {
  const { prompt, submitted, ...fields } = request;
  const age = Date.now() - submitted;
  const status = age < 6000 ? 'queued' : age < 12000 ? 'admitted' : prompt.includes('failure') ? 'failed' : 'completed';
  return { ...fields, status, ...(full ? { prompt } : { promptPreview: prompt.slice(0, 200), promptTruncated: prompt.length > 200 }),
    ...(status === 'completed' && { answer: { text: '### Trip checklist\n\n- **Pack light** for the weekend.\n- Bring a water bottle and rain shell.\n\nKeep the trail map available offline.' } }),
    ...(status === 'failed' && { failure: { kind: 'actor_failed' }, lastError: 'Fixture request failed.' }) };
}

const double = createServer(async (req, res) => {
  try {
    const { pathname, searchParams } = new URL(req.url, issuer);
    if (pathname === '/.well-known/openid-configuration') {
      return json(res, { issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`,
        jwks_uri: `${issuer}/jwks`, response_types_supported: ['code'], id_token_signing_alg_values_supported: ['RS256'] });
    }
    if (pathname === '/jwks') return json(res, { keys: [jwk] });
    if (pathname === '/authorize') {
      assert.equal(searchParams.get('redirect_uri'), `${options.publicUrl.origin}/auth/callback`);
      assert.equal(searchParams.get('code_challenge_method'), 'S256');
      const code = randomUUID();
      codes.set(code, searchParams);
      res.writeHead(200, { 'Content-Type': 'text/html' });
      return res.end(`<!doctype html><html lang="en"><title>Local OIDC test</title><main><h1>Local OIDC test</h1>
        <form action="/approve" method="get"><input type="hidden" name="code" value="${code}"><button>Continue as test user</button></form></main></html>`);
    }
    if (pathname === '/approve') {
      const code = searchParams.get('code');
      assert.ok(codes.has(code));
      return res.writeHead(303, { Location: `${options.publicUrl.origin}/auth/callback?${new URLSearchParams({ code, state: codes.get(code).get('state') })}` }).end();
    }
    if (pathname === '/token') {
      const args = new URLSearchParams(await body(req));
      const code = args.get('code');
      const registration = codes.get(code);
      assert.ok(codes.delete(code));
      assert.equal(args.get('client_id'), clientId);
      assert.equal(args.get('client_secret'), clientSecret);
      assert.equal(createHash('sha256').update(args.get('code_verifier')).digest('base64url'), registration.get('code_challenge'));
      const id_token = await new SignJWT({ nonce: registration.get('nonce') })
        .setProtectedHeader({ alg: 'RS256', kid: jwk.kid }).setIssuer(issuer).setSubject('browser-tester')
        .setAudience(clientId).setIssuedAt().setExpirationTime('5m').sign(privateKey);
      return json(res, { id_token, access_token: 'local-test', token_type: 'Bearer' });
    }

    assert.equal(req.headers.authorization, 'Bearer local-tenant-key');
    const agent = `/v1/agents/${agentId}`;
    if (pathname === agent) return json(res, { agent: { id: agentId, tenantId, enabled: true, isolationPolicy: 'dedicated' } });
    if (pathname === `${agent}/requests` && req.method === 'POST') {
      const input = JSON.parse(await body(req));
      if (input.prompt === 'Rate limit') return res.writeHead(429).end();
      if (input.prompt === 'Conflict') return res.writeHead(409).end();
      const prior = requests.get(input.requestId);
      if (prior && prior.prompt !== input.prompt) return res.writeHead(409).end();
      const request = prior ?? { ...input, id: randomUUID(), submitted: Date.now(), agentId, tenantId };
      requests.set(input.requestId, request);
      return json(res, { request: present(request), created: !prior });
    }
    if (pathname === `${agent}/requests`) {
      const status = searchParams.get('status');
      const items = [...requests.values()].reverse().map((row) => present(row)).filter((request) =>
        request.aggregateId === searchParams.get('aggregateId') && (!status || request.status === status));
      if (status) return json(res, { items: items.slice(0, 1), nextCursor: null });
      const offset = searchParams.get('cursor') === 'page+2=' ? 1 : 0;
      return json(res, { items: items.slice(offset, offset + 1), nextCursor: items.length > offset + 1 ? 'page+2=' : null });
    }
    const row = [...requests.values()].find(({ id }) => pathname === `/v1/requests/${id}`);
    if (row) return json(res, { request: present(row, true) });
    res.writeHead(404).end();
  } catch (error) { console.error(error); res.writeHead(500).end(); }
}).listen(0, '127.0.0.1');
await once(double, 'listening');
const issuer = `http://127.0.0.1:${double.address().port}`;
const options = { publicUrl: new URL(issuer), issuer: new URL(issuer), issuerId: issuer, allowLoopback: true,
  clientId, clientSecret, velaUrl: new URL(issuer), tenantId, agentId, tenantKey: 'local-tenant-key' };
const listener = createServer().listen(0, '127.0.0.1');
await once(listener, 'listening');
options.publicUrl.port = listener.address().port;
const app = createApp(pool, options);
listener.on('request', app.listeners('request')[0]);
console.log(`Browser acceptance URL: ${options.publicUrl.origin}`);
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => { listener.close(); double.close(); void pool.end(); });
}
