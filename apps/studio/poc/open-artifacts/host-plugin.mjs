import { createHash, timingSafeEqual } from 'node:crypto';

const ID = 'vela-studio';
const GROUP = `plugin:${ID}:`;
const TYPES = new Set(['docs', 'slides', 'sheets']);
const HEX = /^[0-9a-f]{64}$/;
const EDITOR_ID = /^art_[0-9a-z]{10,40}$/;
const COOKIE_PREFIX = 'vela_docs_grant_';
const SERVICE_GROUP = `${GROUP}service`;
const IMPORT_GROUP = `${GROUP}import`;
const importSubject = (token) => `import-${token}`;
const HEADERS = { 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' };
const hash = (value) => createHash('sha256').update(value).digest('hex');

function equalSecret(value, secret) {
  return typeof value === 'string' && HEX.test(value) && timingSafeEqual(Buffer.from(value), Buffer.from(secret));
}

async function access(ctx, action, fields) {
  const { studioOrigin, studioServiceOrigin, secret } = ctx.config;
  const response = await ctx.fetch(`${studioServiceOrigin ?? studioOrigin}/api/studio/docs-editor-access`, {
    method: 'POST', redirect: 'error',
    headers: {
      ...(studioServiceOrigin ? { 'x-forwarded-host': new URL(studioOrigin).host } : {}),
      'content-type': 'application/json', 'x-vela-docs-service': secret,
    },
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
  const reviewUrl = grant ? `${ctx.config.studioOrigin}${grant.reviewPath}?renew=1` : ctx.config.studioOrigin;
  return new Response(`<!doctype html>
<html lang="zh-CN">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Vela Studio</title>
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
  ${grant ? '<label id="reload-confirm" hidden><input type="checkbox" id="saved-confirmed">我已确认编辑器中的更改已保存</label> <button id="reload-editor" type="button" hidden disabled>重新加载编辑器</button>' : ''}
</header>
${grant ? `<iframe title="Open Artifacts 编辑器" src="/a/${editorId}" data-editor="${editorId}"
  data-expires="${Date.parse(grant.expiresAt)}" data-binding="${grant.binding}"></iframe><script>${pageScript}</script>` : ''}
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
const confirmSave = document.getElementById('saved-confirmed');
const confirmLabel = document.getElementById('reload-confirm');
// The native content URL carries a separate, immutable 12-hour token.
const nativeExpiry = Date.now() + 12 * 60 * 60 * 1000;
let switchedSession = false;
function showStatus() {
  const remaining = expires - Date.now();
  const nativeRemaining = nativeExpiry - Date.now();
  const reloadRequired = switchedSession || nativeRemaining <= 120000;
  status.parentElement.dataset.warning = String(reloadRequired || remaining <= 120000);
  status.textContent = remaining <= 0 ? '编辑授权已过期。请在 Studio 续期，并确认页面中的修改已保存。'
    : reloadRequired ? '此编辑器需要重新加载。请确认所有更改已保存后再继续。'
    : remaining <= 120000 ? '编辑授权将在两分钟内过期。请先确认更改已保存，再在 Studio 续期。'
    : '编辑授权有效。';
  reload.hidden = confirmLabel.hidden = !(reloadRequired && remaining > 0);
}
let refreshing = false;
async function refreshGrant() {
  if (refreshing) return;
  refreshing = true;
  showStatus();
  try {
    const response = await fetch('/plugins/vela-studio/grant/' + frame.dataset.editor, { signal: AbortSignal.timeout(5000) });
    if (response.ok) {
      const grant = await response.json();
      expires = Date.parse(grant.expiresAt);
      switchedSession = grant.binding !== frame.dataset.binding;
    }
    if (response.status === 403) expires = 0;
  } catch {} finally { refreshing = false; }
  showStatus();
}
confirmSave.addEventListener('change', () => { reload.disabled = !confirmSave.checked; });
reload.addEventListener('click', () => { if (confirmSave.checked) window.location.reload(); });
document.addEventListener('visibilitychange', () => { if (!document.hidden) void refreshGrant(); });
setInterval(refreshGrant, 10000);
showStatus();
`;

export default {
  id: ID,
  apiVersion: 1,
  version: '1.0.0',
  name: 'Vela Studio Docs',
  config: {
    studioOrigin: { type: 'string', required: true },
    studioServiceOrigin: { type: 'string' },
    secret: { type: 'secret', required: true },
  },
  validate(config) {
    const studio = URL.parse(config.studioOrigin);
    const https = studio?.protocol === 'https:';
    const loopback = studio?.protocol === 'http:' && studio.hostname === '127.0.0.1' && studio.port !== '';
    if (!HEX.test(config.secret) || studio?.origin !== config.studioOrigin || (!https && !loopback)) {
      return 'Use a 32-byte hex service secret and an HTTPS or loopback Studio origin.';
    }
    if (config.studioServiceOrigin !== undefined) {
      const service = URL.parse(config.studioServiceOrigin);
      if (!https || service?.protocol !== 'http:' || service.origin !== config.studioServiceOrigin) {
        return 'studioServiceOrigin requires public HTTPS and an internal HTTP origin.';
      }
    }
  },
  auth: {
    async authenticate({ request }, ctx) {
      if (equalSecret(request.headers.get('x-vela-docs-service'), ctx.config.secret)) {
        const token = request.headers.get('x-vela-docs-import');
        if (token !== null && !HEX.test(token)) return null;
        return token ? { subject: importSubject(token), name: 'Studio importer', groups: ['service', 'import'] }
          : { subject: 'service', name: 'Studio importer', groups: ['service'] };
      }
      const cookies = grantsFrom(request);
      const hashes = Array.from(cookies.values()).filter(Boolean);
      const identity = hashes.length ? await access(ctx, 'identify', { hashes }) : null;
      if (!identity || !identity.grants.length || identity.grants.some(({ editorId, hash, binding }) => cookies.get(editorId) !== hash || !HEX.test(binding))) return null;
      return {
        subject: identity.subject, name: 'Studio editor',
        groups: identity.grants.map(({ editorId, binding }) => `${editorId}:${binding}`),
      };
    },
  },
  authz: {
    cacheSeconds: 0,
    async role({ principal, artifact, role }, ctx) {
      if (principal.kind !== 'user' || !TYPES.has(artifact.type)) return null;
      if (principal.groups?.includes(SERVICE_GROUP)) return role === 'owner' ? 'owner' : null;
      const prefix = `${GROUP}${artifact.id}:`;
      const tokenHash = principal.groups?.find((entry) => entry.startsWith(prefix))?.slice(prefix.length);
      return tokenHash && HEX.test(tokenHash) && await access(ctx, 'role', { hash: tokenHash, editorId: artifact.id }) ? 'editor' : null;
    },
  },
  guard({ action, principal, detail }) {
    if (action === 'artifact.export') return;
    const service = principal.kind === 'user' && principal.groups?.includes(SERVICE_GROUP);
    if (service && (action === 'artifact.import' || (action === 'artifact.create' && TYPES.has(detail.type)))) return;
    if (action === 'artifact.delete' && service && principal.groups?.includes(IMPORT_GROUP)) return;
    return { deny: 'This action is disabled on the Studio editor site.' };
  },
  routes: [{
    method: 'GET', path: '/imported', public: true,
    async handler({ request }, ctx) {
      const token = request.headers.get('x-vela-docs-import');
      if (!equalSecret(request.headers.get('x-vela-docs-service'), ctx.config.secret) || !HEX.test(token ?? '')) {
        return new Response(null, { status: 404, headers: HEADERS });
      }
      const owner = await ctx.host.users.bySubject(`plugin:${ID}`, importSubject(token));
      if (!owner) return Response.json({ editorId: null }, { headers: HEADERS });
      const { artifacts } = await ctx.host.artifacts.list({ owner: owner.id, limit: 2 });
      if (artifacts.length > 1 || artifacts.some(({ type }) => !TYPES.has(type))) {
        return new Response(null, { status: 409, headers: HEADERS });
      }
      return Response.json({ editorId: artifacts[0]?.id ?? null }, { headers: HEADERS });
    },
  }, {
    method: 'POST', path: '/launch', public: true,
    async handler({ request }, ctx) {
      const secure = new URL(ctx.host.appOrigin).protocol === 'https:';
      if (secure !== ctx.config.studioOrigin.startsWith('https:') || request.headers.get('origin') !== ctx.config.studioOrigin ||
          request.headers.get('content-type')?.split(';')[0] !== 'application/x-www-form-urlencoded') {
        return new Response('Launch the editor from Vela Studio.', { status: 403, headers: HEADERS });
      }
      const fields = new URLSearchParams(await request.text());
      const code = fields.get('code');
      const grant = code && HEX.test(code) ? await access(ctx, 'redeem', { hash: hash(code) }) : null;
      if (!grant || !EDITOR_ID.test(grant.editorId) || !HEX.test(grant.token ?? '')) {
        return new Response('Editor launch expired. Open it again from Studio.', { status: 403, headers: HEADERS });
      }
      return new Response(null, { status: 303, headers: {
        ...HEADERS, location: fields.get('mode') === 'renew' ? `/plugins/${ID}/renewed` : `/plugins/${ID}/edit/${grant.editorId}`,
        'set-cookie': `${COOKIE_PREFIX}${grant.editorId}=${grant.token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=1200${secure ? '; Secure' : ''}`,
      } });
    },
  }, {
    method: 'GET', path: '/renewed', public: true,
    handler() {
      return new Response('编辑授权已续期。请返回原编辑器标签页。', {
        headers: { ...HEADERS, 'content-type': 'text/plain; charset=utf-8' },
      });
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
      return grant ? Response.json({ expiresAt: grant.expiresAt, binding: grant.binding }, { headers: HEADERS })
        : new Response(null, { status: 403, headers: HEADERS });
    },
  }],
};
