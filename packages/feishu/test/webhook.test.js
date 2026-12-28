import assert from 'node:assert/strict';
import { createCipheriv, createHash } from 'node:crypto';
import test from 'node:test';
import { createApprovalCard, createFeishuWebhook, FeishuWebhookError, parseTextMessage } from '@vela/feishu';

const encryptKey = 'test-encrypt-key';
const verificationToken = 'test-verification-token';
const timestamp = 1_700_000_000;
const handler = options => createFeishuWebhook({ encryptKey, verificationToken, now: () => timestamp * 1000, ...options });
const json = body => Buffer.from(JSON.stringify(body, null, 2));

// Open Platform vectors: timestamp || nonce || Encrypt Key || raw UTF-8 body;
// AES-256-CBC with SHA-256(Encrypt Key), prefixed by a 16-byte IV.
function sign(raw, time = timestamp) {
  const nonce = 'test-nonce';
  return {
    'X-Lark-Request-Timestamp': String(time), 'X-Lark-Request-Nonce': nonce,
    'X-Lark-Signature': createHash('sha256').update(`${time}${nonce}${encryptKey}${raw}`).digest('hex'),
  };
}

function encrypt(raw) {
  const iv = Buffer.from('000102030405060708090a0b0c0d0e0f', 'hex');
  const cipher = createCipheriv('aes-256-cbc', createHash('sha256').update(encryptKey).digest(), iv);
  return json({ encrypt: Buffer.concat([iv, cipher.update(raw), cipher.final()]).toString('base64') });
}

function envelope(eventId, event, eventType = 'im.message.receive_v1') {
  return json({ schema: '2.0', header: { event_id: eventId, event_type: eventType }, event });
}

const message = {
  sender: { sender_id: { open_id: 'ou_sender', union_id: 'on_sender' } },
  message: { chat_type: 'p2p', message_type: 'text', message_id: 'om_test', chat_id: 'oc_test', content: '{"text":"你好"}' },
};

test('verifies raw bytes and parses a direct text message', async () => {
  const raw = envelope('direct', message);
  const parsed = await handler()(raw, sign(raw));
  assert.deepEqual(parseTextMessage(parsed), {
    messageId: 'om_test', chatId: 'oc_test', chatType: 'p2p', openId: 'ou_sender', unionId: 'on_sender', text: '你好',
  });
});

test('verifies Node HTTP/2 headers without reading pseudo-headers', async () => {
  const raw = envelope('http2', message);
  const headers = Object.assign(Object.create(null), {
    ':method': 'POST', ':path': '/callbacks',
    ...Object.fromEntries(Object.entries(sign(raw)).map(([name, value]) => [name.toLowerCase(), value])),
  });
  Object.defineProperty(headers, ':authority', {
    enumerable: true,
    get() { throw new Error('Pseudo-header was read'); },
  });
  assert.equal((await handler()(raw, headers)).kind, 'event');
  await assert.rejects(handler()(Buffer.concat([raw, Buffer.from(' ')]), headers), /signature/);
});

test('accepts header tuples and rejects duplicate signature fields', async () => {
  const raw = envelope('tuples', message);
  const signed = sign(raw);
  const headers = Object.entries(signed);
  assert.equal((await handler()(raw, headers)).kind, 'event');
  headers.push(['x-lark-signature', signed['X-Lark-Signature']]);
  await assert.rejects(handler()(raw, headers), /signature/);
});

test('rejects tampering, missing signatures, and stale or future timestamps before deduplication', async () => {
  const handle = handler();
  const raw = envelope('direct', message);
  await assert.rejects(handle(Buffer.concat([raw, Buffer.from(' ')]), sign(raw)), FeishuWebhookError);
  await assert.rejects(handle(raw, {}), FeishuWebhookError);
  await assert.rejects(handle(raw, sign(raw, timestamp - 301)), /timestamp/);
  await assert.rejects(handle(raw, sign(raw, timestamp + 301)), /timestamp/);
  assert.equal((await handle(raw, sign(raw))).kind, 'event');
});

test('claims a repeated event ID only once across concurrent calls', async () => {
  const handle = handler();
  const raw = envelope('direct', message);
  const results = await Promise.all(Array.from({ length: 3 }, () => handle(raw, sign(raw))));
  assert.equal(results.filter(result => result.kind === 'event').length, 1);
  assert.deepEqual(results.filter(result => result.kind === 'duplicate'), Array(2).fill({ kind: 'duplicate', eventId: 'direct' }));
});

test('decrypts signed group text and strips only the configured bot mention', async () => {
  const raw = encrypt(envelope('group', { message: {
    ...message.message, chat_type: 'group', content: '{"text":"@_user_1 hi @_user_12"}', mentions: [
      { key: '@_user_1', id: { open_id: 'ou_bot' } }, { key: '@_user_12', id: { open_id: 'ou_other' } },
    ],
  } }));
  const parsed = await handler()(raw, new Headers(sign(raw)));
  assert.equal(parseTextMessage(parsed, 'ou_bot').text, 'hi @_user_12');
  assert.equal(parseTextMessage(parsed, 'ou_unmentioned'), null);
});

test('returns the challenge for both URL verification formats, using the verification token', async () => {
  const raw = json({ type: 'url_verification', challenge: 'test-challenge', token: verificationToken });
  const handle = handler();
  const response = { kind: 'challenge', response: { challenge: 'test-challenge' } };
  assert.deepEqual(await handle(raw, {}), response);
  assert.deepEqual(await handle(encrypt(raw), {}), response);
  const invalid = json({ ...JSON.parse(raw), token: 'wrong-token' });
  await assert.rejects(handle(encrypt(invalid), {}), FeishuWebhookError);
});

test('normalizes both approval buttons only after webhook verification', async () => {
  const handle = handler();
  const card = createApprovalCard({ businessId: 'task-42', text: '请审批' });
  const buttons = card.body.elements.filter(element => element.tag === 'button');
  assert.deepEqual(buttons.map(button => button.text.content), ['批准', '拒绝']);
  for (const [index, decision] of ['approve', 'reject'].entries()) {
    const raw = encrypt(envelope(decision, {
      operator: { open_id: 'ou_clicker', union_id: 'on_clicker' },
      action: { tag: 'button', value: buttons[index].behaviors[0].value },
    }, 'card.action.trigger'));
    await assert.rejects(handle(raw, {}), FeishuWebhookError);
    assert.deepEqual(await handle(raw, sign(raw)), {
      kind: 'approval', eventId: decision, decision, businessId: 'task-42', openId: 'ou_clicker', unionId: 'on_clicker',
    });
  }
});

test('shares deduplication through an injected store and retries after a store failure', async () => {
  let calls = 0;
  const store = { async claim(eventId) {
    assert.equal(eventId, 'direct');
    if (++calls === 1) throw new Error('temporary store failure');
    return calls === 2;
  } };
  const raw = envelope('direct', message);
  const handle = handler({ store });
  await assert.rejects(handle(raw, sign(raw)), /temporary store failure/);
  assert.equal((await handle(raw, sign(raw))).kind, 'event');
  assert.equal((await handler({ store })(raw, sign(raw))).kind, 'duplicate');
});
