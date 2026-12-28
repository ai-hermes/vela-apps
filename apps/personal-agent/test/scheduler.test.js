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
  let agentEnabled = true;
  let agentMissing = false;
  let submitStatus;
  let pause;
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const respond = (value, status = 200) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
    if (url.pathname === `/v1/agents/${agentId}`) {
      if (agentMissing) return respond({ error: 'agent not found' }, 404);
      return respond({ agent: { id: agentId, tenantId, isolationPolicy: 'dedicated', enabled: agentEnabled } });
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
    if (!prior && payload.callbackUrl !== callbackUrl) return respond({ error: 'callback endpoint not registered' }, 400);
    if (!prior && submitStatus) return respond({ error: 'admission unavailable' }, submitStatus);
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

  await t.test('a mismatched callback URL fails durably without a retry or a lingering rotation lease', async () => {
    const at = date('2026-02-01T01:00:00Z');
    const id = await due(at);
    const wrongUrl = 'https://personal.example:8443/api/vela/callback';
    const misconfigured = createScheduler(pool, { ...options, callbackUrl: wrongUrl }, sessions, vela);
    await misconfigured.scan(at);
    await remove(id);
    const before = calls.length;
    assert.equal(await misconfigured.dispatch(), true);
    const [run] = await runs(id);
    assert.equal(run.status, 'failed');
    assert.equal(run.failure, 'callback_endpoint_not_registered');
    assert.equal(run.dispatch_attempts, 1);
    assert.equal(run.attempt_id, null);
    assert.equal(calls[before].callbackUrl, wrongUrl);
    assert.equal(requests.has(calls[before].requestId), false);
    await retry(id);
    assert.equal(await second.dispatch(), false);
    assert.equal(calls.length, before + 1);
    current = (await sessions.rotate(alice, current, vela.hasActiveRequests)).aggregateId;
  });

  await t.test('missing or disabled Vela agents fail before the prompt is submitted', async () => {
    const at = date('2026-02-01T02:00:00Z');
    const before = calls.length;
    for (const failure of ['vela_http_404', 'vela_agent_not_dedicated']) {
      const id = await due(at);
      await first.scan(at);
      await remove(id);
      agentMissing = failure === 'vela_http_404';
      agentEnabled = false;
      try {
        assert.equal(await first.dispatch(), true);
      } finally {
        agentMissing = false;
        agentEnabled = true;
      }
      const [run] = await runs(id);
      assert.equal(run.status, 'failed');
      assert.equal(run.failure, failure);
    }
    assert.equal(calls.length, before);
  });

  await t.test('quota and server errors back off across replicas and replay the same payload', async () => {
    const at = date('2026-02-01T03:00:00Z');
    const id = await due(at);
    await first.scan(at);
    await remove(id);
    const before = calls.length;
    let previousRetryAt;
    for (const status of [429, 503]) {
      submitStatus = status;
      try {
        assert.equal(await first.dispatch(), true);
      } finally {
        submitStatus = undefined;
      }
      const [run] = await runs(id);
      assert.equal(run.status, 'pending');
      assert.equal(run.last_dispatch_error, `vela_http_${status}`);
      if (previousRetryAt) assert.ok(run.available_at - previousRetryAt >= 15_000);
      previousRetryAt = run.available_at;
      assert.equal(await second.dispatch(), false);
      await retry(id);
    }
    assert.equal(await second.dispatch(), true);
    const [run] = await runs(id);
    assert.equal(run.status, 'accepted');
    assert.equal(run.dispatch_attempts, 3);
    assert.deepEqual(calls.slice(before), Array(3).fill(calls[before]));
  });

  for (const fault of ['repeated server errors', 'lost response on final attempt']) {
    await t.test(`${fault} gets a final history lookup without another submission`, async () => {
      const at = date('2026-02-01T04:00:00Z');
      const id = await due(at);
      await first.scan(at);
      await remove(id);
      const before = calls.length;
      try {
        for (let i = 0; i < 5; i++) {
          dropResponse = i === 4 && fault === 'lost response on final attempt';
          submitStatus = dropResponse ? undefined : 503;
          assert.equal(await first.dispatch(), true);
          await retry(id);
        }
        assert.equal(await second.dispatch(), true);
      } finally {
        dropResponse = false;
        submitStatus = undefined;
      }
      assert.equal(calls.length, before + 5);
      const [run] = await runs(id);
      if (fault === 'lost response on final attempt') {
        assert.equal(run.status, 'accepted');
        assert.equal(run.vela_id, requests.get(calls[before].requestId).id);
      } else {
        assert.equal(run.status, 'failed');
        assert.equal(run.failure, 'retry_exhausted:vela_http_503');
      }
      assert.equal(await first.dispatch(), false);
    });
  }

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
