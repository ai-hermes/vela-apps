import { createDecipheriv, createHash, timingSafeEqual } from 'node:crypto';
import { parseApprovalAction } from './messages.js';

const replayWindowMs = 5 * 60 * 1000;
const retentionMs = 24 * 60 * 60 * 1000;
const callbackHeaderNames = new Set([
  'x-lark-signature', 'x-lark-request-timestamp', 'x-lark-request-nonce',
]);

export class FeishuWebhookError extends Error {}

export class MemoryEventStore {
  #events = new Map();
  #nextCleanup = 0;

  // Atomically claim an event ID. Return false if it was already claimed.
  async claim(eventId) {
    const now = Date.now();
    if (now >= this.#nextCleanup) {
      for (const [id, expiresAt] of this.#events) {
        if (expiresAt <= now) this.#events.delete(id);
      }
      this.#nextCleanup = now + 60_000;
    }
    if (this.#events.get(eventId) > now) return false;
    this.#events.set(eventId, now + retentionMs);
    return true;
  }
}

function decodeBody(rawBody, key, signed) {
  try {
    const envelope = JSON.parse(rawBody.toString('utf8'));
    if (Object.hasOwn(envelope, 'encrypt')) {
      const bytes = Buffer.from(envelope.encrypt, 'base64');
      const decipher = createDecipheriv('aes-256-cbc', key, bytes.subarray(0, 16));
      return JSON.parse(Buffer.concat([decipher.update(bytes.subarray(16)), decipher.final()]));
    }
    return envelope;
  } catch {
    throw new FeishuWebhookError(signed ? 'Invalid callback body' : 'Invalid URL verification');
  }
}

export function createFeishuWebhook({ encryptKey, verificationToken, appId, store = new MemoryEventStore(), now = Date.now }) {
  if (!encryptKey || !verificationToken) throw new TypeError('Encrypt Key and Verification Token are required');
  const key = createHash('sha256').update(encryptKey).digest();
  const tokenHash = createHash('sha256').update(verificationToken).digest();

  return async function handleWebhook(rawBody, requestHeaders = {}) {
    if (!Buffer.isBuffer(rawBody)) throw new TypeError('Expected a Buffer of the original request body');
    let headers = requestHeaders;
    if (!(headers instanceof Headers)) {
      const entries = requestHeaders[Symbol.iterator]
        ? Array.from(requestHeaders).filter(([name]) => callbackHeaderNames.has(String(name).toLowerCase()))
        : Object.keys(requestHeaders).filter(name => callbackHeaderNames.has(name.toLowerCase()))
          .map(name => [name, requestHeaders[name]]);
      headers = new Headers(entries);
    }
    const signature = headers.get('X-Lark-Signature');
    if (signature !== null) {
      const timestamp = headers.get('X-Lark-Request-Timestamp');
      const nonce = headers.get('X-Lark-Request-Nonce');
      if (!/^\d{1,12}$/.test(timestamp ?? '') || Math.abs(now() - Number(timestamp) * 1000) > replayWindowMs) {
        throw new FeishuWebhookError('Invalid callback timestamp');
      }
      const digest = createHash('sha256').update(timestamp + nonce + encryptKey).update(rawBody).digest();
      if (!nonce || !/^[0-9a-f]{64}$/i.test(signature) || !timingSafeEqual(digest, Buffer.from(signature, 'hex'))) {
        throw new FeishuWebhookError('Invalid callback signature');
      }
    }

    const body = decodeBody(rawBody, key, signature !== null);
    if (body?.type === 'url_verification') {
      if (typeof body.token !== 'string' || typeof body.challenge !== 'string' ||
          !timingSafeEqual(tokenHash, createHash('sha256').update(body.token).digest())) {
        throw new FeishuWebhookError('Invalid URL verification');
      }
      return { kind: 'challenge', response: { challenge: body.challenge } };
    }
    if (signature === null) throw new FeishuWebhookError('Invalid URL verification');

    const { event_id: eventId, event_type: eventType } = body?.header ?? {};
    if (body?.schema !== '2.0' || typeof eventId !== 'string' || !eventId ||
        typeof eventType !== 'string' || !eventType ||
        !body.event || typeof body.event !== 'object' || Array.isArray(body.event)) {
      throw new FeishuWebhookError('Invalid callback envelope');
    }
    if (appId !== undefined && body.header.app_id !== appId) throw new FeishuWebhookError('Unexpected app');
    if (!await store.claim(eventId)) return { kind: 'duplicate', eventId };
    if (eventType === 'card.action.trigger') {
      const action = parseApprovalAction(body.event);
      return action ? { kind: 'approval', eventId, ...action } : { kind: 'ignored', eventId };
    }
    return { kind: 'event', eventId, eventType, event: body.event };
  };
}
