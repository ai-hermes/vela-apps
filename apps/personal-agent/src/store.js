import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { HttpError } from './http.js';

const sessionFields = 'aggregate_id AS "aggregateId", created_at AS "createdAt", retired_at AS "retiredAt"';
const submissionLimit = 2;
const submissionTimeout = 75_000;
// Leave time for the HTTP deadline to fire and for the attempt to be released.
const submissionLease = 90_000;

export async function transaction(pool, run) {
  const db = await pool.connect();
  let broken;
  try {
    await db.query('BEGIN');
    const result = await run(db);
    await db.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await db.query('ROLLBACK');
    } catch (rollbackError) {
      broken = rollbackError;
    }
    throw error;
  } finally {
    db.release(broken);
  }
}

export async function migrate(pool) {
  const schema = await readFile(new URL('./schema.sql', import.meta.url), 'utf8');
  await transaction(pool, async (db) => {
    await db.query("SELECT pg_advisory_xact_lock(hashtext('vela-apps:personal-agent:p0'))");
    await db.query(schema);
  });
}

async function getCurrent(db, userId) {
  const { rows: [current] } = await db.query(`SELECT ${sessionFields}
    FROM personal_agent.aggregates WHERE user_id = $1 AND retired_at IS NULL`, [userId]);
  return current;
}

export function createSessions(pool, { tenantId, agentId }) {
  async function insertAggregate(db, userId) {
    const aggregateId = `personal-${randomBytes(16).toString('hex')}`;
    const { rows: [session] } = await db.query(`INSERT INTO personal_agent.aggregates
      (tenant_id, agent_id, aggregate_id, user_id) VALUES ($1, $2, $3, $4)
      RETURNING ${sessionFields}`, [tenantId, agentId, aggregateId, userId]);
    return session;
  }

  async function userIdFor(db, user) {
    const { rows: [owner] } = await db.query(`SELECT id FROM personal_agent.users
      WHERE tenant_id = $1 AND agent_id = $2 AND issuer = $3 AND subject = $4`,
    [tenantId, agentId, user.issuer, user.subject]);
    return owner?.id;
  }

  async function lockCurrent(db, user, aggregateId) {
    const userId = await userIdFor(db, user);
    await db.query('SELECT id FROM personal_agent.users WHERE id = $1 FOR UPDATE', [userId]);
    await assertCurrent(db, userId, aggregateId);
    return userId;
  }

  async function activeSubmissions(db, scope) {
    const { rows: [{ count }] } = await db.query(`SELECT count(*)::int AS count FROM personal_agent.submissions
      WHERE tenant_id = $1 AND agent_id = $2 AND aggregate_id = $3 AND lease_until > statement_timestamp()`, scope);
    return count;
  }

  return {
    async current(user) {
      const known = await userIdFor(pool, user);
      if (known) {
        const existing = await getCurrent(pool, known);
        if (existing) return existing;
      }
      return transaction(pool, async (db) => {
        await db.query(`INSERT INTO personal_agent.users (id, tenant_id, agent_id, issuer, subject)
          VALUES ($1, $2, $3, $4, $5) ON CONFLICT (tenant_id, agent_id, issuer, subject) DO NOTHING`,
        [randomUUID(), tenantId, agentId, user.issuer, user.subject]);
        const userId = await userIdFor(db, user);
        await db.query('SELECT id FROM personal_agent.users WHERE id = $1 FOR UPDATE', [userId]);
        return (await getCurrent(db, userId)) ?? insertAggregate(db, userId);
      });
    },
    async history(user) {
      const { rows } = await pool.query(`SELECT ${sessionFields} FROM personal_agent.aggregates
        WHERE user_id = $1 ORDER BY created_at DESC, aggregate_id DESC`, [await userIdFor(pool, user)]);
      return rows;
    },
    async assertOwned(user, aggregateId) {
      const { rowCount } = await pool.query(`SELECT 1 FROM personal_agent.aggregates
        WHERE user_id = $1 AND aggregate_id = $2`, [await userIdFor(pool, user), aggregateId]);
      if (!rowCount) throw new HttpError(404, 'session not found');
    },
    async rotate(user, aggregateId, hasActiveRequests) {
      const scope = [tenantId, agentId, aggregateId];
      async function check(db) {
        const userId = await lockCurrent(db, user, aggregateId);
        if (await activeSubmissions(db, scope)) {
          throw new HttpError(409, 'session has submissions in flight; retry rotation');
        }
        const { rows: [{ submission_revision: revision }] } = await db.query(`SELECT submission_revision
          FROM personal_agent.aggregates WHERE tenant_id = $1 AND agent_id = $2 AND aggregate_id = $3`, scope);
        return { userId, revision };
      }
      const snapshot = await transaction(pool, check);
      if (await hasActiveRequests(aggregateId)) {
        throw new HttpError(409, 'session has queued or admitted Vela requests; retry rotation after they settle');
      }
      return transaction(pool, async (db) => {
        const { userId, revision } = await check(db);
        if (revision !== snapshot.revision) {
          throw new HttpError(409, 'session received a submission during the Vela check; retry rotation');
        }
        await db.query(`UPDATE personal_agent.aggregates SET retired_at = clock_timestamp()
          WHERE user_id = $1 AND aggregate_id = $2`, [userId, aggregateId]);
        return insertAggregate(db, userId);
      });
    },
    async submit(user, aggregateId, { requestId, prompt }, run) {
      const deadline = performance.now() + submissionTimeout;
      const scope = [tenantId, agentId, aggregateId];
      const key = [...scope, requestId];
      const promptHash = createHash('sha256').update(prompt).digest('hex');
      const attemptId = randomUUID();
      await transaction(pool, async (db) => {
        await lockCurrent(db, user, aggregateId);
        const { rows: [prior] } = await db.query(`SELECT prompt_hash, lease_until > statement_timestamp() AS active
          FROM personal_agent.submissions
          WHERE tenant_id = $1 AND agent_id = $2 AND aggregate_id = $3 AND request_id = $4`, key);
        if (prior && prior.prompt_hash !== promptHash) throw new HttpError(409, 'request ID already used with a different prompt');
        if (prior?.active) throw new HttpError(409, 'request submission already in flight; retry with the same request ID');
        if (await activeSubmissions(db, scope) >= submissionLimit) throw new HttpError(429, 'too many submissions in flight');
        await db.query(`INSERT INTO personal_agent.submissions
          (tenant_id, agent_id, aggregate_id, request_id, prompt_hash, attempt_id, lease_until)
          VALUES ($1, $2, $3, $4, $5, $6, clock_timestamp() + $7 * interval '1 millisecond')
          ON CONFLICT (tenant_id, agent_id, aggregate_id, request_id) DO UPDATE
          SET attempt_id = EXCLUDED.attempt_id, lease_until = EXCLUDED.lease_until`,
        [...key, promptHash, attemptId, submissionLease]);
        await db.query(`UPDATE personal_agent.aggregates SET submission_revision = submission_revision + 1
          WHERE tenant_id = $1 AND agent_id = $2 AND aggregate_id = $3`, scope);
      });

      let result;
      let released;
      try {
        result = await run(deadline);
      } finally {
        // A late completion must never release a newer attempt's reservation.
        ({ rowCount: released } = await pool.query(`UPDATE personal_agent.submissions
          SET attempt_id = NULL, lease_until = NULL
          WHERE tenant_id = $1 AND agent_id = $2 AND aggregate_id = $3 AND request_id = $4
            AND attempt_id = $5 AND lease_until > clock_timestamp()`, [...key, attemptId]));
      }
      if (!released) throw new HttpError(503, 'submission attempt expired; check history or retry with the same request ID');
      return result;
    },
  };
}

async function assertCurrent(db, userId, aggregateId) {
  const { rows: [session] } = await db.query(`SELECT retired_at FROM personal_agent.aggregates
    WHERE user_id = $1 AND aggregate_id = $2`, [userId, aggregateId]);
  if (!session) throw new HttpError(404, 'session not found');
  if (session.retired_at) throw new HttpError(409, 'session has been rotated');
}

// The only memory entry point. The Actor binding must already be verified.
export function withActorMemory(pool, binding, run) {
  return transaction(pool, async (db) => {
    const { rows: [owner] } = await db.query(`SELECT user_id FROM personal_agent.aggregates
      WHERE tenant_id = $1 AND agent_id = $2 AND aggregate_id = $3`,
    [binding.tenantId, binding.agentId, binding.aggregateId]);
    if (!owner) throw new HttpError(403, 'actor has no current personal session');
    await db.query('SELECT id FROM personal_agent.users WHERE id = $1 FOR SHARE', [owner.user_id]);
    if ((await getCurrent(db, owner.user_id))?.aggregateId !== binding.aggregateId) {
      throw new HttpError(403, 'actor has no current personal session');
    }
    await db.query("SELECT set_config('personal_agent.memory_user', $1, true)", [owner.user_id]);
    return run(db, owner.user_id);
  });
}
