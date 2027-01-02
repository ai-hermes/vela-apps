// Local synthetic regression for personal-agent-isolation.mjs.
// No real accounts, no network beyond loopback, no credentials recorded.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { BoundaryError, CookieJar, Session } from './personal-agent-isolation.mjs';

const script = join(dirname(fileURLToPath(import.meta.url)), 'personal-agent-isolation.mjs');
const syntheticPassword = 'synthetic-password-not-a-secret';

async function startServer(t, handler) {
  const server = createServer(async (req, res) => {
    try {
      await handler(req, res, new URL(req.url, 'http://127.0.0.1'));
    } catch (error) {
      t.diagnostic(error.stack);
      res.writeHead(500).end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return server.address().port;
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks).toString();
}

function cookiesResponse(lines) {
  const headers = new Headers();
  for (const line of lines) headers.append('set-cookie', line);
  return new Response(null, { status: 200, headers });
}

test('valid synthetic OIDC login posts the password only to the issuer and isolates cookies by origin', async (t) => {
  const issuerSeen = { cookieHeaders: [], logins: [] };
  const studioSeen = { callbackCookies: [], bodies: [] };
  let studioOrigin;
  let issuerOrigin;

  const issuerPort = await startServer(t, async (req, res, url) => {
    if (url.pathname === '/authorize') {
      issuerSeen.cookieHeaders.push(req.headers.cookie ?? '');
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<!doctype html><form action="/login" method="post"><input name="login"><input type="password" name="password"><button>Sign in</button></form>');
      return;
    }
    if (url.pathname === '/login' && req.method === 'POST') {
      issuerSeen.cookieHeaders.push(req.headers.cookie ?? '');
      issuerSeen.logins.push(new URLSearchParams(await readBody(req)));
      res.writeHead(303, {
        Location: `${studioOrigin}/api/auth/oidc/callback?code=code-1&state=state-1`,
        'Set-Cookie': 'idp_session=idp-1; Path=/; HttpOnly; SameSite=Lax',
      });
      res.end();
      return;
    }
    res.writeHead(404).end();
  });
  issuerOrigin = `http://localhost:${issuerPort}`;

  const studioPort = await startServer(t, async (req, res, url) => {
    if (url.pathname === '/api/auth/oidc/login') {
      res.writeHead(302, {
        Location: `${issuerOrigin}/authorize?client_id=studio&state=state-1`,
        'Set-Cookie': 'studio_login=flow-1; Path=/; HttpOnly; SameSite=Lax',
      });
      res.end();
      return;
    }
    if (url.pathname === '/api/auth/oidc/callback') {
      studioSeen.callbackCookies.push(req.headers.cookie ?? '');
      studioSeen.bodies.push(await readBody(req));
      res.writeHead(302, {
        Location: '/',
        'Set-Cookie': 'studio_session=user-alice; Path=/; HttpOnly; SameSite=Lax; Max-Age=3600',
      });
      res.end();
      return;
    }
    if (url.pathname === '/api/auth/session') {
      const hasSession = (req.headers.cookie ?? '').split(';').some((part) => part.trim() === 'studio_session=user-alice');
      res.writeHead(hasSession ? 200 : 401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(hasSession ? { user: { subject: 'alice', issuer: issuerOrigin } } : {}));
      return;
    }
    if (url.pathname === '/') {
      res.writeHead(200).end('ok');
      return;
    }
    res.writeHead(404).end();
  });
  studioOrigin = `http://127.0.0.1:${studioPort}`;

  const session = new Session(studioOrigin, '/api/auth/oidc/login', {
    trustedOrigins: new Set([studioOrigin, issuerOrigin]),
    loginOrigins: new Set([studioOrigin, issuerOrigin]),
    allowHttpLoopback: true,
  });
  await session.login('alice@example.test', syntheticPassword);

  assert.equal(issuerSeen.logins.length, 1);
  assert.equal(issuerSeen.logins[0].get('login'), 'alice@example.test');
  assert.equal(issuerSeen.logins[0].get('password'), syntheticPassword);
  assert.equal(studioSeen.bodies.length, 1);
  assert.equal(studioSeen.bodies[0].includes(syntheticPassword), false);
  assert.equal(issuerSeen.cookieHeaders.every((cookie) => !cookie.includes('studio_login')), true);
  assert.equal(studioSeen.callbackCookies.every((cookie) => !cookie.includes('idp_session')), true);

  const studioHeaders = session.jar.headerFor(new URL(`${studioOrigin}/api/auth/session`));
  assert.match(studioHeaders, /studio_session=user-alice/);
  assert.doesNotMatch(studioHeaders, /idp_session/);
  const issuerHeaders = session.jar.headerFor(new URL(`${issuerOrigin}/authorize`));
  assert.match(issuerHeaders, /idp_session=idp-1/);
  assert.doesNotMatch(issuerHeaders, /studio_/);

  const me = await session.json('/api/auth/session');
  assert.equal(me.body.user.subject, 'alice');
});

test('cookie jar isolates by domain, path, Secure, expiry and cookie prefixes', () => {
  const jar = new CookieJar();
  const studio = new URL('https://studio.example.test/a/b');
  jar.store(cookiesResponse([
    'sid=1; Path=/',
    'admin=1; Path=/admin',
    'secure=1; Path=/; Secure',
    'shared=1; Domain=example.test; Path=/',
    '__Host-host=1; Path=/; Secure',
    '__Host-bad=1; Path=/',
    '__Host-bad-domain=1; Path=/; Secure; Domain=example.test',
    '__Secure-bad=1; Path=/',
    'expired=1; Max-Age=0',
    'foreign=1; Domain=attacker.test; Path=/',
  ]), studio);

  const header = (url) => jar.headerFor(new URL(url));
  const admin = header('https://studio.example.test/admin/x');
  for (const name of ['sid=1', 'admin=1', 'secure=1', 'shared=1', '__Host-host=1']) {
    assert.match(admin, new RegExp(name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  }
  for (const absent of ['expired', 'foreign', '__Host-bad=', '__Secure-bad=']) {
    assert.equal(admin.includes(absent), false);
  }
  assert.doesNotMatch(header('https://studio.example.test/other'), /admin=1/);
  const agent = header('https://agent.example.test/');
  assert.match(agent, /shared=1/);
  assert.doesNotMatch(agent, /sid=1|secure=1|__Host-host=1|admin=1/);
  const downgraded = header('http://studio.example.test/admin/x');
  assert.match(downgraded, /sid=1/);
  assert.doesNotMatch(downgraded, /secure=1|__Host-host=1/);
  assert.equal(header('https://evil.test/'), '');

  jar.store(cookiesResponse(['sid=2; Path=/']), studio);
  assert.match(header('https://studio.example.test/'), /sid=2/);
  jar.store(cookiesResponse(['sid=gone; Path=/; Max-Age=0']), studio);
  assert.doesNotMatch(header('https://studio.example.test/'), /sid=/);

  const pathJar = new CookieJar();
  pathJar.store(cookiesResponse(['scoped=1']), new URL('https://studio.example.test/a/b'));
  assert.match(pathJar.headerFor(new URL('https://studio.example.test/a/c')), /scoped=1/);
  assert.equal(pathJar.headerFor(new URL('https://studio.example.test/ab')), '');
});

test('untrusted redirects, HTTPS downgrades and cross-origin 307 are rejected before fetch', async () => {
  const baseOptions = {
    trustedOrigins: new Set(['https://studio.example.test', 'https://issuer.example.test']),
    allowHttpLoopback: true,
  };
  const run = async (status, location, opts = baseOptions) => {
    const calls = [];
    const fetchImpl = async (url) => {
      calls.push(url);
      return new Response(null, { status, headers: { location } });
    };
    const session = new Session('https://studio.example.test', '/api/auth/oidc/login', { ...opts, fetchImpl });
    await assert.rejects(session.request('/start'), BoundaryError);
    return calls;
  };

  const unknown = await run(302, 'https://evil.example.test/steal');
  assert.deepEqual(unknown, ['https://studio.example.test/start']);

  const downgrade = await run(302, 'http://studio.example.test/next');
  assert.deepEqual(downgrade, ['https://studio.example.test/start']);

  const crossOrigin307 = await run(307, 'https://issuer.example.test/next');
  assert.deepEqual(crossOrigin307, ['https://studio.example.test/start']);

  const calls = [];
  const session = new Session('https://studio.example.test', '/api/auth/oidc/login', {
    ...baseOptions,
    fetchImpl: async (url) => { calls.push(url); return new Response('ok'); },
  });
  await assert.rejects(session.request('https://evil.example.test/start'), BoundaryError);
  assert.deepEqual(calls, []);
});

test('login form action must stay on the serving origin and use POST', async () => {
  const studio = 'https://studio.example.test';
  const issuer = 'https://issuer.example.test';
  const makeSession = (html, postResponse = () => new Response('{}', { status: 200 })) => {
    const calls = [];
    const fetchImpl = async (url, init = {}) => {
      calls.push({ url, method: init.method ?? 'GET', body: init.body, headers: init.headers });
      if ((init.method ?? 'GET') === 'GET') {
        return new Response(html, { status: 200, headers: { 'Content-Type': 'text/html' } });
      }
      return postResponse();
    };
    return {
      calls,
      session: new Session(studio, '/api/auth/oidc/login', {
        trustedOrigins: new Set([studio, issuer]),
        loginOrigins: new Set([studio, issuer]),
        fetchImpl,
      }),
    };
  };

  const cases = [
    {
      name: 'untrusted action',
      html: '<form action="https://evil.example.test/login" method="post"><input type="password" name="password"></form>',
      pattern: /untrusted URL origin/,
    },
    {
      name: 'trusted but cross-origin action',
      html: `<form action="${issuer}/login" method="post"><input type="password" name="password"></form>`,
      pattern: /must stay on the origin that served the form/,
    },
    {
      name: 'GET login form',
      html: '<form action="/login" method="get"><input type="password" name="password"></form>',
      pattern: /method=post/,
    },
    {
      name: 'missing action',
      html: '<form method="post"><input type="password" name="password"></form>',
      pattern: /no action/,
    },
    {
      name: 'no password form',
      html: '<form action="/login" method="post"><input name="login"></form>',
      pattern: /exactly one login form/,
    },
  ];

  for (const entry of cases) {
    const { session, calls } = makeSession(entry.html);
    await assert.rejects(session.login('alice@example.test', syntheticPassword), (error) => {
      assert.equal(error instanceof BoundaryError, true);
      assert.match(error.message, entry.pattern);
      assert.equal(error.message.includes(syntheticPassword), false);
      return true;
    }, entry.name);
    assert.equal(calls.length, 1, `${entry.name}: password POST must not be attempted`);
  }

  const valid = makeSession('<form action="/login" method="post"><input type="password" name="password"></form>');
  await valid.session.login('alice@example.test', syntheticPassword);
  assert.equal(valid.calls.length, 2);
  assert.equal(valid.calls[1].url, `${studio}/login`);
  assert.equal(valid.calls[1].method, 'POST');
  assert.match(String(valid.calls[1].body), /password=synthetic-password-not-a-secret/);
  assert.equal(valid.calls[1].headers.get('content-type'), 'application/x-www-form-urlencoded');
});

function runScript(args, overrides = {}) {
  return new Promise((resolve) => {
    const env = { ...process.env };
    for (const key of [
      'STUDIO_URL', 'STUDIO_OIDC_ISSUER', 'ALICE_EMAIL', 'ALICE_PASSWORD', 'BOB_EMAIL', 'BOB_PASSWORD',
      'PERSONAL_AGENT_URL', 'ACCEPTANCE_ALLOW_HTTP_LOOPBACK', 'PERSONAL_TEST_DATABASE_URL', 'STUDIO_TEST_DATABASE_URL',
    ]) delete env[key];
    Object.assign(env, overrides);
    const child = spawn(process.execPath, [script, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', (data) => { output += data; });
    child.stderr.on('data', (data) => { output += data; });
    child.on('close', (code) => resolve({ code, output }));
  });
}

test('missing configuration and unreachable services fail closed instead of reporting pass', async () => {
  const missing = await runScript([]);
  assert.equal(missing.code, 2);
  assert.match(missing.output, /\[BLOCKED\]/);
  assert.doesNotMatch(missing.output, /ALL PASS|RESULT:/);

  const fixture = await runScript(['--fixture']);
  assert.equal(fixture.code, 2);
  assert.match(fixture.output, /\[BLOCKED\] --fixture requires/);

  const unreachable = await runScript([], {
    STUDIO_URL: 'http://127.0.0.1:1',
    STUDIO_OIDC_ISSUER: 'http://127.0.0.1:1',
    ALICE_EMAIL: 'alice@example.test',
    ALICE_PASSWORD: syntheticPassword,
    BOB_EMAIL: 'bob@example.test',
    BOB_PASSWORD: syntheticPassword,
    ACCEPTANCE_ALLOW_HTTP_LOOPBACK: '1',
  });
  assert.equal(unreachable.code, 2);
  assert.match(unreachable.output, /\[BLOCKED\] Studio OIDC login/);
  assert.doesNotMatch(unreachable.output, /ALL PASS|RESULT:/);
});
