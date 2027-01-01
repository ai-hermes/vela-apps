import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { aggregatePattern, HttpError, json, parse, readJson, uuidPattern } from './http.js';
import { watchApprovals } from './approvals.js';
import { pageParams } from './page.js';
import { scheduleTransaction, withOwner } from './scheduler.js';

export const callbackPath = '/api/vela/callback';
const requestEvents = ['request.waiting', 'request.completed', 'request.failed'];
// Include the source session (schedule_runs) and schedule so the UI can link a
// notification back to the run that produced it. Schedules may be deleted, so
// their details are nullable.
const fields = `n.id, n.schedule_id AS "scheduleId", n.vela_request_id AS "velaRequestId", n.status, n.result,
  n.created_at AS "createdAt", n.read_at AS "readAt",
  r.aggregate_id AS "aggregateId", s.cron AS "scheduleCron", s.timezone AS "scheduleTimezone",
  s.prompt AS "schedulePrompt"`;
const retention = "interval '2160 hours'";
const cleanupBatch = 500;
const readInput = z.strictObject({ read: z.boolean().optional() });

async function verifiedEvent(req, secret) {
  if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw new HttpError(415, 'expected application/json');
  }
  const timestamp = req.headers['x-vela-timestamp'] ?? '';
  const signature = /^v1=([a-f0-9]{64})$/.exec(req.headers['x-vela-signature'] ?? '');
  if (!signature || !/^\d{1,12}$/.test(timestamp) || Math.abs(Math.floor(Date.now() / 1000) - Number(timestamp)) > 300) {
    throw new HttpError(401, 'invalid callback signature or timestamp');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > 64 * 1024) {
      req.resume();
      throw new HttpError(413, 'callback body too large');
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks);
  const digest = createHmac('sha256', secret).update(`${timestamp}.`).update(raw).digest();
  if (!timingSafeEqual(digest, Buffer.from(signature[1], 'hex'))) throw new HttpError(401, 'invalid callback signature');
  let event;
  try {
    event = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw));
  } catch {
    throw new HttpError(400, 'invalid callback JSON');
  }
  if (typeof event?.id !== 'string' || !uuidPattern.test(event.id) || event.id !== req.headers['x-vela-delivery-id'] ||
      event.event !== req.headers['x-vela-event'] || !uuidPattern.test(req.headers['x-vela-endpoint-id'] ?? '') ||
      !(event.event === 'callback.test' || requestEvents.includes(event.event))) {
    throw new HttpError(400, 'invalid callback envelope');
  }
  return event;
}

export function callbackRoute(pool, { tenantId, agentId, callbackSecret, feishu, issuerId }, vela) {
  return async (req, res, url) => {
    if (url.pathname !== callbackPath || req.method !== 'POST') return false;
    if (!callbackSecret) throw new HttpError(404, 'route not found');
    const event = await verifiedEvent(req, callbackSecret);
    if (event.event !== 'callback.test') await reconcile(event);
    res.writeHead(204, { 'Cache-Control': 'no-store' }).end();
    return true;
  };

  async function reconcile({ id, event, occurredAt, request }) {
    const { id: velaId, requestId, aggregateId } = request ?? {};
    const prefix = `${aggregateId}:`;
    if (typeof velaId !== 'string' || !uuidPattern.test(velaId) || typeof aggregateId !== 'string' ||
        !aggregatePattern.test(aggregateId) || typeof requestId !== 'string') {
      throw new HttpError(400, 'invalid callback request');
    }
    if (request.tenantId !== tenantId || request.agentId !== agentId || !requestId.startsWith(prefix)) return;
    const runId = requestId.slice(prefix.length);
    if (!uuidPattern.test(runId)) return;
    const occurred = typeof occurredAt === 'string' ? Date.parse(occurredAt) : NaN;
    if (!Number.isFinite(occurred) || occurred > Date.now() + 300_000) {
      throw new HttpError(400, 'invalid callback occurrence time');
    }
    const occurredOn = new Date(occurred);
    const scope = [tenantId, agentId, id];
    const { rowCount } = await pool.query(`SELECT 1 FROM personal_agent.schedule_runs
      WHERE tenant_id = $1 AND agent_id = $2 AND request_id = $4 AND aggregate_id = $5
      AND NOT notification_recorded AND $7::timestamptz > statement_timestamp() - ${retention}
      AND (vela_id IS NULL OR vela_id = $6) AND NOT EXISTS (
        SELECT 1 FROM personal_agent.callback_receipts WHERE tenant_id = $1 AND agent_id = $2 AND delivery_id = $3
      )`, [...scope, runId, aggregateId, velaId, occurredOn]);
    if (!rowCount) return;

    const { request: detail } = await vela.request(velaId);
    if (detail.aggregateId !== aggregateId || detail.requestId !== requestId) throw new HttpError(400, 'callback request mismatch');
    const terminal = ['completed', 'failed'].includes(detail.status);
    if (!terminal && event !== 'request.waiting') throw new HttpError(503, 'Vela terminal status unavailable');
    await scheduleTransaction(pool, async (db) => {
      const receipt = await db.query(`INSERT INTO personal_agent.callback_receipts (tenant_id, agent_id, delivery_id, expires_at)
        SELECT $1, $2, $3, GREATEST($4::timestamptz, statement_timestamp()) + ${retention}
        WHERE $4::timestamptz > statement_timestamp() - ${retention}
        ON CONFLICT DO NOTHING`, [...scope, occurredOn]);
      if (!receipt.rowCount) return;
      // The callback can arrive before dispatch writes its result, including after rotation.
      const { rows: [run] } = await db.query(`UPDATE personal_agent.schedule_runs r
        SET status = 'accepted', vela_id = $5, failure = NULL, attempt_id = NULL, notification_recorded = $6
        FROM personal_agent.aggregates a
        WHERE r.tenant_id = $1 AND r.agent_id = $2 AND r.request_id = $3 AND r.aggregate_id = $4
          AND (r.vela_id IS NULL OR r.vela_id = $5)
          AND NOT r.notification_recorded
          AND (a.tenant_id, a.agent_id, a.aggregate_id) = (r.tenant_id, r.agent_id, r.aggregate_id)
        RETURNING r.schedule_id, a.user_id`, [tenantId, agentId, runId, aggregateId, velaId, terminal]);
      if (!run) return;
      if (!terminal) return watchApprovals(db, { feishu, tenantId, agentId, issuerId }, detail);
      await db.query("SELECT set_config('personal_agent.schedule_owner', $1, true)", [run.user_id]);
      const result = detail.status === 'completed' ? detail.answer : detail.failure;
      const inserted = await db.query(`INSERT INTO personal_agent.notifications (id, owner, schedule_id, vela_request_id, status, result)
        VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (owner, vela_request_id) DO NOTHING RETURNING id`,
      [randomUUID(), run.user_id, run.schedule_id, velaId, detail.status, result == null ? null : JSON.stringify(result)]);
      if (feishu && inserted.rowCount) {
        const { rows: [user] } = await db.query('SELECT subject FROM personal_agent.users WHERE id = $1 AND issuer = $2',
          [run.user_id, issuerId]);
        const openId = feishu.bySubject.get(user?.subject);
        if (openId) await db.query(`INSERT INTO personal_agent.feishu_jobs (id, app_id, open_id, owner, notification_id)
          VALUES ($1, $2, $3, $4, $5)`, [randomUUID(), feishu.appId, openId, run.user_id, inserted.rows[0].id]);
      }
    });
  }
}

export function notificationRoutes(pool, options) {
  return async (req, res, url, user, assertEmpty) => {
    if (req.method === 'GET' && url.pathname === '/api/notifications') {
      const { limit, boundary } = pageParams(url.searchParams);
      const rows = await withOwner(pool, options, user, async (db, owner) => {
        const { rows } = await db.query(`SELECT ${fields},
          to_char(n.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "cursorTime"
          FROM personal_agent.notifications n
          LEFT JOIN personal_agent.schedule_runs r ON r.schedule_id = n.schedule_id AND r.vela_id = n.vela_request_id
          LEFT JOIN personal_agent.schedules s ON s.id = n.schedule_id
          WHERE n.owner = $1
          ${boundary ? 'AND (n.created_at, n.id) < ($3::timestamptz, $4::uuid)' : ''}
          ORDER BY n.created_at DESC, n.id DESC LIMIT $2`, [owner, limit + 1, ...(boundary ?? [])]);
        return rows;
      });
      const page = rows.slice(0, limit);
      const last = page.at(-1);
      const nextCursor = rows.length > limit ? Buffer.from(`${last.cursorTime}/${last.id}`).toString('base64url') : null;
      json(res, 200, { notifications: page.map(({ cursorTime, ...item }) => item), nextCursor });
      return true;
    }
    const id = /^\/api\/notifications\/([^/]+)\/read$/.exec(url.pathname)?.[1];
    if (req.method !== 'POST' || !id || !uuidPattern.test(id)) return false;
    const input = req.headers['transfer-encoding'] || Number(req.headers['content-length']) > 0
      ? parse(readInput, await readJson(req, 1024)) : {};
    const notification = await withOwner(pool, options, user, async (db) => {
      const { rows: [item] } = await db.query(`UPDATE personal_agent.notifications n
        SET read_at = CASE WHEN $2 THEN COALESCE(read_at, clock_timestamp()) ELSE NULL END
        FROM personal_agent.schedule_runs r
        LEFT JOIN personal_agent.schedules s ON s.id = r.schedule_id
        WHERE n.id = $1 AND r.schedule_id = n.schedule_id AND r.vela_id = n.vela_request_id
        RETURNING ${fields}`, [id, input.read ?? true]);
      if (!item) throw new HttpError(404, 'notification not found');
      return item;
    });
    json(res, 200, { notification });
    return true;
  };
}

export function pruneNotifications(pool) {
  return scheduleTransaction(pool, async (db) => {
    const { rows: [{ acquired }] } = await db.query(
      "SELECT pg_try_advisory_xact_lock(hashtext('vela-apps:personal-agent:notification-retention')) AS acquired");
    if (!acquired) return false;
    await db.query("SELECT set_config('personal_agent.notification_cleanup', 'on', true)");
    for (const table of ['feishu_events', 'feishu_jobs']) {
      await db.query(`DELETE FROM personal_agent.${table} WHERE ctid IN (
        SELECT ctid FROM personal_agent.${table} WHERE created_at <= now() - interval '7 days' LIMIT 500)`);
    }
    const notifications = await db.query(`WITH expired AS (
      SELECT id FROM personal_agent.notifications WHERE created_at <= now() - ${retention}
      ORDER BY created_at, id LIMIT $1
    ) DELETE FROM personal_agent.notifications n USING expired WHERE n.id = expired.id`, [cleanupBatch]);
    const receipts = await db.query(`WITH expired AS (
      SELECT tenant_id, agent_id, delivery_id FROM personal_agent.callback_receipts WHERE expires_at <= now()
      ORDER BY expires_at, tenant_id, agent_id, delivery_id LIMIT $1
    ) DELETE FROM personal_agent.callback_receipts r USING expired e
      WHERE (r.tenant_id, r.agent_id, r.delivery_id) = (e.tenant_id, e.agent_id, e.delivery_id)`, [cleanupBatch]);
    return notifications.rowCount === cleanupBatch || receipts.rowCount === cleanupBatch;
  });
}

export function startNotificationRetention(pool) {
  let timer;
  let stopped = false;
  let running;
  function tick() {
    running = (async () => {
      try {
        for (let i = 0; !stopped && i < 10; i++) {
          if (!await pruneNotifications(pool)) break;
        }
      } catch (error) {
        console.error('personal-agent notification retention failed', error.code ?? error.name);
      } finally {
        if (!stopped) timer = setTimeout(tick, 60_000).unref();
      }
    })();
  }
  tick();
  return async () => {
    stopped = true;
    clearTimeout(timer);
    await running;
  };
}
