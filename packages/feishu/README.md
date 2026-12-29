# @vela/feishu

Node 24 ESM adapter for self-built Feishu and Lark apps. Pass credentials to the factories. Each webhook and client instance belongs to one app.

## Open Platform setup

1. Enable the **Bot** capability and grant `im:message:send_as_bot` to send as the bot.
2. Grant `im:message.p2p_msg:readonly` for direct messages and `im:message.group_at_msg:readonly` for group mentions. Under **Events & Callbacks → Events**, register an HTTPS request URL and subscribe to **Receive message v2.0** (`im.message.receive_v1`). Add the bot to groups that use it.
3. Under **Events & Callbacks → Callbacks**, register an HTTPS request URL and subscribe to **Card interaction callback** (`card.action.trigger`, JSON 2.0). The subscription requires no additional permission for `open_id` or `union_id`.
4. Configure an **Encrypt Key** and use the **Verification Token** from the same app. Publish the changes in the developer console.

## Receive events

```js
import { createFeishuWebhook, parseTextMessage } from '@vela/feishu';

const handle = createFeishuWebhook({ encryptKey, verificationToken });
const result = await handle(rawBody, headers);
if (result.kind === 'event') {
  const message = parseTextMessage(result, botOpenId);
  // A supported text message includes messageId, chatId, chatType, openId, unionId and text.
}
```

Reuse the handler across requests. Supply the original HTTP body as a `Buffer` and either a `Headers` object or a header record, including Node HTTP/2 `req.headers`. The handler reads only the three signature headers. Signed requests use a five-minute timestamp window in either direction. URL verification can arrive without a signature and requires the verification token. Return the `challenge` result's `response` as HTTP 200 JSON within one second. Acknowledge processed events, duplicates and ignored actions with HTTP 200. Acknowledge card actions within three seconds. `FeishuWebhookError` indicates an invalid callback. Treat a deduplication store failure as retryable.

`parseTextMessage` accepts direct text messages and group text messages whose `mentions` contain the supplied bot open ID. It strips that bot's mention placeholders and preserves other mentions. The webhook returns `kind: 'approval'` with `eventId`, `decision`, `businessId`, `openId` and `unionId` for this package's buttons. The caller decides whether the operator may approve or reject the business record.

The default store retains event IDs for 24 hours in the process. Feishu can deliver the same message under different event IDs. Use `messageId` for idempotent message processing across those deliveries. The handler claims an event before returning it. If downstream processing fails after the claim, recovery belongs to the caller's durable processing and idempotency strategy.

For PostgreSQL, apply [the schema](sql/event-dedup.sql) and inject a `store` with `async claim(eventId)`, returning `true` when the query returns a row. Use a separate store or table per app. Delete expired rows periodically with `DELETE FROM feishu_event_dedup WHERE expires_at <= now()`.

```sql
INSERT INTO feishu_event_dedup (event_id, expires_at)
VALUES ($1, statement_timestamp() + interval '24 hours')
ON CONFLICT (event_id) DO UPDATE SET expires_at = EXCLUDED.expires_at
WHERE feishu_event_dedup.expires_at <= statement_timestamp()
RETURNING event_id;
```

## Send messages

```js
import { createApprovalCard, createFeishuClient } from '@vela/feishu';

const client = createFeishuClient({ appId, appSecret, platform: 'feishu' });
const to = { receiveId, receiveIdType: 'chat_id' };
await client.sendText({ ...to, text: 'Hello', uuid: textDeliveryId });
await client.sendPost({ ...to, post }); // Localized Feishu rich-text payload
await client.sendCard({ ...to, card: createApprovalCard({ businessId, text: '请审批' }) });
```

Set `platform: 'lark'` for the international API. Sends return the message API's `data`. All three methods accept `uuid` (up to 50 characters). Reuse it when retrying the same send within Feishu's one-hour idempotency window, and choose a fresh value for each new message. The client coalesces token requests in one instance and refreshes up to five minutes before the API-reported expiry.

If an early refresh fails, the client can still use the cached token until its expiry. Send errors `99991663` and `99991665` clear the rejected token from the cache so a subsequent call can refresh it. Failed sends return the error to the caller without an automatic retry. See the [Feishu](https://open.feishu.cn/document/server-docs/api-call-guide/generic-error-code) and [Lark](https://open.larksuite.com/document/ukTMukTMukTM/ugjM14COyUjL4ITN) API error codes.

Run `pnpm --filter @vela/feishu test` for offline tests.

Official documentation

- [Event signature and encryption](https://open.feishu.cn/document/ukTMukTMukTM/uYDNxYjL2QTM24iN0EjN/event-subscription-configure-/encrypt-key-encryption-configuration-case)
- [URL verification](https://open.feishu.cn/document/event-subscription-guide/event-subscriptions/event-subscription-configure-/choose-a-subscription-mode/send-notifications-to-developers-server)
- [Receive message](https://open.feishu.cn/document/server-docs/im-v1/message/events/receive)
- [Card callback security](https://open.feishu.cn/document/event-subscription-guide/callback-subscription/receive-and-handle-callbacks) and [card callback payload](https://open.feishu.cn/document/uAjLw4CM/ukzMukzMukzM/feishu-cards/card-callback-communication)
- [Tenant token](https://open.feishu.cn/document/server-docs/authentication-management/access-token/tenant_access_token_internal) and [send message](https://open.feishu.cn/document/server-docs/im-v1/message/create)
