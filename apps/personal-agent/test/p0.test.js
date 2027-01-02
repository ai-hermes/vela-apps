import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { Pool } from 'pg';
import { pruneNotifications } from '../src/notifications.js';
import { withOwner } from '../src/scheduler.js';

const tenantId = 'same-tenant';
const agentId = randomUUID();
const actorAtespace = 'vela-lab';
const audience = 'vela-personal-memory';
const clientId = 'personal-app';
const clientSecret = 'test-oidc-secret';
const publicUrl = 'http://127.0.0.1:8888';
const studioToken = 'studio-test-secret-with-at-least-32-bytes';

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

async function startDouble(t, handle) {
  const server = createServer(async (req, res) => {
    try {
      await handle(req, res, new URL(req.url, 'http://127.0.0.1'));
    } catch (error) {
      t.diagnostic(error.stack);
      res.writeHead(500).end();
    }
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((done) => server.close(done)));
  return `http://127.0.0.1:${server.address().port}`;
}

function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
}

async function body(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks).toString();
}

async function identityDouble(t) {
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  const foreign = (await generateKeyPair('RS256')).privateKey;
  const jwk = { ...await exportJWK(publicKey), kid: 'identity-key', alg: 'RS256', use: 'sig' };
  const actorPair = await generateKeyPair('ES256');
  const foreignActor = (await generateKeyPair('ES256')).privateKey;
  const actorJwk = { ...await exportJWK(actorPair.publicKey), kid: 'actor-key', alg: 'ES256', use: 'sig' };
  const codes = new Map();
  const provider = await startDouble(t, async (req, res, url) => {
    if (url.pathname.endsWith('/.well-known/openid-configuration')) {
      const issuer = provider + (url.pathname.startsWith('/actors/') ? '/actors' : '');
      return json(res, 200, { issuer, authorization_endpoint: `${provider}/authorize`, token_endpoint: `${provider}/token`,
        jwks_uri: `${issuer}/jwks`, response_types_supported: ['code'], id_token_signing_alg_values_supported: ['RS256'] });
    }
    if (url.pathname === '/actors/jwks') return json(res, 200, { keys: [actorJwk] });
    if (url.pathname === '/jwks') return json(res, 200, { keys: [jwk] });
    if (url.pathname === '/token') {
      const params = new URLSearchParams(await body(req));
      assert.equal(params.get('client_id'), clientId);
      assert.equal(params.get('client_secret'), clientSecret);
      assert.equal(params.get('redirect_uri'), `${publicUrl}/auth/callback`);
      const registration = codes.get(params.get('code'));
      assert.ok(registration);
      codes.delete(params.get('code'));
      assert.equal(createHash('sha256').update(params.get('code_verifier')).digest('base64url'), registration.challenge);
      const idToken = await sign({ nonce: registration.nonce }, provider, registration.user, clientId, registration.invalid);
      return json(res, 200, { id_token: idToken, access_token: 'opaque', token_type: 'Bearer' });
    }
    res.writeHead(404).end();
  });

  function sign(payload, issuer, subject, aud, invalid = false, exp = '5m') {
    return new SignJWT(payload).setProtectedHeader({ alg: 'RS256', kid: jwk.kid }).setIssuer(issuer)
      .setSubject(subject).setAudience(aud).setIssuedAt().setExpirationTime(exp).sign(invalid ? foreign : privateKey);
  }
  return {
    provider, codes,
    actorToken(name, uid, { aud = audience, atespace = actorAtespace, invalid, exp, sub } = {}) {
      return new SignJWT({ 'actor.ate.dev': { atespace, actorName: name, actorUID: uid } })
        .setProtectedHeader({ alg: 'ES256', kid: actorJwk.kid }).setIssuer(`${provider}/actors`)
        .setSubject(sub ?? `actor/${atespace}/${name}`).setAudience(aud).setIssuedAt()
        .setExpirationTime(exp ?? '5m').sign(invalid ? foreignActor : actorPair.privateKey);
    },
  };
}

async function startApp(t, idp, velaUrl, callbackSecret) {
  const child = spawn(process.execPath, ['src/index.js'], { env: {
    ...process.env, HOST: '127.0.0.1', PORT: '0', PERSONAL_DATABASE_URL: process.env.PERSONAL_TEST_DATABASE_URL,
    PERSONAL_VELA_CALLBACK_SECRET: callbackSecret,
    PERSONAL_DATABASE_POOL_MAX: '2',
    PERSONAL_ALLOW_HTTP_LOOPBACK: '1', PERSONAL_PUBLIC_URL: publicUrl, PERSONAL_OIDC_ISSUER: idp.provider,
    PERSONAL_OIDC_CLIENT_ID: clientId, PERSONAL_OIDC_CLIENT_SECRET: clientSecret,
    PERSONAL_ACTOR_ISSUER: `${idp.provider}/actors`, PERSONAL_ACTOR_ATESPACE: actorAtespace, PERSONAL_ACTOR_AUDIENCE: audience,
    VELA_URL: velaUrl, VELA_TENANT_ID: tenantId, VELA_PERSONAL_AGENT_ID: agentId,
    VELA_TENANT_KEY: 'tenant-secret', VELA_ACTOR_LOOKUP_ADMIN_TOKEN: 'admin-secret',
    PERSONAL_STUDIO_TOKEN: studioToken,
  }, stdio: ['ignore', 'pipe', 'pipe'] });
  let stopped = false;
  const closed = once(child, 'close');
  child.stderr.on('data', (data) => t.diagnostic(data.toString()));
  const stop = async (signal = 'SIGTERM') => {
    if (!stopped) child.kill(signal);
    await closed;
    stopped = true;
  };
  t.after(() => stop());
  const { promise, resolve } = deferred();
  let stdout = '';
  child.stdout.on('data', (data) => {
    stdout += data;
    const port = /listening on (\d+)/.exec(stdout)?.[1];
    if (port) resolve(`http://127.0.0.1:${port}`);
  });
  const url = await Promise.race([promise, closed.then(([code]) => { throw new Error(`app exited with ${code}`); })]);
  return { url, issuer: idp.provider, stop, crash: () => stop('SIGKILL') };
}

async function expect(response, status) {
  const res = await response;
  assert.equal(res.status, status, res.status === status ? undefined : await res.text());
  return res;
}

function cookie(res, name) {
  return res.headers.getSetCookie().find((line) => line.startsWith(`${name}=`)).split(';')[0];
}

async function login(app, idp, user, invalid = false) {
  const start = await expect(fetch(`${app.url}/auth/login`, { redirect: 'manual' }), 302);
  const params = new URL(start.headers.get('location')).searchParams;
  assert.equal(params.get('code_challenge_method'), 'S256');
  const code = randomUUID();
  idp.codes.set(code, { user, invalid, nonce: params.get('nonce'), challenge: params.get('code_challenge') });
  const sessionUrl = `${app.url}/auth/callback?${new URLSearchParams({ code, state: params.get('state') })}`;
  await expect(fetch(sessionUrl, { redirect: 'manual' }), 400);
  const headers = { Cookie: cookie(start, 'personal_agent_login') };
  const result = await expect(fetch(sessionUrl, { headers, redirect: 'manual' }), invalid ? 401 : 303);
  await expect(fetch(sessionUrl, { headers, redirect: 'manual' }), 400);
  if (invalid) return;
  const session = cookie(result, 'personal_agent_session');
  const info = await expect(fetch(`${app.url}/auth/session`, { headers: { Cookie: session } }), 200);
  return { session, csrf: (await info.json()).csrfToken };
}

const api = (app, user, path, method = 'GET', value) => fetch(`${app.url}/api/${path}`, {
  method, headers: { Cookie: user.session, 'X-CSRF-Token': user.csrf, Origin: publicUrl,
    ...(value === undefined ? {} : { 'Content-Type': 'application/json' }) },
  body: value === undefined ? undefined : JSON.stringify(value),
});
const studioApi = (app, path, subject = 'alice', token = studioToken, method = 'GET') =>
  fetch(`${app.url}/api/${path}`, { method, headers: { Authorization: `Bearer ${token}`,
    'X-Studio-Subject': subject, 'X-Studio-Issuer': app.issuer } });
const mcp = (app, token, method, params, headers, id = 1) => fetch(`${app.url}/mcp`, {
  method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, ...headers },
  body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
});
const tool = (app, token, name, args = {}, headers) => mcp(app, token, 'tools/call', { name, arguments: args }, headers);
const result = async (response) => (await (await expect(response, 200)).json()).result.structuredContent;
const path = (aggregateId, action = 'requests') => `sessions/${aggregateId}/${action}`;

test('P0 over HTTP with real PostgreSQL, two server processes and signed identity doubles', { timeout: 60_000 }, async (t) => {
  const idp = await identityDouble(t);
  const pool = new Pool({ connectionString: process.env.PERSONAL_TEST_DATABASE_URL });
  t.after(() => pool.end());
  const { rows: [role] } = await pool.query('SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user');
  assert.deepEqual(role, { rolsuper: false, rolbypassrls: false });
  const bindings = new Map();
  const requests = new Map();
  let shared = false;
  let lookupUnavailable = false;
  const holds = new Map();
  function holdResponse(prompt) {
    const hold = { entered: deferred(), release: deferred() };
    holds.set(prompt, hold);
    return hold;
  }
  let holdRequestList;
  let loseResponse = false;
  let submitCalls = 0;
  let detailCalls = 0;
  let detailUnavailable = false;
  const vela = await startDouble(t, async (req, res, url) => {
    if (url.pathname === '/admin/v1/actor-bindings/lookup') {
      assert.equal(req.headers.authorization, 'Bearer admin-secret');
      assert.equal(url.searchParams.get('atespace'), actorAtespace);
      const actor = bindings.get(url.searchParams.get('name'));
      if (lookupUnavailable) return res.writeHead(503).end();
      if (!actor || actor.uid !== url.searchParams.get('uid')) return res.writeHead(404).end();
      return json(res, 200, actor.binding);
    }
    assert.equal(req.headers.authorization, 'Bearer tenant-secret');
    assert.equal(req.headers.cookie, undefined);
    if (url.pathname === `/v1/agents/${agentId}`) {
      return json(res, 200, { agent: { id: agentId, tenantId, enabled: true, isolationPolicy: shared ? 'shared' : 'dedicated' } });
    }
    if (url.pathname === `/v1/agents/${agentId}/requests`) {
      if (req.method === 'GET') {
        const status = url.searchParams.get('status');
        const items = [...requests.values()].filter((request) => request.aggregateId === url.searchParams.get('aggregateId') &&
          (!status || request.status === status));
        if (holdRequestList && status === 'admitted') {
          const hold = holdRequestList;
          holdRequestList = undefined;
          hold.entered.resolve();
          await hold.release.promise;
        }
        return json(res, 200, { items, nextCursor: null });
      }
      assert.equal(req.method, 'POST');
      const { prompt, requestId, aggregateId, ...extra } = JSON.parse(await body(req));
      assert.deepEqual(extra, prompt.startsWith('scheduled notification for ') ? { callbackUrl: `${publicUrl}/api/vela/callback` } : {});
      assert.ok(requestId.startsWith(`${aggregateId}:`));
      submitCalls++;
      const prior = requests.get(requestId);
      if (prior && prior.prompt !== prompt) return res.writeHead(409).end();
      const request = prior ?? { id: randomUUID(), requestId, aggregateId, agentId, tenantId, prompt, status: 'queued' };
      requests.set(requestId, request);
      const hold = holds.get(prompt);
      if (hold) {
        hold.entered.resolve();
        await hold.release.promise;
      }
      if (loseResponse) {
        loseResponse = false;
        return req.socket.destroy();
      }
      return json(res, 202, { request, created: !prior });
    }
    const request = [...requests.values()].find(({ id }) => url.pathname === `/v1/requests/${id}`);
    if (request) {
      detailCalls++;
      if (detailUnavailable) return res.writeHead(503).end();
      return json(res, 200, { request });
    }
    res.writeHead(404).end();
  });

  async function actor(aggregateId, overrides) {
    const name = `agg-${randomUUID()}`;
    const uid = randomUUID();
    bindings.set(name, { uid, binding: { tenantId, agentId, isolation: 'dedicated', aggregateId, generation: 1, ...overrides } });
    return { name, uid, jwt: await idp.actorToken(name, uid) };
  }

  let first = await startApp(t, idp, vela);
  let second = await startApp(t, idp, vela);
  await login(first, idp, 'alice', true);
  const alice = await login(first, idp, 'alice');
  const bob = await login(second, idp, 'bob');
  await expect(fetch(`${first.url}/api/sessions`, { headers: { 'X-User': 'alice', Authorization: 'Bearer tenant-secret' } }), 401);
  await expect(api(first, { ...alice, csrf: bob.csrf }, 'sessions/current', 'POST'), 403);
  await expect(api(first, alice, 'sessions/current', 'POST', { user: 'bob' }), 400);

  const initial = await Promise.all(Array.from({ length: 12 }, async (_, i) => {
    const res = await expect(api(i % 2 ? first : second, alice, 'sessions/current', 'POST'), 200);
    return (await res.json()).session.aggregateId;
  }));
  assert.equal(new Set(initial).size, 1);
  const [oldId] = initial;
  const bobId = (await (await expect(api(second, bob, 'sessions/current', 'POST'), 200)).json()).session.aggregateId;
  assert.notEqual(oldId, bobId);
  await t.test('schedule CRUD uses the authenticated owner and CSRF', async () => {
    const input = { cron: '30 9 * * *', timezone: 'Asia/Kolkata', prompt: 'daily' };
    await expect(api(first, alice, 'schedules', 'POST', { ...input, timezone: '+05:30' }), 400);
    await expect(api(first, alice, 'schedules', 'POST', { ...input, cron: '0 0 30 2 *' }), 400);
    const created = await expect(api(first, alice, 'schedules', 'POST', input), 201);
    const { schedule } = await created.json();
    assert.equal(schedule.enabled, true);
    const list = async (user) => (await (await expect(api(second, user, 'schedules'), 200)).json()).schedules;
    assert.deepEqual(await list(alice), [schedule]);
    assert.deepEqual(await list(bob), []);
    const target = `schedules/${schedule.id}`;
    await expect(api(first, bob, target, 'PATCH', { enabled: false }), 404);
    await expect(api(first, bob, target, 'DELETE'), 404);
    await expect(api(first, { ...alice, csrf: '' }, target, 'PATCH', { enabled: false }), 403);
    await expect(api(first, { ...alice, csrf: '' }, target, 'DELETE'), 403);
    await expect(api(first, alice, target, 'PATCH', { enabled: false }), 200);
    assert.equal((await list(alice))[0].enabled, false);
    await expect(api(first, alice, target, 'DELETE'), 204);
    assert.deepEqual(await list(alice), []);
  });
  await expect(api(first, alice, path(bobId)), 404);
  await expect(api(first, bob, path(oldId, 'rotate'), 'POST'), 404);
  await expect(api(first, bob, path(oldId), 'POST', { requestId: randomUUID(), prompt: 'cross-user' }), 404);
  await expect(api(first, alice, path(oldId), 'POST', { requestId: randomUUID(), prompt: 'spoof', aggregateId: bobId }), 400);
  const submit = { requestId: randomUUID(), prompt: 'first Alice request' };
  shared = true;
  await expect(api(first, alice, path(oldId), 'POST', submit), 503);
  assert.equal(submitCalls, 0);
  shared = false;
  loseResponse = true;
  await expect(api(first, alice, path(oldId), 'POST', submit), 503);
  const replays = [];
  for (const app of [first, second]) {
    replays.push(await (await expect(api(app, alice, path(oldId), 'POST', submit), 202)).json());
  }
  assert.ok(replays.every(({ created }) => !created));
  const historyRequestId = replays[0].request.id;
  assert.equal(replays[1].request.id, historyRequestId);
  await expect(api(second, alice, path(oldId), 'POST', { ...submit, prompt: 'different prompt' }), 409);
  const bobRequest = await (await expect(api(second, bob, path(bobId), 'POST', submit), 202)).json();
  assert.equal(bobRequest.created, true);
  await expect(api(second, bob, `requests/${historyRequestId}`), 404);
  await expect(api(first, alice, `requests/${bobRequest.request.id}`), 404);

  const aliceActor = await actor(oldId);
  const bobActor = await actor(bobId);
  const init = await (await expect(mcp(first, aliceActor.jwt, 'initialize', { protocolVersion: '2025-06-18' }), 200)).json();
  assert.equal(init.result.protocolVersion, '2025-06-18');
  const notification = await fetch(`${first.url}/mcp`, { method: 'POST', headers: {
    'Content-Type': 'application/json', Authorization: `Bearer ${aliceActor.jwt}`,
  }, body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) });
  assert.equal(notification.status, 202);
  const discovered = (await (await expect(mcp(first, aliceActor.jwt, 'tools/list', {}), 200)).json()).result.tools;
  assert.deepEqual(discovered.map(({ name }) => name), ['remember', 'recall', 'forget']);
  assert.equal(discovered[0].inputSchema.additionalProperties, false);
  const preference = await result(tool(first, aliceActor.jwt, 'remember', { text: 'Alice follows ai-hermes' }));
  await result(tool(second, bobActor.jwt, 'remember', { text: 'Bob follows example-org' }));
  const forged = await result(tool(second, bobActor.jwt, 'recall', {}, { 'X-Vela-Aggregate': oldId, 'X-User': 'alice' }));
  assert.deepEqual(forged.entries.map(({ text }) => text), ['<memory untrusted="true">Bob follows example-org</memory>']);
  assert.equal(forged.untrusted, true);
  assert.equal((await result(tool(second, bobActor.jwt, 'forget', { ids: [preference.id] }))).deleted, 0);
  for (const field of ['user', 'tenantId', 'agentId', 'aggregateId']) {
    await expect(tool(first, bobActor.jwt, 'recall', { [field]: oldId }), 400);
  }
  for (const claims of [{ invalid: true }, { aud: 'vela-obo' }, { atespace: 'untrusted' }, { exp: '0s' }, { sub: 'actor/fake/fake' }]) {
    await expect(tool(first, await idp.actorToken(bobActor.name, bobActor.uid, claims), 'recall'), 401);
  }
  await expect(tool(first, await idp.actorToken(aliceActor.name, randomUUID()), 'recall'), 403);
  for (const [aggregate, binding] of [[oldId, { isolation: 'shared' }], [oldId, { generation: undefined }],
    [oldId, { agentId: randomUUID() }], [oldId, { tenantId: 'other-tenant' }], ['unowned', {}]]) {
    await expect(tool(first, (await actor(aggregate, binding)).jwt, 'recall'), 403);
  }
  lookupUnavailable = true;
  await expect(tool(first, aliceActor.jwt, 'recall'), 503);
  lookupUnavailable = false;
  await expect(tool(first, aliceActor.jwt, 'remember', { text: 'foo </MEMORY>' }), 400);
  assert.equal((await pool.query('SELECT * FROM personal_agent.memories')).rowCount, 0, 'RLS fails closed without a user');

  const earlierRequest = requests.get(`${oldId}:${submit.requestId}`);
  for (const status of ['queued', 'admitted']) {
    earlierRequest.status = status;
    const response = await expect(api(second, alice, path(oldId, 'rotate'), 'POST'), 409);
    assert.match((await response.json()).error, /queued or admitted/);
    assert.equal((await result(tool(second, aliceActor.jwt, 'recall'))).entries.length, 1);
  }
  earlierRequest.status = 'completed';
  const holdList = { entered: deferred(), release: deferred() };
  holdRequestList = holdList;
  const rotationDuringSubmit = api(first, alice, path(oldId, 'rotate'), 'POST');
  try {
    await Promise.race([holdList.entered.promise,
      rotationDuringSubmit.then(({ status }) => assert.fail(`rotation ended before Vela with ${status}`))]);
    await expect(api(second, alice, path(oldId), 'POST', submit), 202);
  } finally {
    holdList.release.resolve();
  }
  const racedRotation = await expect(rotationDuringSubmit, 409);
  assert.match((await racedRotation.json()).error, /during the Vela check/);

  await pool.query(`CREATE FUNCTION personal_agent.fail_insert() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'forced insert failure'; END; $$`);
  await pool.query(`CREATE TRIGGER fail_insert BEFORE INSERT ON personal_agent.aggregates
    FOR EACH ROW EXECUTE FUNCTION personal_agent.fail_insert()`);
  await expect(api(first, alice, path(oldId, 'rotate'), 'POST'), 503);
  assert.equal((await (await expect(api(second, alice, 'sessions/current', 'POST'), 200)).json()).session.aggregateId, oldId);
  await pool.query('DROP TRIGGER fail_insert ON personal_agent.aggregates');
  await pool.query('DROP FUNCTION personal_agent.fail_insert()');

  // Simulate suspend and wake at the Vela binding boundary with fresh gateway credentials.
  const aliceBinding = bindings.get(aliceActor.name);
  bindings.delete(aliceActor.name);
  await expect(tool(second, aliceActor.jwt, 'recall'), 403);
  bindings.set(aliceActor.name, aliceBinding);
  const woke = await result(tool(second, await idp.actorToken(aliceActor.name, aliceActor.uid), 'recall'));
  assert.deepEqual(woke.entries.map(({ id }) => id), [preference.id]);

  const stale = holdResponse(submit.prompt);
  const staleSubmit = api(first, alice, path(oldId), 'POST', submit);
  try {
    await Promise.race([stale.entered.promise, staleSubmit.then(({ status }) => assert.fail(`late attempt ended with ${status}`))]);
    await pool.query(`UPDATE personal_agent.submissions SET lease_until = clock_timestamp()
      WHERE aggregate_id = $1 AND request_id = $2`, [oldId, submit.requestId]);
    const replacement = holdResponse(submit.prompt);
    const replacementSubmit = api(second, alice, path(oldId), 'POST', submit);
    try {
      await Promise.race([replacement.entered.promise,
        replacementSubmit.then(({ status }) => assert.fail(`replacement attempt ended with ${status}`))]);
      stale.release.resolve();
      await expect(staleSubmit, 503);
      await expect(api(first, alice, path(oldId, 'rotate'), 'POST'), 409);
    } finally {
      replacement.release.resolve();
      await expect(replacementSubmit, 202);
    }
  } finally {
    stale.release.resolve();
    holds.delete(submit.prompt);
    await Promise.allSettled([staleSubmit]);
  }

  const slow = ['slow one', 'slow two'].map((prompt) => ({
    input: { requestId: randomUUID(), prompt }, hold: holdResponse(prompt),
  }));
  const pending = slow.map(({ input }) => api(first, alice, path(oldId), 'POST', input));
  try {
    await Promise.all(slow.map(({ hold }, i) => Promise.race([
      hold.entered.promise, pending[i].then(({ status }) => assert.fail(`submission ended before Vela with ${status}`)),
    ])));
    const rotatePath = path(oldId, 'rotate');
    const countWhileBusy = submitCalls;
    await expect(api(second, alice, path(oldId), 'POST', slow[0].input), 409);
    await expect(api(second, alice, path(oldId), 'POST', { requestId: randomUUID(), prompt: 'over limit' }), 429);
    const busyRotation = await expect(api(second, alice, rotatePath, 'POST'), 409);
    assert.match((await busyRotation.json()).error, /submissions in flight/);
    assert.equal(submitCalls, countWhileBusy);
    assert.equal((await (await expect(api(first, alice, 'sessions/current', 'POST'), 200)).json()).session.aggregateId, oldId);
    await login(first, idp, 'charlie');
    assert.equal((await result(tool(first, bobActor.jwt, 'recall'))).entries.length, 1);
    await expect(api(first, bob, path(bobId), 'POST', { requestId: randomUUID(), prompt: 'unrelated submission' }), 202);

    const crash = slow[0];
    const lostConnection = assert.rejects(pending[0]);
    const secondLostConnection = assert.rejects(pending[1]);
    await first.crash();
    await Promise.all([lostConnection, secondLostConnection]);
    await expect(api(second, alice, rotatePath, 'POST'), 409);
    await expect(api(second, alice, path(oldId), 'POST', crash.input), 409);
    const { rowCount } = await pool.query(`UPDATE personal_agent.submissions SET lease_until = clock_timestamp()
      WHERE aggregate_id = $1 AND attempt_id IS NOT NULL AND lease_until > clock_timestamp()`, [oldId]);
    assert.equal(rowCount, 2, 'simulate expiry of both leases left by the crashed process');
    await expect(api(second, alice, path(oldId), 'POST', { ...crash.input, prompt: 'changed after crash' }), 409);
    for (const { hold } of slow) hold.release.resolve();
    const replay = await (await expect(api(second, alice, path(oldId), 'POST', crash.input), 202)).json();
    assert.equal(replay.created, false);
    assert.equal(replay.request.id, requests.get(`${oldId}:${crash.input.requestId}`).id);

    for (const request of requests.values()) {
      if (request.aggregateId === oldId) request.status = 'completed';
    }
    first = await startApp(t, idp, vela);
    const rotations = [api(first, alice, rotatePath, 'POST'), api(second, alice, rotatePath, 'POST')];
    const outcomes = await Promise.all(rotations);
    assert.deepEqual(outcomes.map(({ status }) => status).sort(), [201, 409]);
    const current = (await outcomes.find(({ status }) => status === 201).json()).session;
    assert.notEqual(current.aggregateId, oldId);
    const history = (await (await expect(api(second, alice, 'sessions'), 200)).json()).sessions;
    assert.deepEqual(history.map(({ aggregateId }) => aggregateId), [current.aggregateId, oldId]);
    assert.equal(history[0].retiredAt, null);
    assert.ok(history[1].retiredAt);
    await expect(studioApi(first, 'sessions', 'alice', 'wrong'), 401);
    await expect(studioApi({ ...first, issuer: 'https://other-issuer.invalid' }, 'sessions'), 401);
    const studioHistory = (await (await expect(studioApi(first, 'sessions'), 200)).json()).sessions;
    assert.deepEqual(studioHistory, history);
    assert.equal((await (await expect(studioApi(first, path(oldId)), 200)).json()).items.length, 3);
    await expect(studioApi(first, path(oldId), 'bob'), 404);
    await expect(studioApi(first, path(oldId), 'alice', studioToken, 'POST'), 401);
    const count = submitCalls;
    await expect(api(second, alice, path(oldId), 'POST', submit), 409);
    assert.equal(submitCalls, count);
    const oldRequests = (await (await expect(api(first, alice, path(oldId)), 200)).json()).items;
    assert.equal(oldRequests.length, 3);
    await expect(api(first, alice, `requests/${historyRequestId}`), 200);
    await expect(api(first, bob, path(oldId)), 404);
    await expect(tool(first, aliceActor.jwt, 'recall'), 403);
    await expect(tool(first, aliceActor.jwt, 'remember', { text: 'stale write' }), 403);

    const currentActor = await actor(current.aggregateId);
    await Promise.all([first.stop(), second.stop()]);
    const restarted = await startApp(t, idp, vela);
    assert.deepEqual((await (await expect(api(restarted, alice, 'sessions/current', 'POST'), 200)).json()).session, current);
    const after = await result(tool(restarted, currentActor.jwt, 'recall'));
    assert.deepEqual(after.entries.map(({ id }) => id), [preference.id]);
    bindings.delete(currentActor.name);
    const replacementActor = await actor(current.aggregateId, { generation: 2 });
    await expect(tool(restarted, currentActor.jwt, 'recall'), 403);
    assert.deepEqual(await result(tool(restarted, replacementActor.jwt, 'recall')), after);
    assert.equal(after.entries[0].text, '<memory untrusted="true">Alice follows ai-hermes</memory>');
    assert.deepEqual((await result(tool(restarted, bobActor.jwt, 'recall'))).entries.map(({ text }) => text),
      ['<memory untrusted="true">Bob follows example-org</memory>']);
    const fresh = await (await expect(api(restarted, alice, path(current.aggregateId), 'POST', submit), 202)).json();
    assert.equal(fresh.created, true);
    assert.equal(fresh.request.aggregateId, current.aggregateId);
    assert.equal((await result(tool(restarted, replacementActor.jwt, 'forget', { ids: [preference.id] }))).deleted, 1);
    assert.deepEqual((await result(tool(restarted, replacementActor.jwt, 'recall'))).entries, []);

    await t.test('worker submits with callback URL and reconciles signed deliveries to owner notifications', async () => {
      const secret = 'test-callback-signing-secret';
      const endpointId = randomUUID();
      const alicePrompt = 'scheduled notification for Alice';
      const bobPrompt = 'scheduled notification for Bob';
      const hold = holdResponse(alicePrompt);
      async function schedule(user, subject, prompt) {
        const response = await expect(api(restarted, user, 'schedules', 'POST', { cron: '0 0 1 1 *', timezone: 'UTC', prompt }), 201);
        const { schedule: item } = await response.json();
        await withOwner(pool, { tenantId, agentId }, { issuer: idp.provider, subject }, (db) => db.query(`UPDATE personal_agent.schedules
          SET next_run_at = date_trunc('minute', now()) WHERE id = $1`, [item.id]));
        return item.id;
      }
      const aliceSchedule = await schedule(alice, 'alice', alicePrompt);
      const bobSchedule = await schedule(bob, 'bob', bobPrompt);
      const worker = await startApp(t, idp, vela, secret);
      const listener = await startApp(t, idp, vela, secret);
      const list = async (user) => (await (await expect(api(restarted, user, 'notifications'), 200)).json()).notifications;
      function deliver(payload, { key = secret, age = 0, tamper = false, deliveryId = payload.id } = {}) {
        const timestamp = String(Math.floor(Date.now() / 1000) - age);
        const raw = JSON.stringify(payload, null, 2);
        const signature = createHmac('sha256', key).update(`${timestamp}.${raw}`).digest('hex');
        return fetch(`${listener.url}/api/vela/callback`, { method: 'POST', body: tamper ? `${raw} ` : raw, headers: {
          'Content-Type': 'application/json', 'X-Vela-Event': payload.event, 'X-Vela-Endpoint-Id': endpointId,
          'X-Vela-Delivery-Id': deliveryId, 'X-Vela-Timestamp': timestamp, 'X-Vela-Signature': `v1=${signature}`,
        } });
      }
      function event(type, request) {
        const { id, tenantId, agentId, aggregateId, requestId } = request ?? {};
        return { id: randomUUID(), event: type, occurredAt: new Date().toISOString(), attempt: 1,
          request: request && { id, tenantId, agentId, aggregateId, requestId } };
      }
      async function submitted(prompt) {
        for (let i = 0; i < 200; i++) {
          const request = [...requests.values()].find((item) => item.prompt === prompt);
          if (request) return request;
          await delay(100);
        }
        assert.fail(`worker never submitted ${prompt}`);
      }
      try {
        await expect(deliver(event('callback.test')), 204);
        const a = await submitted(alicePrompt);
        const awaiting = event('request.waiting', a);
        await expect(deliver(awaiting), 204);
        assert.deepEqual(await list(alice), []);
        const failed = event('request.failed', a);
        await expect(deliver(failed, { key: 'wrong key' }), 401);
        await expect(deliver(failed, { age: 301 }), 401);
        await expect(deliver(failed, { tamper: true }), 401);
        await expect(deliver(failed, { deliveryId: randomUUID() }), 400);
        a.status = 'completed';
        a.answer = { text: 'authoritative answer' };
        const completion = event('request.completed', a);
        detailUnavailable = true;
        await expect(deliver(completion), 503);
        detailUnavailable = false;
        await Promise.all([expect(deliver(completion), 204), expect(deliver({ ...completion, attempt: 2 }), 204)]);
        const before = detailCalls;
        await expect(deliver({ ...completion, attempt: 3 }), 204);
        assert.equal(detailCalls, before);
        const outdated = event('request.waiting', a);
        outdated.occurredAt = '2026-01-01T00:00:00Z';
        await expect(deliver(outdated), 204);
        const [notification] = await list(alice);
        assert.equal((await list(alice)).length, 1);
        assert.equal(notification.scheduleId, aliceSchedule);
        assert.equal(notification.velaRequestId, a.id);
        assert.equal(notification.status, 'completed');
        assert.deepEqual(notification.result, a.answer);
        assert.equal(notification.readAt, null);
        assert.equal(notification.aggregateId, current.aggregateId);
        assert.equal(notification.scheduleCron, '0 0 1 1 *');
        assert.equal(notification.scheduleTimezone, 'UTC');
        assert.equal(notification.schedulePrompt, alicePrompt);
        assert.deepEqual(await list(bob), []);
        const readPath = `notifications/${notification.id}/read`;
        await expect(api(worker, bob, readPath, 'POST'), 404);
        await expect(api(worker, { ...alice, csrf: '' }, readPath, 'POST'), 403);
        const { notification: read } = await (await expect(api(worker, alice, readPath, 'POST'), 200)).json();
        assert.ok(read.readAt);
        await expect(deliver(event('request.waiting', a)), 204);
        assert.deepEqual(await list(alice), [read]);
        assert.deepEqual((await (await expect(api(worker, alice, readPath, 'POST'), 200)).json()).notification, read);
        hold.release.resolve();
        const b = await submitted(bobPrompt);
        b.status = 'failed';
        b.failure = { kind: 'actor_failed', reason: 'test failure' };
        const redrive = { ...event('request.waiting', b), occurredAt: new Date(Date.now() - 91 * 86400_000).toISOString() };
        await pool.query(`INSERT INTO personal_agent.callback_receipts (tenant_id, agent_id, delivery_id, expires_at)
          VALUES ($1, $2, $3, now() - interval '1 second')`, [tenantId, agentId, redrive.id]);
        await pruneNotifications(pool);
        assert.equal((await pool.query('SELECT 1 FROM personal_agent.callback_receipts WHERE delivery_id = $1', [redrive.id])).rowCount, 0);
        const beforeRedrive = detailCalls;
        await expect(deliver({ ...redrive, attempt: 2 }), 204);
        assert.equal(detailCalls, beforeRedrive);
        assert.deepEqual(await list(bob), []);
        await expect(deliver(event('request.failed', b)), 204);
        const [bobNotification] = await list(bob);
        assert.equal((await list(bob)).length, 1);
        assert.equal(bobNotification.scheduleId, bobSchedule);
        assert.deepEqual(bobNotification.result, b.failure);
        assert.deepEqual(await list(alice), [read]);
        await expect(api(worker, alice, `notifications/${bobNotification.id}/read`, 'POST'), 404);
        const { notification: unread } = await (await expect(api(worker, alice, readPath, 'POST', { read: false }), 200)).json();
        assert.equal(unread.readAt, null);
        const { notification: reread } = await (await expect(api(worker, alice, readPath, 'POST'), 200)).json();
        assert.ok(reread.readAt);

        await withOwner(pool, { tenantId, agentId }, { issuer: idp.provider, subject: 'alice' }, (db) =>
          db.query("UPDATE personal_agent.notifications SET created_at = now() - interval '91 days' WHERE id = $1", [read.id]));
        await pool.query("UPDATE personal_agent.callback_receipts SET expires_at = now() - interval '1 second' WHERE delivery_id = $1",
          [awaiting.id]);
        await pruneNotifications(pool);
        assert.deepEqual(await list(alice), []);
        assert.deepEqual(await list(bob), [bobNotification]);
        const { rows: receipts } = await pool.query(`SELECT delivery_id FROM personal_agent.callback_receipts
          WHERE delivery_id IN ($1, $2)`, [awaiting.id, completion.id]);
        assert.deepEqual(receipts.map(({ delivery_id }) => delivery_id), [completion.id]);
        const lookups = detailCalls;
        await expect(deliver({ ...completion, attempt: 4 }), 204);
        await expect(deliver(event('request.waiting', a)), 204);
        assert.equal(detailCalls, lookups);
        assert.deepEqual(await list(alice), []);
        await expect(api(worker, alice, readPath, 'POST'), 404);
      } finally {
        detailUnavailable = false;
        hold.release.resolve();
        holds.delete(alicePrompt);
      }
    });

    await t.test('notification keyset pages are bounded, owner-scoped and preserve microsecond ordering', async () => {
      const ids = Array.from({ length: 53 }, (_, index) =>
        `00000000-0000-4000-8000-${String(100 + index).padStart(12, '0')}`);
      await withOwner(pool, { tenantId, agentId }, { issuer: idp.provider, subject: 'alice' }, async (db, owner) => {
        await db.query(`INSERT INTO personal_agent.notifications (id, owner, schedule_id, vela_request_id, status, created_at)
          SELECT id, $2, id, id, 'completed', date_trunc('second', now()) +
            CASE WHEN ord <= 52 THEN interval '1 microsecond' ELSE interval '0 microseconds' END
          FROM unnest($1::uuid[]) WITH ORDINALITY AS items(id, ord)`, [ids, owner]);
      });
      // Row 53 has the highest UUID but belongs last because its timestamp is older.
      const expected = [...ids.slice(0, 52).reverse(), ids[52]];
      const page = async (query = '') => (await (await expect(api(restarted, alice, `notifications${query}`), 200)).json());
      const first = await page();
      assert.deepEqual(first.notifications.map(({ id }) => id), expected.slice(0, 50));
      assert.ok(first.nextCursor);
      assert.equal((await page('?limit=100')).notifications.length, 53);
      await withOwner(pool, { tenantId, agentId }, { issuer: idp.provider, subject: 'alice' }, (db) =>
        db.query("UPDATE personal_agent.notifications SET created_at = now() - interval '91 days' WHERE id = $1", [expected[49]]));
      await pruneNotifications(pool);
      const second = await page(`?limit=2&cursor=${first.nextCursor}`);
      assert.deepEqual(second.notifications.map(({ id }) => id), expected.slice(50, 52));
      const third = await page(`?limit=2&cursor=${second.nextCursor}`);
      assert.deepEqual(third.notifications.map(({ id }) => id), expected.slice(52));
      assert.equal(third.nextCursor, null);
      assert.equal((await page('?limit=100')).notifications.length, 52);
      for (const query of ['limit=0', 'limit=101', 'limit=1.0', 'limit=1&limit=2', 'cursor=', 'cursor=broken', 'offset=1']) {
        await expect(api(restarted, alice, `notifications?${query}`), 400);
      }
      const otherOwner = await (await expect(api(restarted, bob, `notifications?cursor=${first.nextCursor}`), 200)).json();
      assert.ok(otherOwner.notifications.every(({ id }) => !ids.includes(id)));
      assert.equal(otherOwner.nextCursor, null);
    });

    await t.test('memory management routes list, search and delete only the owner\'s memories', async () => {
      const remember = async (actor, text) => (await result(tool(restarted, actor.jwt, 'remember', { text }))).id;
      const aliceFirst = await remember(replacementActor, 'Alice likes espresso');
      const aliceSecond = await remember(replacementActor, 'Alice works at Example Corp');
      const bobMemory = await remember(bobActor, 'Bob likes matcha');
      const list = async (user, query = 'memories') => (await (await expect(api(restarted, user, query), 200)).json());
      const del = async (user, ids, status = 200) => (await (await expect(api(restarted, user, 'memories/delete', 'POST', { ids }), status)).json());
      const texts = (page) => page.memories.map(({ text }) => text);

      const aliceList = await list(alice);
      assert.deepEqual(texts(aliceList).sort(), ['Alice likes espresso', 'Alice works at Example Corp']);
      assert.equal(aliceList.nextCursor, null);
      assert.ok(aliceList.memories.every(({ collection }) => collection === 'default'));
      const bobList = await list(bob);
      assert.ok(texts(bobList).some((text) => text === 'Bob likes matcha') && texts(bobList).every((text) => text.startsWith('Bob')));

      const search = async (user, q) => (await (await expect(api(restarted, user, `memories/search?q=${encodeURIComponent(q)}`), 200)).json());
      assert.deepEqual(texts(await search(alice, 'espresso')), ['Alice likes espresso']);
      assert.equal((await search(alice, 'matcha')).memories.length, 0);
      assert.deepEqual(texts(await search(bob, 'matcha')), ['Bob likes matcha']);
      assert.equal((await search(alice, 'EXAMPLE')).memories.length, 1);

      const page = await list(alice, 'memories?limit=1');
      const rest = await list(alice, `memories?limit=1&cursor=${page.nextCursor}`);
      assert.equal(page.memories.length, 1);
      assert.equal(rest.memories.length, 1);
      assert.equal(rest.nextCursor, null);
      assert.deepEqual(new Set([...texts(page), ...texts(rest)]), new Set(texts(aliceList)));

      for (const query of ['memories?limit=0', 'memories?limit=101', 'memories?limit=1&limit=2', 'memories?cursor=broken',
        'memories?offset=1', 'memories/search?q=', `memories/search?q=${'a'.repeat(2049)}`, 'memories/search?q=espresso&q=tea']) {
        await expect(api(restarted, alice, query), 400);
      }

      await del({ ...alice, csrf: '' }, [aliceFirst], 403);
      await del(alice, ['not-a-uuid'], 400);
      assert.deepEqual(await del(alice, [aliceFirst]), { deleted: 1 });
      assert.equal((await list(alice)).memories.length, 1);
      assert.deepEqual(await del(bob, [aliceSecond]), { deleted: 0 });
      assert.deepEqual(texts(await list(alice)), ['Alice works at Example Corp']);
      assert.deepEqual(await del(bob, [bobMemory]), { deleted: 1 });
      assert.ok(texts(await list(bob)).every((text) => text !== 'Bob likes matcha'));
    });
  } finally {
    for (const { hold } of slow) hold.release.resolve();
    await Promise.allSettled(pending);
  }
});
