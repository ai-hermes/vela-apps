const origins = { feishu: 'https://open.feishu.cn', lark: 'https://open.larksuite.com' };
// The message endpoint supports tenant tokens, so both codes reject the supplied tenant token.
const invalidTenantTokenCodes = new Set([99991663, 99991665]);

export function createFeishuClient({ appId, appSecret, platform = 'feishu', fetch: request = globalThis.fetch, now = Date.now }) {
  if (!Object.hasOwn(origins, platform)) throw new TypeError('Expected platform feishu or lark');
  if (!appId || !appSecret) throw new TypeError('App ID and App Secret are required');
  let cached;
  let pending;

  async function post(path, body, token) {
    const headers = { 'content-type': 'application/json' };
    if (token) headers.authorization = `Bearer ${token}`;
    const response = await request(`${origins[platform]}${path}`, {
      method: 'POST', headers, body: JSON.stringify(body), redirect: 'error',
    });
    let result;
    if (response.ok || token) {
      result = await response.json().catch(error => {
        if (response.ok) throw error;
      });
    }
    if (cached && cached.token === token && invalidTenantTokenCodes.has(result?.code)) cached = undefined;
    if (!response.ok) throw new Error(`Feishu API HTTP ${response.status}`);
    if (result?.code !== 0) {
      const code = Number.isInteger(result?.code) ? result.code : 'missing';
      throw new Error(`Feishu API error code ${code}`);
    }
    return result;
  }

  async function refresh() {
    const startedAt = now();
    const result = await post('/open-apis/auth/v3/tenant_access_token/internal', { app_id: appId, app_secret: appSecret });
    const { tenant_access_token: token, expire } = result;
    if (typeof token !== 'string' || !token || !Number.isSafeInteger(expire) || expire <= 0) {
      throw new Error('Invalid tenant access token response');
    }
    const expiresAt = startedAt + expire * 1000;
    if (expiresAt <= now()) throw new Error('Invalid tenant access token response');
    cached = { token, expiresAt, refreshAt: expiresAt - Math.min(300_000, expire * 500) };
    return token;
  }

  async function getTenantAccessToken() {
    if (cached && now() < cached.refreshAt) return cached.token;
    pending ??= refresh().finally(() => { pending = undefined; });
    try {
      return await pending;
    } catch (error) {
      if (cached && now() < cached.expiresAt) return cached.token;
      throw error;
    }
  }

  async function send(msgType, { receiveId, receiveIdType, uuid }, content) {
    const path = `/open-apis/im/v1/messages?${new URLSearchParams({ receive_id_type: receiveIdType })}`;
    const result = await post(path, {
      receive_id: receiveId, msg_type: msgType, content: JSON.stringify(content), uuid,
    }, await getTenantAccessToken());
    return result.data;
  }

  return {
    getTenantAccessToken,
    sendText: ({ text, ...destination }) => send('text', destination, { text }),
    sendPost: ({ post, ...destination }) => send('post', destination, post),
    sendCard: ({ card, ...destination }) => send('interactive', destination, card),
  };
}
