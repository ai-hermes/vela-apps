export function parseTextMessage(callback, botOpenId) {
  if (callback.kind !== 'event' || callback.eventType !== 'im.message.receive_v1') return null;
  const { message, sender } = callback.event;
  if (message?.message_type !== 'text' || !['p2p', 'group'].includes(message.chat_type)) return null;
  const mentions = Array.isArray(message.mentions) && botOpenId
    ? message.mentions.filter(mention => mention?.id?.open_id === botOpenId)
    : [];
  if (message.chat_type === 'group' && mentions.length === 0) return null;

  let text;
  try {
    text = JSON.parse(message.content)?.text;
  } catch {
    return null;
  }
  if (typeof text !== 'string') return null;
  const botKeys = new Set(mentions.map(mention => mention.key));
  return {
    messageId: message.message_id,
    chatId: message.chat_id,
    chatType: message.chat_type,
    openId: sender?.sender_id?.open_id ?? null,
    unionId: sender?.sender_id?.union_id ?? null,
    text: text.replace(/@_user_\d+\b/g, key => botKeys.has(key) ? '' : key).trim(),
  };
}

export function createApprovalCard({ businessId, text }) {
  if (typeof businessId !== 'string' || !businessId) throw new TypeError('Expected a nonempty businessId');
  const button = (decision, label, type) => ({
    tag: 'button', type, text: { tag: 'plain_text', content: label },
    behaviors: [{ type: 'callback', value: { business_id: businessId, decision } }],
  });
  return {
    schema: '2.0',
    body: { elements: [
      { tag: 'div', text: { tag: 'plain_text', content: text } },
      button('approve', '批准', 'primary'),
      button('reject', '拒绝', 'danger'),
    ] },
  };
}

export function parseApprovalAction(event) {
  const value = event.action?.value;
  const operator = event.operator;
  if (event.action?.tag !== 'button' || !['approve', 'reject'].includes(value?.decision) ||
      typeof value.business_id !== 'string' || !value.business_id ||
      typeof operator?.open_id !== 'string' || !operator.open_id) return null;
  return {
    decision: value.decision, businessId: value.business_id,
    openId: operator.open_id, unionId: operator.union_id ?? null,
  };
}
