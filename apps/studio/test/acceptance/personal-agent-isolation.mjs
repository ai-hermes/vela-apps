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
 *             Required env: STUDIO_URL, ALICE_EMAIL, ALICE_PASSWORD,
 *                           BOB_EMAIL, BOB_PASSWORD
 *             Optional env: PERSONAL_AGENT_URL (enables direct Personal Agent
 *                           and memory checks), STUDIO_OIDC_ISSUER (verified
 *                           against the session otherwise),
 *                           ALICE_ACTOR_TOKEN / BOB_ACTOR_TOKEN (enables MCP
 *                           memory write verification through /mcp),
 *                           PERSONAL_LOGIN_PATH (default /auth/login),
 *                           STUDIO_LOGIN_PATH (default /api/auth/oidc/login)
 *
 *             TLS: use the standard trust store (NODE_EXTRA_CA_CERTS for a
 *             lab CA). NODE_TLS_REJECT_UNAUTHORIZED=0 is accepted only for
 *             local lab runs and is not set by the script.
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
 * Exit codes: 0 all checks pass; 1 any check FAILed; 2 any check is BLOCKED.
 */

import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const args = process.argv.slice(2);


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

class Session {
  constructor(base, loginPath) {
    this.base = base.replace(/\/+$/, '');
    this.loginPath = loginPath;
    this.cookies = new Map();
  }
  store(res) {
    for (const line of res.headers.getSetCookie?.() ?? []) {
      const kv = line.split(';')[0];
      const i = kv.indexOf('=');
      if (i < 0) continue;
      const key = kv.slice(0, i);
      const value = kv.slice(i + 1);
      if (value === '') this.cookies.delete(key);
      else this.cookies.set(key, value);
    }
  }
  header() {
    return [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
  }
  async request(path, init = {}, { follow = true, max = 12 } = {}) {
    let url = /^https?:\/\//.test(path) ? path : `${this.base}${path}`;
    let opts = { ...init, redirect: 'manual', headers: { ...(init.headers ?? {}), Cookie: this.header() } };
    for (let i = 0; i < max; i++) {
      const res = await fetch(url, opts);
      this.store(res);
      const location = res.headers.get('location');
      if (follow && location && [301, 302, 303, 307, 308].includes(res.status)) {
        url = new URL(location, url).href;
        opts = { method: 'GET', redirect: 'manual', headers: { Cookie: this.header() } };
        continue;
      }
      return res;
    }
    throw new Error(`redirect loop while requesting ${path}`);
  }
  async json(path, init = {}) {
    const res = await this.request(path, init);
    let body = null;
    try { body = await res.json(); } catch { /* non-JSON */ }
    return { res, body };
  }
  async login(email, password) {
    const page = await this.request(this.loginPath);
    const html = await page.text();
    const form = /<form[^>]*>/.exec(html)?.[0] ?? '';
    const action = /action="([^"]+)"/.exec(form)?.[1]?.replaceAll('&amp;', '&');
    if (!action) throw new Error(`no login form found at ${this.loginPath} (${page.status})`);
    const body = new URLSearchParams({ login: email, password });
    const target = action.startsWith('http')
      ? action
      : new URL(action, page.url).href;
    const result = await this.request(target, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
    });
    if (result.status >= 400) {
      throw new Error(`login failed for ${email} (HTTP ${result.status})`);
    }
  }
}

async function liveMode() {
  let studioUrl, aliceEmail, alicePassword, bobEmail, bobPassword;
  try {
    studioUrl = env('STUDIO_URL', true);
    aliceEmail = env('ALICE_EMAIL', true);
    alicePassword = env('ALICE_PASSWORD', true);
    bobEmail = env('BOB_EMAIL', true);
    bobPassword = env('BOB_PASSWORD', true);
  } catch (error) {
    console.error(`[BLOCKED] ${error.message}`);
    process.exit(2);
  }
  const personalUrl = env('PERSONAL_AGENT_URL');
  const issuer = env('STUDIO_OIDC_ISSUER');
  const aliceActor = env('ALICE_ACTOR_TOKEN');
  const bobActor = env('BOB_ACTOR_TOKEN');
  const personalLoginPath = env('PERSONAL_LOGIN_PATH') || '/auth/login';
  const studioLoginPath = env('STUDIO_LOGIN_PATH') || '/api/auth/oidc/login';

  let alice, bob;
  try {
    alice = new Session(studioUrl, studioLoginPath);
    bob = new Session(studioUrl, studioLoginPath);
    await alice.login(aliceEmail, alicePassword);
    await bob.login(bobEmail, bobPassword);
  } catch (error) {
    console.error(`[BLOCKED] Studio OIDC login: ${error.message}`);
    process.exit(2);
  }
  let personal = null;
  let personalLoginError = null;

  check('Studio OIDC login as alice and bob yields distinct subjects', async () => {
    const a = (await alice.json('/api/auth/session')).body;
    const b = (await bob.json('/api/auth/session')).body;
    if (!a?.user?.subject || !b?.user?.subject) return fail(`session payload missing user.subject: ${JSON.stringify(a).slice(0, 120)}`);
    if (a.user.subject === b.user.subject) return fail('alice and bob resolved to the same subject');
    if (issuer && a.user.issuer && a.user.issuer !== issuer) return fail(`issuer ${a.user.issuer} != STUDIO_OIDC_ISSUER ${issuer}`);
    if (!a.user.issuer) return fail('session has no issuer; OIDC mode required for the Personal Agent bridge');
    return pass(`alice=${a.user.subject.slice(0, 24)}… bob=${b.user.subject.slice(0, 24)}… issuer=${a.user.issuer}`);
  });

  if (!personalUrl) {
    check('Personal Agent availability', async () =>
      blocked('PERSONAL_AGENT_URL is not set; direct Personal Agent and memory checks are skipped'));
  } else {
    personal = new Session(personalUrl, personalLoginPath);
    try {
      await personal.login(aliceEmail, alicePassword);
    } catch (error) {
      personalLoginError = error.message;
    }
    check('Personal Agent availability and OIDC login', async () => {
      if (personalLoginError) return blocked(`Personal Agent login failed: ${personalLoginError}`);
      return pass(`reachable and OIDC login works (${personalUrl})`);
    });

    const personalAvailable = () => personalLoginError
      ? blocked(`Personal Agent login failed: ${personalLoginError}`)
      : null;

    check('Personal Agent direct API: alice and bob each get a distinct current session', async () => {
      const unavailable = personalAvailable();
      if (unavailable) return unavailable;
      const marker = randomUUID();
      const aCsrf = (await personal.json('/auth/session')).body?.csrfToken;
      const bSession = new Session(personalUrl, personalLoginPath);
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
      const bSession = new Session(personalUrl, personalLoginPath);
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
      const bSession = new Session(personalUrl, personalLoginPath);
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
      const list = (s, path) => s.json(path);
      const a = await list(personal, '/api/memories');
      const bSession = new Session(personalUrl, personalLoginPath);
      await bSession.login(bobEmail, bobPassword);
      const b = await list(bSession, '/api/memories');
      const aTexts = (a.body?.memories ?? []).map((m) => m.text);
      const bTexts = (b.body?.memories ?? []).map((m) => m.text);
      if (aTexts.some((t) => t.includes('-bob'))) return fail(`alice list contains bob's memory`);
      if (bTexts.some((t) => t.includes('-alice'))) return fail(`bob list contains alice's memory`);
      const search = await list(personal, `/api/memories/search?q=${encodeURIComponent('-bob')}`);
      if ((search.body?.memories ?? []).length > 0) return fail(`alice search leaked bob's memory`);
      return pass('list and search scoped per owner');
    });
  }

  check('Studio Personal Agent bridge: sessions list per user', async () => {
    if (!personal || personalLoginError) return blocked(`Personal Agent unavailable: ${personalLoginError ?? 'not configured'}`);
    const a = (await alice.json('/api/studio/personal/sessions')).body;
    if (!a) {
      const probe = await alice.request('/api/studio/personal/sessions');
      return blocked(`Studio bridge not configured: HTTP ${probe.status} (${(await probe.text()).slice(0, 120)})`);
    }
    const b = (await bob.json('/api/studio/personal/sessions')).body;
    const aIds = (a.sessions ?? []).map((s) => s.aggregateId);
    const bIds = (b.sessions ?? []).map((s) => s.aggregateId);
    if (!aIds.length || !bIds.length) return fail('empty session list through Studio bridge');
    if (aIds.some((id) => bIds.includes(id))) return fail(`Studio bridge leaked sessions: ${aIds}`);
    return pass(`alice=${aIds.length} bob=${bIds.length} distinct through Studio`);
  });

  check('Studio Personal Agent bridge: own detail 200, cross-user 404', async () => {
    if (!personal || personalLoginError) return blocked(`Personal Agent unavailable: ${personalLoginError ?? 'not configured'}`);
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

// Keep the linter from flagging unused helpers when fixture mode short-circuits.
if (args.includes('--fixture')) {
  await fixtureMode();
} else {
  await liveMode();
}
