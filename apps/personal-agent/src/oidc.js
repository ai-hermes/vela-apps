import { timingSafeEqual } from 'node:crypto';
import * as oidc from 'openid-client';
import { hash, HttpError, json, token } from './http.js';
import { transaction } from './store.js';

export function createOidc(pool, options) {
  const { publicUrl, issuer, issuerId, clientId, clientSecret, allowLoopback } = options;
  const secure = publicUrl.protocol === 'https:';
  const prefix = secure ? '__Host-' : '';
  const flowCookie = `${prefix}personal_agent_login`;
  const sessionCookie = `${prefix}personal_agent_session`;
  const callback = new URL('/auth/callback', publicUrl);
  let discovery;
  function config() {
    const execute = allowLoopback ? [oidc.allowInsecureRequests, oidc.enableNonRepudiationChecks] : [oidc.enableNonRepudiationChecks];
    discovery ??= oidc.discovery(issuer, clientId, clientSecret, undefined, { execute, timeout: 5 })
      .catch(() => {
        discovery = undefined;
        throw new HttpError(503, 'OIDC discovery unavailable');
      });
    return discovery;
  }

  function cookie(req, name) {
    return req.headers.cookie?.split(';').map((part) => part.trim())
      .find((part) => part.startsWith(`${name}=`))?.slice(name.length + 1) ?? '';
  }

  function setCookie(name, value, age) {
    return `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${age}${secure ? '; Secure' : ''}`;
  }

  async function identity(req) {
    const value = cookie(req, sessionCookie);
    if (!value) return undefined;
    const { rows: [user] } = await pool.query(`SELECT issuer, subject, csrf FROM personal_agent.logins
      WHERE token_hash = $1 AND issuer = $2 AND expires_at > now()`, [hash(value), issuerId]);
    return user;
  }

  function assertWrite(req, user) {
    const csrf = req.headers['x-csrf-token'];
    if ((req.headers.origin && req.headers.origin !== publicUrl.origin) || typeof csrf !== 'string' ||
        !timingSafeEqual(Buffer.from(hash(csrf)), Buffer.from(hash(user.csrf)))) {
      throw new HttpError(403, 'invalid CSRF token or origin');
    }
  }

  async function login(res) {
    const provider = await config();
    const state = oidc.randomState();
    const nonce = oidc.randomNonce();
    const verifier = oidc.randomPKCECodeVerifier();
    const binding = token();
    await transaction(pool, async (db) => {
      await db.query('DELETE FROM personal_agent.login_flows WHERE expires_at <= now()');
      await db.query('DELETE FROM personal_agent.logins WHERE expires_at <= now()');
      await db.query(`INSERT INTO personal_agent.login_flows (state, binding_hash, verifier, nonce, expires_at)
        VALUES ($1, $2, $3, $4, now() + interval '10 minutes')`, [state, hash(binding), verifier, nonce]);
    });
    const authorization = oidc.buildAuthorizationUrl(provider, {
      redirect_uri: callback.href, scope: 'openid', state, nonce,
      code_challenge: await oidc.calculatePKCECodeChallenge(verifier), code_challenge_method: 'S256',
    });
    res.writeHead(302, { Location: authorization.href, 'Set-Cookie': setCookie(flowCookie, binding, 600), 'Cache-Control': 'no-store' });
    res.end();
  }

  async function complete(req, res, url) {
    const binding = cookie(req, flowCookie);
    const state = url.searchParams.get('state');
    if (!binding || !state) throw new HttpError(400, 'invalid login flow');
    const { rows: [flow] } = await pool.query(`DELETE FROM personal_agent.login_flows
      WHERE state = $1 AND binding_hash = $2 AND expires_at > now() RETURNING verifier, nonce`, [state, hash(binding)]);
    if (!flow) throw new HttpError(400, 'invalid login flow');
    const provider = await config();
    const callbackUrl = new URL(callback);
    callbackUrl.search = url.search;
    let claims;
    try {
      const tokens = await oidc.authorizationCodeGrant(provider, callbackUrl, {
        pkceCodeVerifier: flow.verifier, expectedState: state, expectedNonce: flow.nonce, idTokenExpected: true,
      });
      claims = tokens.claims();
    } catch {
      throw new HttpError(401, 'OIDC login failed');
    }
    if (claims?.iss !== issuerId || !claims.sub || claims.sub.includes('\0') || !claims.sub.isWellFormed()) throw new HttpError(401, 'OIDC login failed');
    const session = token();
    await pool.query(`INSERT INTO personal_agent.logins (token_hash, issuer, subject, csrf, expires_at)
      VALUES ($1, $2, $3, $4, now() + interval '8 hours')`, [hash(session), claims.iss, claims.sub, token()]);
    res.writeHead(303, { Location: '/auth/session', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer',
      'Set-Cookie': [setCookie(flowCookie, '', 0), setCookie(sessionCookie, session, 28800)] });
    res.end();
  }

  return {
    identity, assertWrite,
    async route(req, res, url) {
      if (req.method === 'GET' && url.pathname === '/auth/login') await login(res);
      else if (req.method === 'GET' && url.pathname === '/auth/callback') await complete(req, res, url);
      else if (req.method === 'GET' && url.pathname === '/auth/session') {
        const user = await identity(req);
        if (!user) throw new HttpError(401, 'login required');
        json(res, 200, { csrfToken: user.csrf });
      } else if (req.method === 'POST' && url.pathname === '/auth/logout') {
        const user = await identity(req);
        if (user) {
          assertWrite(req, user);
          await pool.query('DELETE FROM personal_agent.logins WHERE token_hash = $1', [hash(cookie(req, sessionCookie))]);
        }
        res.writeHead(204, { 'Set-Cookie': setCookie(sessionCookie, '', 0), 'Cache-Control': 'no-store' }).end();
      } else return false;
      return true;
    },
  };
}
