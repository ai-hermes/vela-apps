import assert from 'node:assert/strict';
import test, { before } from 'node:test';
import { createFeishuClient } from '@vela/feishu';

before(() => {
  globalThis.fetch = () => { throw new Error('Tests must inject an offline fetch'); };
});
const credentials = { appId: 'test-app', appSecret: 'test-secret' };
const token = (value, expire = 7200) => Response.json({ code: 0, tenant_access_token: value, expire });

test('coalesces token fetches, uses returned expiry, and refreshes early', async () => {
  let requests = 0;
  let now = 0;
  const client = createFeishuClient({ ...credentials, now: () => now, fetch: async () => token(`token-${++requests}`, 3600) });
  const get = client.getTenantAccessToken;
  assert.deepEqual(await Promise.all([get(), get(), get()]), ['token-1', 'token-1', 'token-1']);
  now = 3_299_999;
  assert.equal(await get(), 'token-1');
  now = 3_300_000;
  assert.deepEqual(await Promise.all([get(), get()]), ['token-2', 'token-2']);
  assert.equal(requests, 2);
});

test('clears a shared failed refresh and retries it', async () => {
  let requests = 0;
  let now = 0;
  const client = createFeishuClient({ ...credentials, now: () => now, fetch: async () => {
    if (++requests === 2) return Response.json({ code: 12345, msg: 'ignored' });
    return token(`token-${requests}`);
  } });
  const get = client.getTenantAccessToken;
  assert.equal(await get(), 'token-1');
  now = 7_200_000;
  await Promise.all([assert.rejects(get(), /12345/), assert.rejects(get(), /12345/)]);
  assert.equal(requests, 2);
  assert.equal(await get(), 'token-3');
  assert.equal(await get(), 'token-3');
});

test('shares a failed early refresh and falls back only while the token is unexpired', async () => {
  let requests = 0;
  let now = 0;
  const lateRefresh = Promise.withResolvers();
  const client = createFeishuClient({ ...credentials, now: () => now, fetch: async () => {
    switch (++requests) {
      case 2: return new Response(null, { status: 503 });
      case 3: return lateRefresh.promise;
      default: return token(`token-${requests}`, 10);
    }
  } });
  const get = client.getTenantAccessToken;
  assert.equal(await get(), 'token-1');
  now = 9_999;
  assert.deepEqual(await Promise.all([get(), get()]), ['token-1', 'token-1']);
  assert.equal(requests, 2);

  const results = Promise.all([assert.rejects(get(), /503/), assert.rejects(get(), /503/)]);
  assert.equal(requests, 3);
  now = 10_000;
  lateRefresh.resolve(new Response(null, { status: 503 }));
  await results;
  assert.equal(await get(), 'token-4');
});

const destination = { receiveId: 'oc_test', receiveIdType: 'chat_id', text: 'hello' };

for (const [code, status] of [[99991663, 200], [99991665, 401]]) {
  test(`invalidates a rejected tenant token on code ${code} without replaying the send`, async () => {
    let tokenRequests = 0;
    const sentWith = [];
    const client = createFeishuClient({ ...credentials, fetch: async (_url, { headers }) => {
      if (!headers.authorization) return token(`token-${++tokenRequests}`);
      sentWith.push(headers.authorization);
      return sentWith.length === 1
        ? Response.json({ code }, { status })
        : Response.json({ code: 0, data: { message_id: 'om_test' } });
    } });
    await assert.rejects(client.sendText(destination), status === 200 ? /99991663/ : /HTTP 401/);
    assert.deepEqual(sentWith, ['Bearer token-1']);
    assert.equal(tokenRequests, 1);
    await client.sendText(destination);
    assert.deepEqual(sentWith, ['Bearer token-1', 'Bearer token-2']);
  });
}

test('keeps the cached token and never replays ambiguous send failures', async () => {
  let tokenRequests = 0;
  let sends = 0;
  const client = createFeishuClient({ ...credentials, fetch: async (_url, { headers }) => {
    if (!headers.authorization) return token(`token-${++tokenRequests}`);
    if (++sends === 1) return new Response('upstream timeout', { status: 504 });
    return Response.json({ code: 99991668 });
  } });
  await assert.rejects(client.sendText(destination), /HTTP 504/);
  assert.equal(sends, 1);
  await assert.rejects(client.sendText(destination), /99991668/);
  assert.equal(sends, 2);
  assert.equal(await client.getTenantAccessToken(), 'token-1');
  assert.equal(tokenRequests, 1);
});

test('preserves a replacement token when a late send rejects the previous token', async () => {
  let tokenRequests = 0;
  let now = 0;
  const sendStarted = Promise.withResolvers();
  const sendResponse = Promise.withResolvers();
  const client = createFeishuClient({ ...credentials, now: () => now, fetch: async (_url, { headers }) => {
    if (!headers.authorization) return token(`token-${++tokenRequests}`, 10);
    sendStarted.resolve();
    return sendResponse.promise;
  } });
  const rejected = assert.rejects(client.sendText(destination), /99991663/);
  await sendStarted.promise;
  now = 5_000;
  assert.equal(await client.getTenantAccessToken(), 'token-2');
  sendResponse.resolve(Response.json({ code: 99991663 }));
  await rejected;
  assert.equal(await client.getTenantAccessToken(), 'token-2');
  assert.equal(tokenRequests, 2);
});

for (const [platform, origin] of [['feishu', 'https://open.feishu.cn'], ['lark', 'https://open.larksuite.com']]) {
  test(`sends text, post, and card payloads to ${platform} with optional uuid`, async () => {
    const calls = [];
    const client = createFeishuClient({ ...credentials, platform, fetch: async (url, init) => {
      calls.push({ url, ...init, body: JSON.parse(init.body) });
      return calls.length === 1 ? token('test-token') : Response.json({ code: 0, data: { message_id: 'om_test' } });
    } });
    const to = { receiveId: 'oc_test', receiveIdType: 'chat_id' };
    const post = { zh_cn: { content: [[{ tag: 'text', text: '你好' }]] } };
    const card = { schema: '2.0', body: { elements: [] } };
    assert.deepEqual(await client.sendText({ ...to, text: '你好', uuid: 'text-test' }), { message_id: 'om_test' });
    await client.sendPost({ ...to, post, uuid: 'post-test' });
    await client.sendCard({ ...to, card, uuid: 'card-test' });
    await client.sendText({ ...to, text: 'No UUID' });
    assert.equal(calls[0].url, `${origin}/open-apis/auth/v3/tenant_access_token/internal`);
    assert.deepEqual(calls[0].body, { app_id: credentials.appId, app_secret: credentials.appSecret });
    assert.equal(calls.length, 5);
    for (const call of calls.slice(1)) {
      assert.equal(call.url, `${origin}/open-apis/im/v1/messages?receive_id_type=chat_id`);
      assert.equal(call.method, 'POST');
      assert.equal(call.headers.authorization, 'Bearer test-token');
      assert.equal(call.body.receive_id, 'oc_test');
    }
    assert.deepEqual(calls.slice(1).map(({ body }) => [body.msg_type, JSON.parse(body.content), body.uuid]), [
      ['text', { text: '你好' }, 'text-test'], ['post', post, 'post-test'],
      ['interactive', card, 'card-test'], ['text', { text: 'No UUID' }, undefined],
    ]);
  });
}
