import { createHash, timingSafeEqual } from 'node:crypto';

const ID = 'vela-studio';
const GROUP = `plugin:${ID}:`;
const HEX = /^[0-9a-f]{64}$/;
const EDITOR_ID = /^art_[0-9a-z]{10,40}$/;
const COOKIE_PREFIX = 'vela_docs_grant_';
const SERVICE_GROUP = `${GROUP}service`;
const HEADERS = { 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' };
const hash = (value) => createHash('sha256').update(value).digest('hex');

function equalSecret(value, secret) {
  return typeof value === 'string' && HEX.test(value) && timingSafeEqual(Buffer.from(value), Buffer.from(secret));
}

async function access(ctx, action, fields) {
  const response = await ctx.fetch(`${ctx.config.studioOrigin}/api/studio/docs-editor-access`, {
    method: 'POST', redirect: 'error',
    headers: { 'content-type': 'application/json', 'x-vela-docs-service': ctx.config.secret },
    body: JSON.stringify({ action, ...fields }),
  });
  if (response.status >= 500) throw new Error('Studio could not verify the editor grant.');
  if (!response.ok) return null;
  return response.json();
}

function grantsFrom(request) {
  const grants = new Map();
  for (const part of (request.headers.get('cookie') ?? '').split(';')) {
    const cookie = part.trim();
    if (!cookie.startsWith(COOKIE_PREFIX)) continue;
    const [id, token, extra] = cookie.slice(COOKIE_PREFIX.length).split('=');
    if (!EDITOR_ID.test(id)) continue;
    // Fail closed on duplicate cookies for this document.
    grants.set(id, !grants.has(id) && extra === undefined && HEX.test(token ?? '') ? hash(token) : null);
  }
  return grants;
}

async function documentGrant(ctx, request, editorId) {
  const tokenHash = grantsFrom(request).get(editorId);
  return tokenHash ? access(ctx, 'identity', { hash: tokenHash, editorId }) : null;
}

function editorPage(ctx, editorId, grant) {
  const scriptHash = createHash('sha256').update(pageScript).digest('base64');
  const reviewUrl = grant ? `${ctx.config.studioOrigin}${grant.reviewPath}` : ctx.config.studioOrigin;
  return new Response(`<!doctype html>
<html lang="zh-CN">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Vela Studio Docs</title>
<style>
  body { margin: 0; height: 100dvh; display: flex; flex-direction: column; font: 14px system-ui, sans-serif; }
  header { padding: 8px 16px; background: #f4f6f8; color: #20242a; }
  header[data-warning="true"] { background: #fff0cb; }
  a, button { margin-inline-start: 12px; }
  iframe { flex: 1; width: 100%; border: 0; }
</style>
<header data-warning="${!grant}">
  <span id="grant-status" role="status">${grant ? '此文档的编辑授权有效 20 分钟。' : '编辑授权已过期或不可用。'}</span>
  <a href="${reviewUrl}" target="_blank" rel="noopener noreferrer">${grant ? '在 Studio 续期' : '打开 Studio'}</a>
  ${grant ? '<button id="reload-editor" type="button" hidden>重新加载编辑器</button>' : ''}
</header>
${grant ? `<iframe title="Open Artifacts 文档编辑器" src="/a/${editorId}" data-editor="${editorId}"
  data-expires="${Date.parse(grant.expiresAt)}"></iframe><script>${pageScript}</script>` : ''}
</html>`, {
    status: grant ? 200 : 403,
    headers: {
      ...HEADERS, 'content-type': 'text/html; charset=utf-8',
      'content-security-policy': `default-src 'none'; style-src 'unsafe-inline'; script-src 'sha256-${scriptHash}'; frame-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'`,
    },
  });
}

const pageScript = `
const frame = document.querySelector('iframe');
const status = document.getElementById('grant-status');
const reload = document.getElementById('reload-editor');
let expires = Number(frame.dataset.expires);
let needsReload = false;
function showStatus() {
  const remaining = expires - Date.now();
  if (remaining <= 0) needsReload = true;
  status.parentElement.dataset.warning = String(needsReload || remaining <= 120000);
  status.textContent = remaining <= 0 ? '编辑授权已过期。请在 Studio 续期，过期后的修改可能未保存。'
    : needsReload ? '编辑授权已续期。重新加载编辑器以恢复编辑，未保存的修改可能丢失。'
    : remaining <= 120000 ? '编辑授权将在两分钟内过期。请先保存，再在 Studio 续期。'
    : '此文档的编辑授权有效 20 分钟。';
  reload.hidden = !(needsReload && remaining > 0);
}
async function refreshGrant() {
  showStatus();
  try {
    const response = await fetch('/plugins/vela-studio/grant/' + frame.dataset.editor);
    if (response.ok) {
      const nextExpiry = Date.parse((await response.json()).expiresAt);
      if (nextExpiry > expires) needsReload = true;
      expires = nextExpiry;
    }
    if (response.status === 403) expires = 0;
  } catch {}
  showStatus();
}
reload.addEventListener('click', () => window.location.reload());
document.addEventListener('visibilitychange', () => { if (!document.hidden) void refreshGrant(); });
setInterval(refreshGrant, 10000);
showStatus();
`;

export default {
  id: ID,
  apiVersion: 1,
  version: '1.0.0',
  name: 'Vela Studio Docs PoC',
  config: {
    studioOrigin: { type: 'string', required: true },
    secret: { type: 'secret', required: true },
  },
  validate(config) {
    if (!HEX.test(config.secret) || !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(config.studioOrigin)) {
      return 'Use a 32-byte hex service secret and the loopback Studio origin.';
    }
  },
  auth: {
    async authenticate({ request }, ctx) {
      if (equalSecret(request.headers.get('x-vela-docs-service'), ctx.config.secret)) {
        return { subject: 'service', name: 'Studio importer', groups: ['service'] };
      }
      const cookies = grantsFrom(request);
      const hashes = Array.from(cookies.values()).filter(Boolean);
      const identity = hashes.length ? await access(ctx, 'identify', { hashes }) : null;
      if (!identity || !identity.grants.length || identity.grants.some(({ editorId, hash }) => cookies.get(editorId) !== hash)) return null;
      return {
        subject: identity.subject, name: 'Studio editor',
        groups: identity.grants.map(({ editorId, hash }) => `${editorId}:${hash}`),
      };
    },
  },
  authz: {
    cacheSeconds: 0,
    async role({ principal, artifact, role }, ctx) {
      if (principal.kind !== 'user' || artifact.type !== 'docs') return null;
      if (principal.groups?.includes(SERVICE_GROUP)) return role === 'owner' ? 'owner' : null;
      const prefix = `${GROUP}${artifact.id}:`;
      const tokenHash = principal.groups?.find((entry) => entry.startsWith(prefix))?.slice(prefix.length);
      return tokenHash && HEX.test(tokenHash) && await access(ctx, 'role', { hash: tokenHash, editorId: artifact.id }) ? 'editor' : null;
    },
  },
  guard({ action, principal, detail }) {
    if (action === 'artifact.export') return;
    const service = principal.kind === 'user' && principal.groups?.includes(SERVICE_GROUP);
    if (service && (action === 'artifact.import' || (action === 'artifact.create' && detail.type === 'docs'))) return;
    return { deny: 'This action is disabled on the Studio Docs PoC site.' };
  },
  routes: [{
    method: 'POST', path: '/launch', public: true,
    async handler({ request }, ctx) {
      if (request.headers.get('origin') !== ctx.config.studioOrigin ||
          request.headers.get('content-type')?.split(';')[0] !== 'application/x-www-form-urlencoded') {
        return new Response('Launch the editor from Vela Studio.', { status: 403, headers: HEADERS });
      }
      const code = new URLSearchParams(await request.text()).get('code');
      const grant = code && HEX.test(code) ? await access(ctx, 'redeem', { hash: hash(code) }) : null;
      if (!grant || !EDITOR_ID.test(grant.editorId) || !HEX.test(grant.token ?? '')) {
        return new Response('Editor launch expired. Open it again from Studio.', { status: 403, headers: HEADERS });
      }
      return new Response(null, { status: 303, headers: {
        ...HEADERS, location: `/plugins/${ID}/edit/${grant.editorId}`,
        'set-cookie': `${COOKIE_PREFIX}${grant.editorId}=${grant.token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=1200`,
      } });
    },
  }, {
    method: 'GET', path: '/edit/:editorId', public: true,
    async handler({ request, params }, ctx) {
      return editorPage(ctx, params.editorId, await documentGrant(ctx, request, params.editorId));
    },
  }, {
    method: 'GET', path: '/grant/:editorId', public: true,
    async handler({ request, params }, ctx) {
      const grant = await documentGrant(ctx, request, params.editorId);
      return grant ? Response.json({ expiresAt: grant.expiresAt }, { headers: HEADERS })
        : new Response(null, { status: 403, headers: HEADERS });
    },
  }],
};
