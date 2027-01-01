import { randomUUID } from 'node:crypto';
import { createFeishuClient, createFeishuWebhook, FeishuWebhookError, parseTextMessage } from '../../../packages/feishu/index.js';
import { HttpError, json } from './http.js';
import { decide, sendApprovals, toolApprovals, waiting } from './approvals.js';
import { findAccepted, scheduleTransaction, withOwner } from './scheduler.js';
import { VelaError } from './vela.js';

function permanentFailure(error) {
  if (error instanceof VelaError) return !error.retryable;
  if (!(error instanceof HttpError)) return false;
  if (error.status === 409 && error.message.startsWith('request submission already in flight')) return false;
  return error.status >= 400 && error.status < 500 && ![408, 429].includes(error.status);
}

export function configureFeishu(env, request = fetch) {
  if (!Object.keys(env).some(key => key.startsWith('PERSONAL_FEISHU_'))) return;
  const { PERSONAL_FEISHU_APP_ID: appId, PERSONAL_FEISHU_APP_SECRET: appSecret,
    PERSONAL_FEISHU_ENCRYPT_KEY: encryptKey, PERSONAL_FEISHU_VERIFICATION_TOKEN: verificationToken } = env;
  if (!appId || !appSecret || !encryptKey || !verificationToken) throw new Error('Incomplete Feishu settings');
  const bySubject = new Map();
  const byOpenId = new Map();
  try {
    const bindings = JSON.parse(env.PERSONAL_FEISHU_BINDINGS);
    if (!Array.isArray(bindings)) throw new Error();
    for (const { openId, subject } of bindings) {
      if (![openId, subject].every(x => typeof x === 'string' && x.trim() && !x.includes('\0') && x.isWellFormed()) ||
          bySubject.has(subject) || byOpenId.has(openId)) throw new Error();
      bySubject.set(subject, openId);
      byOpenId.set(openId, subject);
    }
  } catch {
    throw new Error('Expected unique Feishu openId and OIDC subject pairs');
  }
  const client = createFeishuClient({ appId, appSecret,
    fetch: (url, init) => request(url, { ...init, signal: AbortSignal.timeout(5000) }) });
  return { appId, encryptKey, verificationToken, bySubject, byOpenId, client };
}

export function feishuRoute(pool, options, vela) {
  const { feishu, tenantId, agentId, issuerId } = options;
  return async (req, res, url) => {
    if (!feishu || req.method !== 'POST' || url.pathname !== '/api/feishu/events') return false;
    const deadline = performance.now() + 2400;
    const chunks = [];
    let size = 0;
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      if ((size += chunk.length) > 256 * 1024) {
        req.resume();
        throw new HttpError(413, 'event too large');
      }
      chunks.push(chunk);
    }
    const { appId } = feishu;
    // A failed enqueue rolls back the event claim so Feishu can retry.
    const response = await scheduleTransaction(pool, async db => {
      const store = {
        async claim(id) {
          const result = await db.query(`INSERT INTO personal_agent.feishu_events (app_id, event_id)
            VALUES ($1, $2) ON CONFLICT DO NOTHING`, [appId, id]);
          return result.rowCount === 1;
        },
      };
      const verify = createFeishuWebhook({ ...feishu, store });
      const event = await verify(Buffer.concat(chunks), req.headers).catch(error => {
        if (error instanceof FeishuWebhookError) throw new HttpError(401, 'invalid Feishu event');
        throw error;
      });
      if (event.kind === 'challenge') return event.response;
      if (event.kind === 'approval') return decide(db, options, vela, event, deadline);
      const message = parseTextMessage(event);
      if (!message || message.chatType !== 'p2p' || event.event.sender?.sender_type !== 'user') return;
      const { openId, messageId, text } = message;
      if (!text || !text.isWellFormed() || text.includes('\0') || Buffer.byteLength(text) > 65536 ||
          typeof messageId !== 'string' || !messageId) throw new HttpError(400, 'invalid message');
      const subject = feishu.byOpenId.get(openId);
      const { rows: [user] } = await db.query(`SELECT u.id, a.aggregate_id FROM personal_agent.users u
        JOIN personal_agent.aggregates a ON a.user_id = u.id AND a.retired_at IS NULL
        WHERE u.tenant_id = $1 AND u.agent_id = $2 AND u.issuer = $3 AND u.subject = $4`,
      [tenantId, agentId, issuerId, subject]);
      if (!user) throw new HttpError(403, 'unbound Feishu user');
      await db.query(`INSERT INTO personal_agent.feishu_jobs
        (id, app_id, open_id, owner, message_id, aggregate_id, prompt)
        VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING`,
      [randomUUID(), appId, openId, user.id, messageId, user.aggregate_id, text]);
    });
    json(res, 200, response ?? {});
    return true;
  };
}

export function deliveryWorker(pool, options, sessions, vela) {
  const { tenantId, agentId, issuerId, feishu } = options;
  return async () => {
    const { rows: [job] } = await pool.query(`WITH next AS (
      SELECT j.id, u.issuer, u.subject FROM personal_agent.feishu_jobs j JOIN personal_agent.users u ON u.id = j.owner
      WHERE j.app_id = $1 AND u.tenant_id = $2 AND u.agent_id = $3 AND u.issuer = $4 AND j.available_at <= now()
      ORDER BY j.available_at LIMIT 1 FOR UPDATE OF j SKIP LOCKED
    ) UPDATE personal_agent.feishu_jobs j SET available_at = now() + interval '2 minutes'
      FROM next WHERE j.id = next.id RETURNING j.*, next.issuer, next.subject`,
    [feishu.appId, tenantId, agentId, issuerId]);
    if (!job) return false;
    if (feishu.bySubject.get(job.subject) === job.open_id) {
      const text = job.notification_id ? await notification(job) : await reply(job);
      if (text === undefined) {
        await pool.query("UPDATE personal_agent.feishu_jobs SET available_at = now() + interval '5 seconds' WHERE id = $1", [job.id]);
        return true;
      }
      if (!job.watched_request) await feishu.client.sendText({ receiveIdType: 'open_id', receiveId: job.open_id, uuid: job.id, text });
    }
    await pool.query('UPDATE personal_agent.feishu_jobs SET available_at = NULL, prompt = NULL WHERE id = $1', [job.id]);
    return true;
  };

  function notification(job) {
    return withOwner(pool, options, job, async db => {
      const { rows: [item] } = await db.query('SELECT status, result FROM personal_agent.notifications WHERE id = $1',
        [job.notification_id]);
      return render(item.status, item.result);
    });
  }

  async function reply(job) {
    if (job.notice) return job.notice;
    let notice;
    try {
      const request = await resolveRequest(job);
      if (!request) notice = 'Session rotated before submission. Please resend your message.';
      else if (waiting(request)) {
        const inputs = toolApprovals(request);
        if (inputs.length) {
          await sendApprovals(pool, feishu.client, job, request, inputs);
          return;
        }
        if (job.watched_request) return;
        notice = 'This request needs your input in Personal Agent.';
      } else return render(request.status, request.answer);
    } catch (error) {
      if (!permanentFailure(error)) throw error;
      notice = 'Request failed. See Personal Agent for details.';
    }
    // Retry only the Feishu send if delivery of the notice fails.
    await pool.query('UPDATE personal_agent.feishu_jobs SET notice = $2, prompt = NULL WHERE id = $1', [job.id, notice]);
    return notice;
  }

  async function resolveRequest(job) {
    const { aggregate_id: aggregateId, id, prompt } = job;
    const requestId = job.watched_request ?? `${aggregateId}:${id}`;
    let velaId = job.vela_id;
    if (!velaId) {
      try {
        const result = await sessions.submit(job, aggregateId, { requestId: id, prompt }, async deadline => {
          await vela.assertDedicated(deadline);
          return vela.submit({ aggregateId, requestId, prompt }, deadline);
        });
        velaId = result.request.id;
      } catch (error) {
        if (!(error instanceof HttpError) || error.status !== 409 || error.message !== 'session has been rotated') throw error;
        velaId = await findAccepted(vela, aggregateId, requestId);
        if (!velaId) return;
      }
      await pool.query('UPDATE personal_agent.feishu_jobs SET vela_id = $2, prompt = NULL WHERE id = $1', [id, velaId]);
    }
    const { request } = await vela.request(velaId);
    if (request.aggregateId !== aggregateId || request.requestId !== requestId) throw new HttpError(404, 'Unexpected Vela request');
    return request;
  }
}

function render(status, answer) {
  if (status === 'failed') return 'Request failed. See Personal Agent for details.';
  if (status !== 'completed') return;
  const text = typeof answer === 'string' ? answer : answer?.text;
  if (typeof text !== 'string' || !text) return 'Request completed. See Personal Agent for details.';
  return Buffer.byteLength(text) <= 12000 ? text : text.slice(0, 3000).toWellFormed() + '… See Personal Agent for more.';
}
