const origins = { feishu: 'https://open.feishu.cn', lark: 'https://open.larksuite.com' };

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
    if (!response.ok) throw new Error(`Feishu API HTTP ${response.status}`);
    const result = await response.json();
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
    if (typeof token !== 'string' || !token || !Number.isSafeInteger(expire) || expire <= 0 ||
        startedAt + expire * 1000 <= now()) {
      throw new Error('Invalid tenant access token response');
    }
    cached = { token, refreshAt: startedAt + expire * 1000 - Math.min(300_000, expire * 500) };
    return token;
  }

  async function getTenantAccessToken() {
    if (cached && now() < cached.refreshAt) return cached.token;
    pending ??= refresh().finally(() => { pending = undefined; });
    return pending;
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
