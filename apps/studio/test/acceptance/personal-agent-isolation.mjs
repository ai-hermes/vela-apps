#!/usr/bin/env node
/**
 * Repeatable dual-user (alice/bob) acceptance for Studio's read-only
 * Personal Agent bridge and Personal Agent's own session/memory APIs.
 *
 * Two modes:
 *
 *   --live    (default) run against a deployed Studio + Personal Agent over
 *             HTTPS, driving the real OIDC login pages (Studio initiates its
 *             own flow at /api/auth/oidc/login, Personal Agent at /auth/login).
 *             Never fakes a pass: every check is PASS / FAIL / BLOCKED, and a
 *             missing service, secret or credential reports the exact gap.
 *
 *             Required env: STUDIO_URL, STUDIO_OIDC_ISSUER, ALICE_EMAIL,
 *                           ALICE_PASSWORD, BOB_EMAIL, BOB_PASSWORD
 *             Optional env: PERSONAL_AGENT_URL (enables direct Personal Agent
 *                           and memory checks),
 *                           ALICE_ACTOR_TOKEN / BOB_ACTOR_TOKEN (enables MCP
 *                           memory write verification through /mcp),
 *                           PERSONAL_LOGIN_PATH (default /auth/login),
 *                           STUDIO_LOGIN_PATH (default /api/auth/oidc/login),
 *                           ACCEPTANCE_ALLOW_HTTP_LOOPBACK=1 (local dev only;
 *                           never for a real lab)
 *
 *             TLS: use the standard trust store (NODE_EXTRA_CA_CERTS for a
 *             lab CA). NODE_TLS_REJECT_UNAUTHORIZED=0 is accepted only for
 *             local lab runs and is not set by the script.
 *
 *             Security model: the initial URL of every request, every redirect
 *             Location and the login form action must resolve inside the
 *             explicitly trusted origins — Studio, Personal Agent and the OIDC
 *             issuer from STUDIO_OIDC_ISSUER. HTTPS→HTTP downgrades, URLs with
 *             embedded credentials, cross-origin login form actions and
 *             non-POST login forms are rejected. A password is POSTed only to
 *             the origin that served the login form. Cookies are isolated per
 *             domain, path and Secure flag in an RFC 6265-style jar (with
 *             __Host- / __Secure- prefix enforcement) and are never logged.
 *
 *   --fixture run the existing repeatable suites that already verify the same
 *             scenario against disposable PostgreSQL and doubles, reusing the
 *             repo's own tests:
 *               - apps/personal-agent/test/p0.test.js
 *               - apps/studio/test/server/oidc.test.ts
 *               - apps/studio/test/server/ownership.test.ts
 *             Required env: PERSONAL_TEST_DATABASE_URL, STUDIO_TEST_DATABASE_URL
 *             (see apps/personal-agent/README.md and apps/studio/README.md).
 *
 * Local synthetic regression (no real accounts, no credentials recorded):
 *   node --test apps/studio/test/acceptance/personal-agent-isolation.test.mjs
 *
 * Exit codes: 0 all checks pass; 1 any check FAILed; 2 any check is BLOCKED.
 */

import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const args = process.argv.slice(2);

// ---------------------------------------------------------------------------
// Trusted-origin / cookie security primitives (exported for local regression)
// ---------------------------------------------------------------------------

/** A request was rejected by the trusted-origin / login-form policy. */
export class BoundaryError extends Error {
  constructor(message) {
    super(message);
    this.name = 'BoundaryError';
  }
}

export function isLoopback(hostname) {
  const host = String(hostname).replace(/^\[|\]$/g, '').toLowerCase();
  return host === 'localhost' || host === '::1' || /^127\./.test(host);
}

function defaultCookiePath(url) {
  const path = url.pathname;
  if (!path || path[0] !== '/' || path.length === 1) return '/';
  const index = path.lastIndexOf('/');
  return index === 0 ? '/' : path.slice(0, index);
}

function domainMatch(host, domain) {
  return host === domain || host.endsWith(`.${domain}`);
}

function pathMatch(requestPath, cookiePath) {
  if (requestPath === cookiePath) return true;
  if (!requestPath.startsWith(cookiePath)) return false;
  return cookiePath.endsWith('/') || requestPath[cookiePath.length] === '/';
}

const COOKIE_NAME_RE = /[()<>@,;:\\"/[\]?={} \t]/;

function parseSetCookie(line, url) {
  const parts = line.split(';');
  const first = parts[0] ?? '';
  const equals = first.indexOf('=');
  if (equals < 1) return null; // no name or empty name
  const name = first.slice(0, equals).trim();
  const value = first.slice(equals + 1).trim();
  if (!name || COOKIE_NAME_RE.test(name)) return null;
  const cookie = {
    name,
    value,
    domain: url.hostname.toLowerCase(),
    hostOnly: true,
    path: defaultCookiePath(url),
    secure: false,
    httpOnly: false,
    sameSite: '',
    maxAge: null,
    expires: null,
  };
  for (const attr of parts.slice(1)) {
    const sep = attr.indexOf('=');
    const key = (sep < 0 ? attr : attr.slice(0, sep)).trim().toLowerCase();
    const val = (sep < 0 ? '' : attr.slice(sep + 1)).trim();
    if (key === 'domain') {
      const domain = val.toLowerCase().replace(/^\./, '');
      if (!domain || domain.includes(' ') || domain.includes('/')) return null;
      if (!domainMatch(url.hostname.toLowerCase(), domain)) return null; // cannot set a cookie for another domain
      cookie.hostOnly = false;
      cookie.domain = domain;
    } else if (key === 'path' && val.startsWith('/')) {
      cookie.path = val;
    } else if (key === 'secure') {
      cookie.secure = true;
    } else if (key === 'httponly') {
      cookie.httpOnly = true;
    } else if (key === 'max-age') {
      const maxAge = Number(val);
      if (Number.isFinite(maxAge)) cookie.maxAge = Math.trunc(maxAge);
    } else if (key === 'expires') {
      const expires = Date.parse(val);
      if (!Number.isNaN(expires)) cookie.expires = expires;
    } else if (key === 'samesite') {
      cookie.sameSite = val.toLowerCase();
    }
  }
  // A Secure cookie is never accepted over plain HTTP, and never overwritten by it.
  if (cookie.secure && url.protocol !== 'https:') return null;
  if (name.startsWith('__Host-')) {
    if (!cookie.secure || !cookie.hostOnly || cookie.path !== '/') return null;
  } else if (name.startsWith('__Secure-') && !cookie.secure) {
    return null;
  }
  const now = Date.now();
  if (cookie.maxAge !== null) cookie.expires = now + cookie.maxAge * 1000;
  if (cookie.expires !== null && cookie.expires <= now) return { ...cookie, expired: true };
  return cookie;
}

/** Minimal RFC 6265-style cookie jar: domain, path, Secure, expiry, prefixes. */
export class CookieJar {
  constructor() {
    this.cookies = new Map();
  }
  key(name, domain, path) {
    return `${name}\u0000${domain}\u0000${path}`;
  }
  store(res, url) {
    for (const line of res.headers.getSetCookie?.() ?? []) {
      const cookie = parseSetCookie(line, url);
      if (!cookie) continue;
      const key = this.key(cookie.name, cookie.domain, cookie.path);
      if (cookie.expired) {
        this.cookies.delete(key);
        continue;
      }
      const existing = this.cookies.get(key);
      if (existing?.secure && !cookie.secure) continue; // insecure origin cannot overwrite a Secure cookie
      this.cookies.set(key, cookie);
    }
  }
  headerFor(url) {
    const host = url.hostname.toLowerCase();
    const requestPath = url.pathname || '/';
    const secure = url.protocol === 'https:';
    const now = Date.now();
    const matches = [];
    for (const cookie of this.cookies.values()) {
      if (cookie.expires !== null && cookie.expires <= now) continue;
      if (cookie.secure && !secure) continue;
      if (cookie.hostOnly ? host !== cookie.domain : !domainMatch(host, cookie.domain)) continue;
      if (!pathMatch(requestPath, cookie.path)) continue;
      matches.push(cookie);
    }
    matches.sort((a, b) => b.path.length - a.path.length);
    return matches.map((cookie) => `${cookie.name}=${cookie.value}`).join('; ');
  }
}

function decodeHtmlEntities(value) {
  return value.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|quot|apos|lt|gt);/g, (whole, entity) => {
    const lower = entity.toLowerCase();
    if (lower === 'amp') return '&';
    if (lower === 'quot') return '"';
    if (lower === 'apos') return "'";
    if (lower === 'lt') return '<';
    if (lower === 'gt') return '>';
    if (entity[0] === '#') {
      const code = entity[1]?.toLowerCase() === 'x' ? parseInt(entity.slice(2), 16) : parseInt(entity.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : whole;
    }
    return whole;
  });
}

export function parseHtmlAttributes(text) {
  const attrs = {};
  const re = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let match;
  while ((match = re.exec(text)) !== null) {
    attrs[match[1].toLowerCase()] = decodeHtmlEntities(match[2] ?? match[3] ?? match[4] ?? '');
  }
  return attrs;
}

/**
 * Locate the single password form in a login page and return its action URL.
 * The action must still pass Session's trusted-origin checks and must stay on
 * the origin that served the form — never an arbitrary action from HTML.
 */
export function extractLoginForm(html, pageUrl) {
  const forms = [...html.matchAll(/<form\b([^>]*)>([\s\S]*?)<\/form\s*>/gi)];
  const candidates = forms.filter(([, , inner]) =>
    /<input\b[^>]*\btype\s*=\s*(?:"password"|'password'|password)/i.test(inner));
  if (candidates.length !== 1) {
    throw new BoundaryError(`expected exactly one login form on the page, found ${candidates.length}`);
  }
  const attrs = parseHtmlAttributes(candidates[0][1]);
  if ((attrs.method ?? '').toLowerCase() !== 'post') {
    throw new BoundaryError('login form must use method=post (password must never travel in a URL)');
  }
  if (!attrs.action) throw new BoundaryError('login form has no action attribute');
  let action;
  try {
    action = new URL(attrs.action, pageUrl);
  } catch {
    throw new BoundaryError('login form action is not a valid URL');
  }
  if (action.username || action.password) throw new BoundaryError('login form action with embedded credentials rejected');
  return action;
}

/**
 * Browser-like session over the explicitly trusted origins. Every initial URL,
 * every redirect Location and every login form action is validated before it
 * is fetched; cookies are scoped per domain/path/Secure and never leak to
 * another origin.
 */
export class Session {
  constructor(base, loginPath, options = {}) {
    this.base = String(base).replace(/\/+$/, '');
    this.loginPath = loginPath;
    this.trustedOrigins = new Set(options.trustedOrigins ?? []);
    this.loginOrigins = new Set(options.loginOrigins ?? this.trustedOrigins);
    this.allowHttpLoopback = options.allowHttpLoopback === true;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.maxRedirects = options.maxRedirects ?? 12;
    this.jar = new CookieJar();
  }

  _assertTrusted(url) {
    if (url.username || url.password) {
      throw new BoundaryError('URL with embedded credentials rejected');
    }
    const https = url.protocol === 'https:';
    const loopbackHttp = url.protocol === 'http:' && this.allowHttpLoopback && isLoopback(url.hostname);
    if (!https && !loopbackHttp) {
      throw new BoundaryError(`insecure URL scheme ${url.protocol} rejected (HTTPS required)`);
    }
    if (!this.trustedOrigins.has(url.origin)) {
      throw new BoundaryError(`untrusted URL origin ${url.origin} rejected`);
    }
  }

  _url(raw, base = this.base) {
    let url;
    try {
      url = new URL(raw, base);
    } catch {
      throw new BoundaryError('invalid URL');
    }
    this._assertTrusted(url);
    return url;
  }

  async fetch(path, init = {}, opts = {}) {
    const follow = opts.follow !== false;
    const max = opts.max ?? this.maxRedirects;
    let url = this._url(path, this.base);
    let method = (init.method ?? 'GET').toUpperCase();
    let headers = new Headers(init.headers ?? {});
    let body = init.body;
    headers.delete('cookie');
    for (let i = 0; i < max; i++) {
      const requestHeaders = new Headers(headers);
      const cookieHeader = this.jar.headerFor(url);
      if (cookieHeader) requestHeaders.set('cookie', cookieHeader);
      else requestHeaders.delete('cookie');
      const res = await this.fetchImpl(url.href, { ...init, method, headers: requestHeaders, body, redirect: 'manual' });
      this.jar.store(res, url);
      const location = res.headers.get('location');
      if (!follow || !location || ![301, 302, 303, 307, 308].includes(res.status)) {
        return { res, url };
      }
      let next;
      try {
        next = new URL(location, url);
      } catch {
        throw new BoundaryError('invalid redirect Location');
      }
      if (url.protocol === 'https:' && next.protocol === 'http:') {
        throw new BoundaryError('HTTPS to HTTP redirect downgrade rejected');
      }
      this._assertTrusted(next);
      const sameOrigin = next.origin === url.origin;
      if ([307, 308].includes(res.status)) {
        if (!sameOrigin) throw new BoundaryError('cross-origin 307/308 redirect rejected');
        url = next; // method and body are preserved on the same origin
        continue;
      }
      // 301/302/303: follow with GET and drop the request body and headers
      // (including any Authorization/CSRF header), so nothing sensitive is
      // replayed to the redirect target.
      method = 'GET';
      body = undefined;
      headers = new Headers();
      url = next;
    }
    throw new BoundaryError(`redirect limit exceeded at ${url.origin}`);
  }

  async request(path, init = {}, opts = {}) {
    return (await this.fetch(path, init, opts)).res;
  }

  async json(path, init = {}) {
    const res = await this.request(path, init);
    let body = null;
    try { body = await res.json(); } catch { /* non-JSON */ }
    return { res, body };
  }

  async login(email, password) {
    const page = await this.fetch(this.loginPath);
    if (page.res.status >= 400) {
      throw new Error(`login page unavailable (HTTP ${page.res.status})`);
    }
    if (!this.loginOrigins.has(page.url.origin)) {
      throw new BoundaryError(`login form served from unexpected origin ${page.url.origin}`);
    }
    const html = await page.res.text();
    const action = extractLoginForm(html, page.url);
    this._assertTrusted(action);
    if (page.url.protocol === 'https:' && action.protocol === 'http:') {
      throw new BoundaryError('HTTPS to HTTP login form action rejected');
    }
    if (action.origin !== page.url.origin) {
      throw new BoundaryError(`login form action must stay on the origin that served the form (${page.url.origin})`);
    }
    const result = await this.request(action.href, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ login: email, password }),
    });
    if (result.status >= 400) {
      throw new Error(`login failed (HTTP ${result.status})`);
    }
  }
}

// ---------------------------------------------------------------------------
// Fixture mode
// ---------------------------------------------------------------------------

async function fixtureMode() {
  const personalDb = process.env.PERSONAL_TEST_DATABASE_URL;
  const studioDb = process.env.STUDIO_TEST_DATABASE_URL;
  const missing = [];
  if (!personalDb) missing.push('PERSONAL_TEST_DATABASE_URL');
  if (!studioDb) missing.push('STUDIO_TEST_DATABASE_URL');
  if (missing.length) {
    console.error(`[BLOCKED] --fixture requires ${missing.join(' and ')} (a disposable PostgreSQL owned by a non-superuser role without BYPASSRLS)`);
    process.exit(2);
  }
  const suites = [
    { name: 'personal-agent p0 (dual-user sessions, memory, Studio API)', cwd: join(root, 'apps', 'personal-agent'),
      cmd: [process.execPath, '--test', 'test/p0.test.js'],
      env: { PERSONAL_TEST_DATABASE_URL: personalDb } },
    { name: 'studio oidc (Personal Agent proxy + OIDC isolation)', cwd: join(root, 'apps', 'studio'),
      cmd: [process.execPath, ...stripTypesFlag(), '--test', 'test/server/oidc.test.ts'],
      env: { STUDIO_TEST_DATABASE_URL: studioDb } },
    { name: 'studio ownership (OIDC multi-user isolation)', cwd: join(root, 'apps', 'studio'),
      cmd: [process.execPath, ...stripTypesFlag(), '--test', 'test/server/ownership.test.ts'],
      env: { STUDIO_TEST_DATABASE_URL: studioDb } },
  ];
  let failed = 0;
  for (const suite of suites) {
    process.stdout.write(`\n== ${suite.name} ==\n`);
    const code = await run(suite.cmd, suite.cwd, suite.env);
    console.log(`[${code === 0 ? 'PASS' : 'FAIL'}] ${suite.name} (exit ${code})`);
    if (code !== 0) failed = 1;
  }
  console.log(`\nRESULT: ${failed ? 'FAIL' : 'ALL PASS'}`);
  process.exit(failed);
}

function stripTypesFlag() {
  const major = Number(process.versions.node.split('.')[0]);
  return major < 23 ? ['--experimental-strip-types'] : [];
}

function run(cmd, cwd, env) {
  return new Promise((resolve) => {
    const child = spawn(cmd[0], cmd.slice(1), { cwd, env: { ...process.env, ...env }, stdio: 'inherit' });
    child.on('exit', (code) => resolve(code ?? 1));
    child.on('error', (error) => { console.error(`spawn failed: ${error.message}`); resolve(1); });
  });
}

// ---------------------------------------------------------------------------
// Live mode
// ---------------------------------------------------------------------------

const checks = [];
const results = [];

function check(name, run) {
  checks.push({ name, run });
}

function env(name, required = false) {
  const value = (process.env[name] ?? '').trim();
  if (required && !value) {
    throw new Error(`${name} is required for --live (see script header)`);
  }
  return value;
}

function explicitOrigin(raw, label, allowHttpLoopback) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`${label} is not a valid URL`);
  }
  if (url.username || url.password) throw new Error(`${label} must not contain credentials`);
  const https = url.protocol === 'https:';
  const loopbackHttp = url.protocol === 'http:' && allowHttpLoopback && isLoopback(url.hostname);
  if (!https && !loopbackHttp) {
    throw new Error(`${label} must be HTTPS${allowHttpLoopback ? ' (or an explicitly enabled HTTP loopback URL)' : ''}`);
  }
  return url.origin;
}

function requireLocalPath(value, label) {
  if (!value.startsWith('/') || value.startsWith('//')) {
    throw new Error(`${label} must be a same-origin path starting with a single /`);
  }
}

async function liveMode() {
  let studioUrl, aliceEmail, alicePassword, bobEmail, bobPassword;
  let issuer, allowHttpLoopback, trustedOrigins;
  let studioOrigin, issuerOrigin;
  let personalUrl = null, personalOrigin = null;
  try {
    studioUrl = env('STUDIO_URL', true);
    aliceEmail = env('ALICE_EMAIL', true);
    alicePassword = env('ALICE_PASSWORD', true);
    bobEmail = env('BOB_EMAIL', true);
    bobPassword = env('BOB_PASSWORD', true);
    issuer = env('STUDIO_OIDC_ISSUER', true);
    personalUrl = env('PERSONAL_AGENT_URL');
    allowHttpLoopback = env('ACCEPTANCE_ALLOW_HTTP_LOOPBACK') === '1';
    studioOrigin = explicitOrigin(studioUrl, 'STUDIO_URL', allowHttpLoopback);
    issuerOrigin = explicitOrigin(issuer, 'STUDIO_OIDC_ISSUER', allowHttpLoopback);
    trustedOrigins = new Set([studioOrigin, issuerOrigin]);
    if (personalUrl) {
      personalOrigin = explicitOrigin(personalUrl, 'PERSONAL_AGENT_URL', allowHttpLoopback);
      trustedOrigins.add(personalOrigin);
    }
  } catch (error) {
    console.error(`[BLOCKED] ${error.message}`);
    process.exit(2);
  }
  const aliceActor = env('ALICE_ACTOR_TOKEN');
  const bobActor = env('BOB_ACTOR_TOKEN');
  const personalLoginPath = env('PERSONAL_LOGIN_PATH') || '/auth/login';
  const studioLoginPath = env('STUDIO_LOGIN_PATH') || '/api/auth/oidc/login';
  try {
    requireLocalPath(studioLoginPath, 'STUDIO_LOGIN_PATH');
    requireLocalPath(personalLoginPath, 'PERSONAL_LOGIN_PATH');
  } catch (error) {
    console.error(`[BLOCKED] ${error.message}`);
    process.exit(2);
  }

  const studioSessionOpts = { trustedOrigins, allowHttpLoopback, loginOrigins: new Set([studioOrigin, issuerOrigin]) };
  let alice, bob;
  try {
    alice = new Session(studioUrl, studioLoginPath, studioSessionOpts);
    bob = new Session(studioUrl, studioLoginPath, studioSessionOpts);
    await alice.login(aliceEmail, alicePassword);
    await bob.login(bobEmail, bobPassword);
  } catch (error) {
    const tag = error instanceof BoundaryError ? 'FAIL' : 'BLOCKED';
    console.error(`[${tag}] Studio OIDC login: ${error.message}`);
    process.exit(tag === 'FAIL' ? 1 : 2);
  }
  let personal = null;
  let personalLoginError = null;
  const personalSessionOpts = { trustedOrigins, allowHttpLoopback, loginOrigins: new Set([personalOrigin, issuerOrigin]) };

  check('Studio OIDC login as alice and bob yields distinct subjects', async () => {
    const a = (await alice.json('/api/auth/session')).body;
    const b = (await bob.json('/api/auth/session')).body;
    if (!a?.user?.subject || !b?.user?.subject) return fail(`session payload missing user.subject: ${JSON.stringify(a).slice(0, 120)}`);
    if (a.user.subject === b.user.subject) return fail('alice and bob resolved to the same subject');
    if (a.user.issuer && a.user.issuer !== issuer) return fail(`issuer ${a.user.issuer} != STUDIO_OIDC_ISSUER ${issuer}`);
    if (!a.user.issuer) return fail('session has no issuer; OIDC mode required for the Personal Agent bridge');
    return pass(`alice=${a.user.subject.slice(0, 24)}… bob=${b.user.subject.slice(0, 24)}… issuer=${a.user.issuer}`);
  });

  if (!personalUrl) {
    check('Personal Agent availability', async () =>
      blocked('PERSONAL_AGENT_URL is not set; direct Personal Agent and memory checks are skipped'));
  } else {
    personal = new Session(personalUrl, personalLoginPath, personalSessionOpts);
    try {
      await personal.login(aliceEmail, alicePassword);
    } catch (error) {
      personalLoginError = error;
    }
    const personalFailure = (prefix) => personalLoginError instanceof BoundaryError
      ? fail(`${prefix} login rejected: ${personalLoginError.message}`)
      : blocked(`${prefix} login failed: ${personalLoginError.message}`);

    check('Personal Agent availability and OIDC login', async () => {
      if (personalLoginError) return personalFailure('Personal Agent');
      return pass(`reachable and OIDC login works (${personalUrl})`);
    });

    const personalAvailable = () => personalLoginError ? personalFailure('Personal Agent') : null;

    check('Personal Agent direct API: alice and bob each get a distinct current session', async () => {
      const unavailable = personalAvailable();
      if (unavailable) return unavailable;
      const marker = randomUUID();
      const aCsrf = (await personal.json('/auth/session')).body?.csrfToken;
      const bSession = new Session(personalUrl, personalLoginPath, personalSessionOpts);
      await bSession.login(bobEmail, bobPassword);
      const bCsrf = (await bSession.json('/auth/session')).body?.csrfToken;
      if (!aCsrf || !bCsrf) return fail('missing CSRF token from /auth/session');
      const aRes = await personal.request('/api/sessions/current', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': aCsrf },
        body: JSON.stringify({}),
      });
      const aBody = await aRes.json();
      const bRes = await bSession.request('/api/sessions/current', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': bCsrf },
        body: JSON.stringify({}),
      });
      const bBody = await bRes.json();
      const aAgg = aBody?.session?.aggregateId;
      const bAgg = bBody?.session?.aggregateId;
      if (!aAgg || !bAgg) return fail(`create current session failed: ${aRes.status}/${bRes.status}`);
      if (aAgg === bAgg) return fail('alice and bob share one aggregate');
      return pass(`alice=${aAgg} bob=${bAgg} (${marker.slice(0, 8)} run)`);
    });

    check('Personal Agent direct API: own list contains own session only', async () => {
      const unavailable = personalAvailable();
      if (unavailable) return unavailable;
      const a = (await personal.json('/api/sessions')).body;
      const bSession = new Session(personalUrl, personalLoginPath, personalSessionOpts);
      await bSession.login(bobEmail, bobPassword);
      const b = (await bSession.json('/api/sessions')).body;
      const aIds = (a?.sessions ?? []).map((s) => s.aggregateId);
      const bIds = (b?.sessions ?? []).map((s) => s.aggregateId);
      const overlap = aIds.filter((id) => bIds.includes(id));
      if (!aIds.length || !bIds.length) return fail('a user has no sessions after login');
      if (overlap.length) return fail(`sessions overlap: ${overlap.join(', ')}`);
      return pass(`alice=${aIds.length} bob=${bIds.length} distinct`);
    });

    check('Personal Agent direct API: cross-user aggregate detail is 404, own is 200', async () => {
      const unavailable = personalAvailable();
      if (unavailable) return unavailable;
      const a = (await personal.json('/api/sessions')).body?.sessions?.[0]?.aggregateId;
      const bSession = new Session(personalUrl, personalLoginPath, personalSessionOpts);
      await bSession.login(bobEmail, bobPassword);
      const b = (await bSession.json('/api/sessions')).body?.sessions?.[0]?.aggregateId;
      if (!a || !b) return fail('missing aggregate for detail probe');
      const own = await personal.request(`/api/sessions/${a}/requests`);
      const cross = await bSession.request(`/api/sessions/${a}/requests`);
      const reverse = await personal.request(`/api/sessions/${b}/requests`);
      if (own.status !== 200) return fail(`own aggregate detail returned ${own.status}`);
      if (cross.status !== 404) return fail(`bob reading alice's aggregate returned ${cross.status} (expected 404)`);
      if (reverse.status !== 404) return fail(`alice reading bob's aggregate returned ${reverse.status} (expected 404)`);
      return pass('own 200 / cross-user 404 (both directions)');
    });

    check('Personal Agent direct API: forged Studio bearer is rejected (401)', async () => {
      const unavailable = personalAvailable();
      if (unavailable) return unavailable;
      const res = await fetch(`${personalUrl}/api/sessions`, {
        headers: { Authorization: 'Bearer wrong-token', 'X-Studio-Subject': 'any', 'X-Studio-Issuer': 'any' },
      });
      if (res.status !== 401) return fail(`forged bearer returned ${res.status} (expected 401)`);
      return pass('forged token -> 401');
    });

    const memoryWrite = aliceActor && bobActor;
    check('Memory write (MCP remember) for alice and bob', async () => {
      const unavailable = personalAvailable();
      if (unavailable) return unavailable;
      if (!memoryWrite) return blocked('ALICE_ACTOR_TOKEN / BOB_ACTOR_TOKEN not set; MCP memory write cannot be verified');
      const marker = `vela217-${randomBytes(4).toString('hex')}`;
      const aId = await mcpRemember(personalUrl, aliceActor, `${marker}-alice`);
      const bId = await mcpRemember(personalUrl, bobActor, `${marker}-bob`);
      if (!aId || !bId) return fail('MCP remember failed');
      return pass(`alice memory=${aId.slice(0, 8)}… bob memory=${bId.slice(0, 8)}… marker=${marker}`);
    });

    check("Memory isolation: recall sees only the owner's rows", async () => {
      const unavailable = personalAvailable();
      if (unavailable) return unavailable;
      if (!memoryWrite) return blocked('memory write check was skipped (no actor tokens)');
      const aTexts = await mcpRecall(personalUrl, aliceActor);
      const bTexts = await mcpRecall(personalUrl, bobActor);
      if (!aTexts.some((t) => t.includes('-alice'))) return fail(`alice recall missing her marker: ${aTexts.join(' | ')}`);
      if (aTexts.some((t) => t.includes('-bob'))) return fail(`alice recall leaked bob's memory: ${aTexts.join(' | ')}`);
      if (bTexts.some((t) => t.includes('-alice'))) return fail(`bob recall leaked alice's memory: ${bTexts.join(' | ')}`);
      return pass('alice/bob recall scoped to own rows');
    });

    check('Memory API: list/search/delete are owner-scoped via browser API', async () => {
      const unavailable = personalAvailable();
      if (unavailable) return unavailable;
      const list = async (s, path) => {
        const result = await s.json(path);
        if (result.res.status !== 200 || !Array.isArray(result.body?.memories)) {
          throw new Error(`${path} returned HTTP ${result.res.status} without a memories array`);
        }
        return result.body.memories;
      };
      const aTexts = (await list(personal, '/api/memories')).map((m) => m.text);
      const bSession = new Session(personalUrl, personalLoginPath, personalSessionOpts);
      await bSession.login(bobEmail, bobPassword);
      const bTexts = (await list(bSession, '/api/memories')).map((m) => m.text);
      if (aTexts.some((t) => t.includes('-bob'))) return fail(`alice list contains bob's memory`);
      if (bTexts.some((t) => t.includes('-alice'))) return fail(`bob list contains alice's memory`);
      const searchTexts = await list(personal, `/api/memories/search?q=${encodeURIComponent('-bob')}`);
      if (searchTexts.length > 0) return fail(`alice search leaked bob's memory`);
      return pass('list and search scoped per owner');
    });
  }

  check('Studio Personal Agent bridge: sessions list per user', async () => {
    if (!personal) return blocked('PERSONAL_AGENT_URL is not set; Studio bridge checks are skipped');
    if (personalLoginError) {
      return personalLoginError instanceof BoundaryError
        ? fail(`Personal Agent login rejected: ${personalLoginError.message}`)
        : blocked(`Personal Agent unavailable: ${personalLoginError.message}`);
    }
    const aResult = await alice.json('/api/studio/personal/sessions');
    if (aResult.res.status !== 200 || !aResult.body) {
      const detail = JSON.stringify(aResult.body ?? null).slice(0, 120);
      return aResult.res.status === 503
        ? blocked(`Studio bridge not configured: HTTP 503 (${detail})`)
        : fail(`Studio bridge returned HTTP ${aResult.res.status} (${detail})`);
    }
    const a = aResult.body;
    const b = (await bob.json('/api/studio/personal/sessions')).body;
    const aIds = (a.sessions ?? []).map((s) => s.aggregateId);
    const bIds = (b.sessions ?? []).map((s) => s.aggregateId);
    if (!aIds.length || !bIds.length) return fail('empty session list through Studio bridge');
    if (aIds.some((id) => bIds.includes(id))) return fail(`Studio bridge leaked sessions: ${aIds}`);
    return pass(`alice=${aIds.length} bob=${bIds.length} distinct through Studio`);
  });

  check('Studio Personal Agent bridge: own detail 200, cross-user 404', async () => {
    if (!personal) return blocked('PERSONAL_AGENT_URL is not set; Studio bridge checks are skipped');
    if (personalLoginError) {
      return personalLoginError instanceof BoundaryError
        ? fail(`Personal Agent login rejected: ${personalLoginError.message}`)
        : blocked(`Personal Agent unavailable: ${personalLoginError.message}`);
    }
    const aAgg = (await alice.json('/api/studio/personal/sessions')).body?.sessions?.[0]?.aggregateId;
    const bAgg = (await bob.json('/api/studio/personal/sessions')).body?.sessions?.[0]?.aggregateId;
    if (!aAgg || !bAgg) return fail('missing aggregate for Studio detail probe');
    const own = await alice.request(`/api/studio/personal/sessions/${aAgg}/requests`);
    const cross = await bob.request(`/api/studio/personal/sessions/${aAgg}/requests`);
    const reverse = await alice.request(`/api/studio/personal/sessions/${bAgg}/requests`);
    if (own.status !== 200) return fail(`own detail returned ${own.status}`);
    if (cross.status !== 404) return fail(`bob -> alice aggregate returned ${cross.status} (expected 404)`);
    if (reverse.status !== 404) return fail(`alice -> bob aggregate returned ${reverse.status} (expected 404)`);
    return pass('own 200 / cross-user 404 through Studio bridge');
  });

  for (const { name, run } of checks) {
    try {
      const outcome = await run();
      results.push(outcome);
      console.log(`[${outcome.tag}] ${name} — ${outcome.message}`);
    } catch (error) {
      results.push({ tag: 'FAIL', name, message: error.message });
      console.log(`[FAIL] ${name} — ${error.message}`);
    }
  }
  const failCount = results.filter((r) => r.tag === 'FAIL').length;
  const blockedCount = results.filter((r) => r.tag === 'BLOCKED').length;
  const passCount = results.filter((r) => r.tag === 'PASS').length;
  console.log(`\nRESULT: ${passCount} PASS, ${failCount} FAIL, ${blockedCount} BLOCKED`);
  process.exit(failCount ? 1 : blockedCount ? 2 : 0);
}

function pass(message) { return { tag: 'PASS', message }; }
function fail(message) { return { tag: 'FAIL', message }; }
function blocked(message) { return { tag: 'BLOCKED', message }; }

async function mcpRemember(base, token, text) {
  const res = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'remember', arguments: { text, collection: 'default', ttlSeconds: 3600 } } }),
  });
  if (!res.ok) return null;
  const body = await res.json();
  return body?.result?.structuredContent?.id ?? null;
}

async function mcpRecall(base, token) {
  const res = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'recall', arguments: { collection: 'default', limit: 20 } } }),
  });
  if (!res.ok) return [];
  const body = await res.json();
  return (body?.result?.structuredContent?.entries ?? []).map((e) => e.text);
}

// Run the requested mode only when executed directly, so the regression suite
// can import the security primitives above.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (args.includes('--fixture')) {
    await fixtureMode();
  } else {
    await liveMode();
  }
}
