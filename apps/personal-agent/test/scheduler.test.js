import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { Pool } from 'pg';
import { createScheduler, withOwner } from '../src/scheduler.js';
import { createSessions, migrate } from '../src/store.js';
import { createVela } from '../src/vela.js';

const date = (text) => new Date(text);

test('recoverable scheduler across replicas with PostgreSQL and a Vela HTTP double', { timeout: 45_000 }, async (t) => {
  const pool = new Pool({ connectionString: process.env.PERSONAL_TEST_DATABASE_URL });
  const replica = new Pool({ connectionString: process.env.PERSONAL_TEST_DATABASE_URL });
  t.after(async () => Promise.all([pool.end(), replica.end()]));
  await migrate(pool);
  const tenantId = 'scheduler';
  const agentId = randomUUID();
  const callbackUrl = 'https://personal.example/api/vela/callback';
  const requests = new Map();
  const calls = [];
  let dropResponse = false;
  let pause;
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const respond = (value) => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
    if (url.pathname === `/v1/agents/${agentId}`) {
      return respond({ agent: { id: agentId, tenantId, isolationPolicy: 'dedicated', enabled: true } });
    }
    if (req.method === 'GET') {
      return respond({ items: [...requests.values()].filter((request) => request.aggregateId === url.searchParams.get('aggregateId') &&
        (!url.searchParams.has('status') || request.status === url.searchParams.get('status'))), nextCursor: null });
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const payload = JSON.parse(Buffer.concat(chunks));
    calls.push(payload);
    const prior = requests.get(payload.requestId);
    const request = prior ?? { ...payload, id: randomUUID(), agentId, tenantId, status: 'completed' };
    requests.set(payload.requestId, request);
    if (pause) {
      pause.entered();
      await pause.wait;
    }
    if (dropResponse) {
      dropResponse = false;
      return req.socket.destroy();
    }
    respond({ request, created: !prior });
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((done) => server.close(done)));
  const options = { tenantId, agentId, callbackUrl, velaUrl: `http://127.0.0.1:${server.address().port}`, tenantKey: 'test' };
  const vela = createVela(options);
  const sessions = createSessions(pool, options);
  const alice = { issuer: 'test', subject: 'alice' };
  const first = createScheduler(pool, options, sessions, vela);
  const second = createScheduler(replica, options, createSessions(replica, options), vela);
  let current = (await sessions.current(alice)).aggregateId;
  async function due(next, cron = '* * * * *', timezone = 'UTC') {
    const id = randomUUID();
    await withOwner(pool, options, alice, (db, owner) => db.query(`INSERT INTO personal_agent.schedules
      (id, tenant_id, agent_id, owner, cron, timezone, prompt, enabled, next_run_at)
      VALUES ($1, $2, $3, $4, $5, $6, 'pinned prompt', true, $7)`, [id, tenantId, agentId, owner, cron, timezone, next]));
    return id;
  }
  const runs = async (id) => (await pool.query('SELECT * FROM personal_agent.schedule_runs WHERE schedule_id = $1 ORDER BY scheduled_at', [id])).rows;
  const remove = (id) => withOwner(pool, options, alice, (db) => db.query('DELETE FROM personal_agent.schedules WHERE id = $1', [id]));
  const retry = (id) => pool.query('UPDATE personal_agent.schedule_runs SET available_at = now() WHERE schedule_id = $1', [id]);

  await t.test('one claim across replicas, latest-only catch-up and restart before submission', async () => {
    const id = await due('2026-01-01T00:00:00Z');
    const now = date('2026-01-01T00:05:00Z');
    assert.deepEqual((await Promise.all([first.scan(now), second.scan(now)])).sort(), [false, true]);
    const [pending] = await runs(id);
    assert.equal(pending.status, 'pending');
    assert.equal(pending.scheduled_at.toISOString(), '2026-01-01T00:05:00.000Z');
    assert.equal(pending.skipped_from.toISOString(), '2026-01-01T00:00:00.000Z');
    await remove(id);
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    pause = { entered: entered.resolve, wait: release.promise };
    const restarted = second.dispatch();
    try {
      await entered.promise;
      assert.equal(await first.dispatch(), false);
    } finally {
      release.resolve();
      pause = undefined;
    }
    assert.equal(await restarted, true);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0], { requestId: `${current}:${pending.request_id}`, aggregateId: current,
      prompt: 'pinned prompt', callbackUrl });
    assert.equal((await runs(id))[0].status, 'accepted');
  });

  for (const fault of ['lost HTTP response', 'lost status write']) {
    await t.test(`${fault} replays exactly the pinned payload`, async () => {
      const id = await due('2026-01-01T01:00:00Z');
      await first.scan(date('2026-01-01T01:00:00Z'));
      await remove(id);
      const before = calls.length;
      const beforeRequests = requests.size;
      if (fault === 'lost HTTP response') {
        dropResponse = true;
        await first.dispatch();
      } else {
        const interrupted = {
          connect: () => pool.connect(),
          query(sql, params) {
            if (sql.startsWith('UPDATE personal_agent.schedule_runs SET status')) throw new Error('worker exited before status write');
            return pool.query(sql, params);
          },
        };
        await assert.rejects(createScheduler(interrupted, options, sessions, vela).dispatch(), /worker exited/);
        assert.equal(await second.dispatch(), false);
      }
      assert.equal((await runs(id))[0].status, 'pending');
      await retry(id);
      await second.dispatch();
      assert.equal((await runs(id))[0].status, 'accepted');
      assert.equal(requests.size, beforeRequests + 1);
      assert.deepEqual(calls.slice(before), [calls[before], calls[before]]);
    });
  }

  await t.test('rotation preserves accepted work and rejects undelivered work pinned to the old session', async () => {
    const at = date('2026-02-01T00:00:00Z');
    const accepted = await due(at);
    await first.scan(at);
    await remove(accepted);
    dropResponse = true;
    await first.dispatch();
    const rejected = await due(at);
    await first.scan(at);
    await remove(rejected);
    current = (await sessions.rotate(alice, current, vela.hasActiveRequests)).aggregateId;
    const fresh = await due(at);
    await first.scan(at);
    await remove(fresh);
    const before = calls.length;
    await retry(accepted);
    for (let i = 0; i < 3; i++) assert.equal(await second.dispatch(), true);
    assert.equal(calls.length, before + 1);
    assert.equal((await runs(accepted))[0].status, 'accepted');
    assert.equal((await runs(rejected))[0].failure, 'session_rotated');
    assert.equal((await runs(fresh))[0].aggregate_id, current);
    assert.equal((await runs(fresh))[0].status, 'accepted');
  });

  await t.test('IANA offsets and both DST transitions retain deterministic UTC slots', async () => {
    const cases = [
      ['30 9 * * *', 'Asia/Kolkata', '2026-03-01T04:00:00Z', '2026-03-02T04:00:00Z', '2026-03-02T04:00:00.000Z'],
      ['30 2 * * *', 'America/New_York', '2026-03-07T07:30:00Z', '2026-03-08T08:00:00Z', '2026-03-08T07:00:00.000Z'],
      ['30 1 * * *', 'America/New_York', '2026-11-01T05:30:00Z', '2026-11-01T07:00:00Z', '2026-11-01T05:30:00.000Z'],
    ];
    for (const [cron, zone, next, now, expected] of cases) {
      const id = await due(next, cron, zone);
      assert.equal(await first.scan(date(now)), true);
      assert.equal(await second.scan(date(now)), false);
      assert.deepEqual((await runs(id)).map((run) => run.scheduled_at.toISOString()), [expected]);
      await remove(id);
    }
  });
});
