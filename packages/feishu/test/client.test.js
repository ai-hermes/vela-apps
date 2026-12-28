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
  now = 7_000_000;
  await Promise.all([assert.rejects(get(), /12345/), assert.rejects(get(), /12345/)]);
  assert.equal(requests, 2);
  assert.equal(await get(), 'token-3');
  assert.equal(await get(), 'token-3');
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
