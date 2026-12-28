import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { aggregatePattern, HttpError, json, uuidPattern } from './http.js';
import { scheduleTransaction, withOwner } from './scheduler.js';

export const callbackPath = '/api/vela/callback';
const requestEvents = ['request.waiting', 'request.completed', 'request.failed'];
const fields = `id, schedule_id AS "scheduleId", vela_request_id AS "velaRequestId", status, result,
  created_at AS "createdAt", read_at AS "readAt"`;
const retention = "interval '2160 hours'";
const cleanupBatch = 500;

function notificationPage(params) {
  const limit = params.get('limit') ?? '50';
  const cursor = params.get('cursor');
  if ([...params.keys()].some((key) => !['limit', 'cursor'].includes(key) || params.getAll(key).length !== 1)) {
    throw new HttpError(400, 'unexpected query parameters');
  }
  if (!/^(?:[1-9][0-9]?|100)$/.test(limit)) throw new HttpError(400, 'invalid notification limit');
  if (cursor === null) return { limit: Number(limit) };
  // Retain PostgreSQL microseconds so rows in the same JavaScript millisecond stay reachable.
  const match = /^[A-Za-z0-9_-]{86}$/.test(cursor) &&
    /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z)\/(.+)$/.exec(Buffer.from(cursor, 'base64url').toString());
  if (match) {
    const [, createdAt, id] = match;
    const millis = `${createdAt.slice(0, 23)}Z`;
    const ms = Date.parse(millis);
    if (uuidPattern.test(id) && createdAt.slice(0, 4) !== '0000' && Number.isFinite(ms) &&
        new Date(ms).toISOString() === millis && Buffer.from(match[0]).toString('base64url') === cursor) {
      return { limit: Number(limit), boundary: [createdAt, id] };
    }
  }
  throw new HttpError(400, 'invalid notification cursor');
}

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

export function callbackRoute(pool, { tenantId, agentId, callbackSecret }, vela) {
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
      if (!run || !terminal) return;
      await db.query("SELECT set_config('personal_agent.schedule_owner', $1, true)", [run.user_id]);
      const result = detail.status === 'completed' ? detail.answer : detail.failure;
      await db.query(`INSERT INTO personal_agent.notifications (id, owner, schedule_id, vela_request_id, status, result)
        VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (owner, vela_request_id) DO NOTHING`,
      [randomUUID(), run.user_id, run.schedule_id, velaId, detail.status, result == null ? null : JSON.stringify(result)]);
    });
  }
}

export function notificationRoutes(pool, options) {
  return async (req, res, url, user, assertEmpty) => {
    if (req.method === 'GET' && url.pathname === '/api/notifications') {
      const { limit, boundary } = notificationPage(url.searchParams);
      const rows = await withOwner(pool, options, user, async (db, owner) => {
        const { rows } = await db.query(`SELECT ${fields},
          to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "cursorTime"
          FROM personal_agent.notifications WHERE owner = $1
          ${boundary ? 'AND (created_at, id) < ($3::timestamptz, $4::uuid)' : ''}
          ORDER BY created_at DESC, id DESC LIMIT $2`, [owner, limit + 1, ...(boundary ?? [])]);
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
    await assertEmpty(req);
    const notification = await withOwner(pool, options, user, async (db) => {
      const { rows: [item] } = await db.query(`UPDATE personal_agent.notifications
        SET read_at = COALESCE(read_at, clock_timestamp()) WHERE id = $1 RETURNING ${fields}`, [id]);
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
