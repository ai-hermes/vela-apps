import { randomUUID } from 'node:crypto';
import { Cron } from 'croner';
import { z } from 'zod';
import { HttpError, json, parse, readJson, uuidPattern } from './http.js';
import { transaction } from './store.js';
import { VelaError } from './vela.js';

const scheduleInput = z.strictObject({
  cron: z.string().trim().max(120).refine((value) => value.split(/\s+/).length === 5),
  timezone: z.string().min(1).max(128).refine((value) => !/^[+-]/.test(value)),
  prompt: z.string().trim().min(1).refine((value) => !value.includes('\0') && value.isWellFormed() && Buffer.byteLength(value) <= 64 * 1024),
  enabled: z.boolean().optional(),
});
const schedulePatch = scheduleInput.partial().refine((value) => Object.keys(value).length > 0);
const fields = 'id, cron, timezone, prompt, enabled, next_run_at AS "nextRunAt"';
const maxDispatchAttempts = 5;
const initialBackoffSeconds = 15;

function calendar(cron, timezone) {
  new Intl.DateTimeFormat('en', { timeZone: timezone });
  return new Cron(cron, { timezone });
}

function nextRun(cron, timezone, now) {
  try {
    const next = calendar(cron, timezone).nextRun(now);
    if (next) return next;
  } catch {
    // Cron syntax and IANA time zone errors have the same API status.
  }
  throw new HttpError(400, 'invalid cron or IANA timezone');
}

export function scheduleTransaction(pool, run) {
  return transaction(pool, async (db) => {
    // Existing schema migration takes the exclusive counterpart before acquiring table locks.
    await db.query("SELECT pg_advisory_xact_lock_shared(hashtext('vela-apps:personal-agent:p0'))");
    return run(db);
  });
}

export async function withOwner(pool, { tenantId, agentId }, user, run) {
  return scheduleTransaction(pool, async (db) => {
    const { rows: [owner] } = await db.query(`SELECT id FROM personal_agent.users
      WHERE tenant_id = $1 AND agent_id = $2 AND issuer = $3 AND subject = $4`,
    [tenantId, agentId, user.issuer, user.subject]);
    await db.query("SELECT set_config('personal_agent.schedule_owner', $1, true)", [owner?.id ?? '']);
    return run(db, owner?.id);
  });
}

export function scheduleRoutes(pool, options, sessions) {
  const { tenantId, agentId } = options;
  return async (req, res, url, user, assertWrite) => {
    const match = /^\/api\/schedules(?:\/([^/]+))?$/.exec(url.pathname);
    if (!match) return false;
    const id = match[1];
    const method = req.method;
    if (!(id ? uuidPattern.test(id) && ['PATCH', 'DELETE'].includes(method) : ['GET', 'POST'].includes(method))) {
      throw new HttpError(404, 'route not found');
    }
    if (method === 'PATCH' || method === 'DELETE') assertWrite(req, user);
    if (url.search) throw new HttpError(400, 'unexpected query parameters');
    if (method === 'POST') {
      const { cron, timezone, prompt, enabled = true } = parse(scheduleInput, await readJson(req));
      const next = nextRun(cron, timezone, new Date());
      await sessions.current(user);
      const schedule = await withOwner(pool, options, user, async (db, owner) => {
        const { rows: [row] } = await db.query(`INSERT INTO personal_agent.schedules
          (id, tenant_id, agent_id, owner, cron, timezone, prompt, enabled, next_run_at)
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING ${fields}`,
        [randomUUID(), tenantId, agentId, owner, cron, timezone, prompt, enabled, next]);
        return row;
      });
      json(res, 201, { schedule });
      return true;
    }
    const patch = method === 'PATCH' ? parse(schedulePatch, await readJson(req)) : undefined;
    const result = await withOwner(pool, options, user, async (db) => {
      if (method === 'GET') {
        const { rows } = await db.query(`SELECT ${fields} FROM personal_agent.schedules ORDER BY id`);
        return { schedules: rows };
      }
      if (method === 'DELETE') {
        const { rowCount } = await db.query('DELETE FROM personal_agent.schedules WHERE id = $1', [id]);
        if (!rowCount) throw new HttpError(404, 'schedule not found');
        return;
      }
      const { rows: [prior] } = await db.query(`SELECT ${fields} FROM personal_agent.schedules WHERE id = $1 FOR UPDATE`, [id]);
      if (!prior) throw new HttpError(404, 'schedule not found');
      const { cron, timezone, prompt, enabled } = { ...prior, ...patch };
      const reset = cron !== prior.cron || timezone !== prior.timezone || (enabled && !prior.enabled);
      const next = reset ? nextRun(cron, timezone, new Date()) : prior.nextRunAt;
      const { rows: [schedule] } = await db.query(`UPDATE personal_agent.schedules
        SET cron = $2, timezone = $3, prompt = $4, enabled = $5, next_run_at = $6 WHERE id = $1 RETURNING ${fields}`,
      [id, cron, timezone, prompt, enabled, next]);
      return { schedule };
    });
    if (method === 'DELETE') res.writeHead(204, { 'Cache-Control': 'no-store' }).end();
    else json(res, 200, result);
    return true;
  };
}

export function createScheduler(pool, { tenantId, agentId, callbackUrl }, sessions, vela) {
  const scope = [tenantId, agentId];

  async function scan(now = new Date()) {
    return scheduleTransaction(pool, async (db) => {
      await db.query(`SELECT set_config('personal_agent.scheduler_tenant', $1, true),
        set_config('personal_agent.scheduler_agent', $2, true)`, scope);
      const { rows: [schedule] } = await db.query(`SELECT ${fields}, owner FROM personal_agent.schedules
        WHERE tenant_id = $1 AND agent_id = $2 AND enabled AND next_run_at <= $3
        ORDER BY next_run_at, id LIMIT 1 FOR UPDATE SKIP LOCKED`, [...scope, now]);
      if (!schedule) return false;
      // Use the same lock as session rotation when pinning the current aggregate.
      await db.query('SELECT id FROM personal_agent.users WHERE id = $1 FOR UPDATE', [schedule.owner]);
      const { rows: [{ aggregate_id: aggregateId }] } = await db.query(`SELECT aggregate_id
        FROM personal_agent.aggregates WHERE user_id = $1 AND retired_at IS NULL`, [schedule.owner]);
      const cron = calendar(schedule.cron, schedule.timezone);
      const [latest] = cron.previousRuns(1, new Date(now.getTime() + 1));
      const scheduledAt = latest >= schedule.nextRunAt ? latest : schedule.nextRunAt;
      const skippedFrom = scheduledAt > schedule.nextRunAt ? schedule.nextRunAt : null;
      await db.query(`INSERT INTO personal_agent.schedule_runs
        (schedule_id, scheduled_at, skipped_from, tenant_id, agent_id, aggregate_id, request_id, prompt, callback_url)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) ON CONFLICT (schedule_id, scheduled_at) DO NOTHING`,
      [schedule.id, scheduledAt, skippedFrom, ...scope, aggregateId, randomUUID(), schedule.prompt, callbackUrl]);
      await db.query('UPDATE personal_agent.schedules SET next_run_at = $2 WHERE id = $1',
        [schedule.id, cron.nextRun(now)]);
      return true;
    });
  }

  async function dispatch() {
    const attempt = randomUUID();
    const { rows: [run] } = await scheduleTransaction(pool, (db) => db.query(`WITH due AS (
      SELECT request_id FROM personal_agent.schedule_runs
      WHERE tenant_id = $1 AND agent_id = $2 AND status = 'pending' AND available_at <= statement_timestamp()
      ORDER BY available_at, request_id LIMIT 1 FOR UPDATE SKIP LOCKED
    ), claimed AS (
      UPDATE personal_agent.schedule_runs r SET attempt_id = $3, dispatch_attempts = dispatch_attempts + 1,
        available_at = clock_timestamp() + interval '100 seconds'
      FROM due WHERE r.request_id = due.request_id RETURNING r.*
    ) SELECT claimed.*, a.retired_at, u.issuer, u.subject FROM claimed
      JOIN personal_agent.aggregates a USING (tenant_id, agent_id, aggregate_id)
      JOIN personal_agent.users u ON u.id = a.user_id`, [...scope, attempt]));
    if (!run) return false;
    const { aggregate_id: aggregateId, request_id: id, prompt, callback_url: url } = run;
    const requestId = `${aggregateId}:${id}`;
    const exhausted = run.dispatch_attempts > maxDispatchAttempts;
    let velaId;
    let failure;
    let retry;
    let rotated = Boolean(run.retired_at);
    if (!exhausted && !rotated) {
      try {
        const result = await sessions.submit(run, aggregateId, { requestId: id, prompt }, async (deadline) => {
          await vela.assertDedicated(deadline);
          return vela.submit({ aggregateId, requestId, prompt, callbackUrl: url }, deadline);
        });
        velaId = result.request.id;
      } catch (error) {
        if (error instanceof VelaError) {
          if (error.retryable) retry = error.code;
          else failure = error.code;
        } else if (!(error instanceof HttpError)) {
          throw error;
        } else if (error.status === 409 && error.message === 'session has been rotated') {
          rotated = true;
        } else if (error.status === 409 && error.message.startsWith('request submission already in flight')) {
          retry = 'submission_in_flight';
        } else if (error.status === 429) {
          retry = 'submission_limit';
        } else if (error.status === 503) {
          retry = 'submission_unavailable';
        } else {
          failure = error.status === 409 ? 'request_conflict' : `submission_http_${error.status}`;
        }
      }
    }
    if (exhausted || rotated) {
      // A prior submission may have succeeded before its response or status write was lost.
      const exhaustedReason = `retry_exhausted:${run.last_dispatch_error ?? 'attempt_interrupted'}`;
      try {
        velaId = await findAccepted(vela, aggregateId, requestId);
        if (!velaId) failure = rotated ? 'session_rotated' : exhaustedReason;
      } catch (error) {
        if (!(error instanceof VelaError)) throw error;
        if (!exhausted && error.retryable) retry = error.code;
        else failure = `${exhausted ? exhaustedReason : 'session_rotated'}:history_${error.code}`;
      }
    }
    const status = velaId ? 'accepted' : failure ? 'failed' : 'pending';
    const backoff = retry ? initialBackoffSeconds * 2 ** (run.dispatch_attempts - 1) : 0;
    await pool.query(`UPDATE personal_agent.schedule_runs SET status = $3, vela_id = $4,
      failure = $5, last_dispatch_error = COALESCE($6, last_dispatch_error),
      attempt_id = NULL, available_at = clock_timestamp() + $7 * interval '1 second'
      WHERE request_id = $1 AND attempt_id = $2`, [id, attempt, status, velaId, failure, retry, backoff]);
    return true;
  }

  return { scan, dispatch };
}

export async function findAccepted(vela, aggregateId, requestId) {
  const deadline = performance.now() + 5000;
  let cursor;
  do {
    const result = await vela.list(aggregateId, cursor, deadline);
    const request = result.items.find((item) => item.requestId === requestId);
    if (request) return request.id;
    cursor = result.nextCursor;
  } while (cursor);
}

export function startScheduler(scheduler) {
  const stopScan = poll(scheduler.scan);
  const stopDispatch = poll(scheduler.dispatch);
  return () => Promise.all([stopScan(), stopDispatch()]);
}

export function poll(runOne) {
  let timer;
  let running;
  let stopped = false;
  function tick() {
    running = (async () => {
      try {
        for (let i = 0; !stopped && i < 25; i++) {
          if (!await runOne()) break;
        }
      } catch (error) {
        console.error('personal-agent scheduler failed', error.code ?? error.name);
      } finally {
        if (!stopped) timer = setTimeout(tick, 5000).unref();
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
