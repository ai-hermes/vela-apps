import assert from 'node:assert/strict';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { createVela, VelaError } from '../src/vela.js';
import { Pool } from 'pg';
import { configureFeishu, deliveryWorker, feishuRoute } from '../src/feishu.js';
import { callbackPath, callbackRoute } from '../src/notifications.js';
import { scheduleTransaction, withOwner } from '../src/scheduler.js';
import { createSessions, migrate } from '../src/store.js';

test('signed Feishu DMs share web sessions and scheduled results', async t => {
  const pool = new Pool({ connectionString: process.env.PERSONAL_TEST_DATABASE_URL });
  t.after(() => pool.end());
  await migrate(pool);
  const appId = randomUUID();
  const tenantId = 'test';
  const agentId = randomUUID();
  const user = { issuer: 'test', subject: 'alice' };
  const sends = [];
  let offline = false;
  const env = {
    PERSONAL_FEISHU_APP_ID: appId, PERSONAL_FEISHU_APP_SECRET: 'fake',
    PERSONAL_FEISHU_VERIFICATION_TOKEN: 'test', PERSONAL_FEISHU_ENCRYPT_KEY: 'key',
    PERSONAL_FEISHU_BINDINGS: JSON.stringify([{ openId: 'ou_a', subject: user.subject }]),
  };
  const feishu = configureFeishu(env, async (url, init) => {
    if (url.endsWith('/internal')) return Response.json({ code: 0, tenant_access_token: 'fake', expire: 7200 });
    assert.ok(url.endsWith('receive_id_type=open_id'));
    sends.push(JSON.parse(init.body));
    return Response.json({ code: offline ? 1 : 0 });
  });
  const options = { tenantId, agentId, feishu, issuerId: user.issuer, callbackSecret: 'test' };
  const sessions = createSessions(pool, options);
  const requests = new Map();
  let pending = false;
  const vela = {
    async assertDedicated() {},
    async submit(payload) {
      const request = { ...payload, id: randomUUID(), status: pending ? 'queued' : 'completed', answer: { text: 'hello' } };
      requests.set(request.id, request);
      return { request };
    },
    async request(id) { return { request: requests.get(id) }; },
  };
  const inputs = [];
  vela.input = async (id, body) => inputs.push({ id, body });
  const incoming = feishuRoute(pool, options, vela);
  const callback = callbackRoute(pool, options, vela);
  const work = deliveryWorker(pool, options, sessions, vela);
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    try {
      if (!await incoming(req, res, url)) await callback(req, res, url);
    } catch (e) {
      res.writeHead(e.status ?? 500).end();
    }
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const base = 'http://127.0.0.1:' + server.address().port;
  const stamp = String(Math.floor(Date.now() / 1000));
  async function dm({ sender = 'ou_a', type = 'p2p', app = appId, event = 'e', id = 'm', tamper = false } = {}) {
    const body = JSON.stringify({ schema: '2.0', header: { app_id: app, event_type: 'im.message.receive_v1', event_id: event },
      event: { sender: { sender_type: 'user', sender_id: { open_id: sender } },
        message: { message_id: id, message_type: 'text', chat_type: type, content: '{"text":"hi"}' } } });
    return postEvent(body, tamper);
  }
  async function postEvent(body, tamper) {
    return (await fetch(base + '/api/feishu/events', { method: 'POST', body: tamper ? body + ' ' : body, headers: {
      'X-Lark-Request-Timestamp': stamp, 'X-Lark-Request-Nonce': 'nonce',
      'X-Lark-Signature': createHash('sha256').update(stamp + 'noncekey' + body).digest('hex'),
    } })).status;
  }
  assert.equal(await dm(), 403); // Binding alone cannot provision a web user.
  const first = await sessions.current(user);
  assert.equal(await dm({ tamper: true }), 401);
  assert.equal(await dm({ app: 'other' }), 401);
  assert.equal(await dm({ sender: 'ou_b' }), 403);
  assert.equal(await dm({ type: 'group', event: 'group' }), 200);
  assert.equal(await work(), false);
  assert.deepEqual(await Promise.all([dm(), dm(), dm({ event: 'retry' })]), [200, 200, 200]);
  assert.equal(await work(), true);
  assert.equal(await work(), false);
  assert.equal(requests.size, 1);
  const [request] = requests.values();
  assert.equal(request.aggregateId, first.aggregateId);
  assert.equal(request.prompt, 'hi');
  assert.equal(sends[0].receive_id, 'ou_a');
  assert.equal(JSON.parse(sends[0].content).text, 'hello');
  const { aggregateId } = await sessions.rotate(user, first.aggregateId, async () => false);
  pending = true;
  assert.equal(await dm({ event: 'new', id: 'new' }), 200);
  await work();
  const delayed = [...requests.values()].at(-1);
  assert.equal(delayed.aggregateId, aggregateId);
  assert.equal(sends.length, 1);
  delayed.status = 'completed';
  await sessions.rotate(user, aggregateId, async () => false);
  await pool.query('UPDATE personal_agent.feishu_jobs SET available_at = now() WHERE vela_id = $1', [delayed.id]);
  assert.equal(await deliveryWorker(pool, options, sessions, vela)(), true);
  assert.equal(requests.size, 2);
  assert.equal(sends.length, 2);
  assert.equal(sends[1].receive_id, 'ou_a');

  const run = randomUUID();
  await scheduleTransaction(pool, db => db.query(`INSERT INTO personal_agent.schedule_runs
    (schedule_id, scheduled_at, tenant_id, agent_id, aggregate_id, request_id, prompt, callback_url)
    VALUES ($1, now(), $2, $3, $4, $5, 'brief', 'test')`, [randomUUID(), tenantId, agentId, aggregateId, run]));
  const scheduled = { tenantId, agentId, aggregateId, id: randomUUID(), requestId: aggregateId + ':' + run };
  requests.set(scheduled.id, { ...scheduled, status: 'completed', answer: { text: 'briefing' } });
  const event = 'request.completed';
  const id = randomUUID();
  const body = JSON.stringify({ id, event, occurredAt: new Date(), request: scheduled });
  const headers = { 'content-type': 'application/json', 'x-vela-timestamp': stamp, 'x-vela-event': event,
    'x-vela-endpoint-id': randomUUID(), 'x-vela-delivery-id': id,
    'x-vela-signature': 'v1=' + createHmac('sha256', 'test').update(stamp + '.' + body).digest('hex') };
  for (let i = 0; i < 2; i++) assert.equal((await fetch(base + callbackPath, { method: 'POST', headers, body })).status, 204);
  offline = true;
  await assert.rejects(work(), /Feishu API/);
  const web = await withOwner(pool, options, user, db => db.query('SELECT result FROM personal_agent.notifications'));
  assert.deepEqual(web.rows, [{ result: { text: 'briefing' } }]);
  offline = false;
  await pool.query('UPDATE personal_agent.feishu_jobs SET available_at = now() WHERE id = $1', [sends.at(-1).uuid]);
  assert.equal(await work(), true);
  assert.equal(await work(), false);
  assert.deepEqual(sends[2], sends[3]);
  assert.equal(sends[3].receive_id, 'ou_a');
  assert.equal(JSON.parse(sends[3].content).text, 'briefing');

  async function pendingJobs() {
    const { rows } = await pool.query(`SELECT id FROM personal_agent.feishu_jobs
      WHERE app_id = $1 AND available_at IS NOT NULL`, [appId]);
    return rows;
  }

  await t.test('permanent errors end the job, including conflicts on a current session', async () => {
    for (const status of [400, 403, 404, 409]) {
      const id = 'failure-' + status;
      await dm({ event: id, id });
      const reject = async () => { throw new VelaError(status, 'private details', 'vela_http_' + status); };
      const worker = deliveryWorker(pool, options, sessions, { ...vela, [status === 404 ? 'request' : 'submit']: reject });
      const before = sends.length;
      assert.equal(await worker(), true);
      assert.equal(sends.length, before + 1);
      assert.equal(JSON.parse(sends.at(-1).content).text, 'Request failed. See Personal Agent for details.');
      assert.deepEqual(await pendingJobs(), []);
    }
  });

  await t.test('signed tool cards authorize the current owner and serialize clicks per pending input', async t => {
    const id = randomUUID();
    await dm({ event: id, id });
    await work();
    const request = [...requests.values()].at(-1);
    const pending = { kind: 'tool_approval', id: 'pi_1', name: 'reply', summary: 'Reply to #123',
      deadlineAt: new Date(Date.now() + 60000).toISOString() };
    Object.assign(request, { status: 'admitted', waiting: true, pendingInputs: [
      pending, { ...pending, id: 'pi_2' }, { ...pending, id: 'pi_3' }, { ...pending, kind: 'budget', id: 'other' },
    ] });
    async function poll() {
      await pool.query('UPDATE personal_agent.feishu_jobs SET available_at = now() WHERE vela_id = $1', [request.id]);
      assert.equal(await work(), true);
    }
    const before = sends.length;
    offline = true;
    await assert.rejects(poll(), /Feishu API/);
    offline = false;
    await poll();
    await poll();
    assert.equal(sends.length, before + 4);
    assert.deepEqual(sends[before], sends[before + 1]);
    const cards = sends.slice(before + 1).map(message => {
      assert.equal(message.receive_id, 'ou_a');
      assert.equal(message.msg_type, 'interactive');
      const [label, approve, reject] = JSON.parse(message.content).body.elements;
      assert.match(label.text.content, /Reply to #123/);
      return [approve, reject].map(button => button.behaviors[0].value);
    });
    const click = (value, openId = 'ou_a', tamper = false, eventId = randomUUID()) => postEvent(JSON.stringify({
      schema: '2.0', header: { event_id: eventId, app_id: appId, event_type: 'card.action.trigger' },
      event: { operator: { open_id: openId }, action: { tag: 'button', value } },
    }), tamper);
    const [[approve, reject], [stale], [, deny]] = cards;
    assert.equal(await click(approve, 'ou_a', true), 401);
    feishu.byOpenId.set('ou_b', 'bob');
    assert.equal(await click(approve, 'ou_b'), 403);
    feishu.byOpenId.set('ou_a', 'bob');
    assert.equal(await click(reject), 403);
    feishu.byOpenId.set('ou_a', user.subject);
    request.pendingInputs[1].expiresAt = new Date(Date.now() - 1000).toISOString();
    assert.equal(await click(stale), 409);
    delete request.pendingInputs[1].expiresAt;
    request.pendingInputs[1].deadlineAt = new Date(0).toISOString();
    assert.equal(await click(stale), 409);
    request.pendingInputs.splice(1, 1);
    assert.equal(await click(stale), 409);
    assert.deepEqual(inputs, []);
    const eventId = randomUUID();
    assert.deepEqual(await Promise.all([click(approve), click(approve), click(approve, 'ou_a', false, eventId)]),
      [200, 200, 200]);
    assert.equal(await click(approve, 'ou_a', false, eventId), 200);
    assert.equal(await click(reject), 200);
    assert.equal(await click(deny), 200);
    assert.deepEqual(inputs, [
      { id: request.id, body: { idempotencyKey: approve.business_id, target: 'pi_1', kind: 'approve', payload: {} } },
      { id: request.id, body: { idempotencyKey: deny.business_id, target: 'pi_3', kind: 'reject', payload: {} } },
    ]);
    const latestApprove = () => JSON.parse(sends.at(-1).content).body.elements[1].behaviors[0].value;
    await t.test('reopened wait gets a new card and key while old clicks remain inert', async () => {
      const count = sends.length;
      request.pendingInputs = [pending];
      request.updatedAt = new Date(Date.now() + 1).toISOString();
      pending.lastRejection = 'runtime rejected the input';
      await poll();
      await poll();
      assert.equal(sends.length, count + 1);
      const retry = latestApprove();
      assert.notEqual(retry.business_id, approve.business_id);
      assert.equal(await click(approve), 200);
      assert.equal(await click(retry), 200);
      assert.equal(await click(retry), 200);
      assert.equal(inputs.length, 3);
      assert.equal(inputs.at(-1).body.target, pending.id);
      assert.equal(inputs.at(-1).body.idempotencyKey, retry.business_id);
    });

    await t.test('a second reopen with identical rejection text issues a third key', async () => {
      const second = latestApprove();
      const count = sends.length;
      const { rows: [row] } = await pool.query(
        'SELECT decided_at FROM personal_agent.feishu_approvals WHERE id = $1', [second.business_id]);
      request.updatedAt = row.decided_at.toISOString();
      await poll();
      assert.equal(sends.length, count);
      request.updatedAt = new Date(row.decided_at.getTime() + 1).toISOString();
      await poll();
      await poll();
      assert.equal(sends.length, count + 1);
      const third = latestApprove();
      assert.equal(new Set([approve, second, third].map(value => value.business_id)).size, 3);
      assert.equal(await click(second), 200);
      assert.equal(await click(third), 200);
      assert.equal(await click(third), 200);
      assert.equal(inputs.length, 4);
      assert.equal(inputs.at(-1).body.idempotencyKey, third.business_id);
      assert.equal(inputs.at(-1).body.target, pending.id);
    });

    await t.test('unverifiable reopen sends one fallback notice', async () => {
      delete request.updatedAt;
      await pool.query(`UPDATE personal_agent.feishu_approvals SET decided_at = now() - interval '1 minute'
        WHERE id = $1`, [latestApprove().business_id]);
      const count = sends.length;
      await poll();
      await poll();
      assert.equal(sends.length, count + 1);
      assert.match(JSON.parse(sends.at(-1).content).text, /needs your input in Personal Agent/);
      request.pendingInputs = [];
    });

    await t.test('permanent input rejection commits and offers a fresh attempt', async () => {
      request.pendingInputs.push({ kind: 'tool_approval', id: 'pi_4', name: 'write' });
      await poll();
      const first = latestApprove();
      const count = sends.length;
      const original = vela.input;
      let attempts = 0;
      vela.input = async () => {
        attempts++;
        throw new VelaError(403, 'denied by policy', 'vela_http_403');
      };
      try {
        assert.equal(await click(first), 200);
        assert.equal(await click(first), 200);
        assert.equal(attempts, 1);
      } finally {
        vela.input = original;
      }
      await poll();
      await poll();
      assert.equal(sends.length, count + 1);
      const retry = latestApprove();
      assert.notEqual(retry.business_id, first.business_id);
      assert.equal(await click(first), 200);
      assert.equal(await click(retry), 200);
      assert.equal(inputs.length, 5);
      assert.equal(inputs.at(-1).body.target, 'pi_4');
      assert.equal(inputs.at(-1).body.idempotencyKey, retry.business_id);
    });

    request.status = 'completed';
    await poll();
    assert.equal(JSON.parse(sends.at(-1).content).text, 'hello');
    assert.deepEqual(await pendingJobs(), []);
  });

  await t.test('waiting directs the owner to Personal Agent and stops polling', async () => {
    for (const state of [{ status: 'waiting' }, { status: 'admitted', waiting: true }]) {
      await dm({ event: state.status, id: state.status });
      const worker = deliveryWorker(pool, options, sessions, { ...vela,
        async request(id) { return { request: { ...requests.get(id), ...state } }; },
      });
      assert.equal(await worker(), true);
      assert.match(JSON.parse(sends.at(-1).content).text, /needs your input in Personal Agent/);
      assert.deepEqual(await pendingJobs(), []);
    }
  });

  await t.test('scheduled waits send one card and leave the final notification to the callback', async () => {
    const runId = randomUUID();
    await scheduleTransaction(pool, db => db.query(`INSERT INTO personal_agent.schedule_runs
      (schedule_id, scheduled_at, tenant_id, agent_id, aggregate_id, request_id, prompt, callback_url)
      VALUES ($1, now(), $2, $3, $4, $5, 'brief', 'test')`, [randomUUID(), tenantId, agentId, aggregateId, runId]));
    const request = { ...scheduled, id: randomUUID(), requestId: aggregateId + ':' + runId,
      status: 'admitted', waiting: true, pendingInputs: [{ kind: 'tool_approval', id: 'pi_1', name: 'post' }] };
    requests.set(request.id, request);
    for (let i = 0; i < 2; i++) {
      const id = randomUUID();
      const event = 'request.waiting';
      const body = JSON.stringify({ id, event, occurredAt: new Date(), request });
      const signature = 'v1=' + createHmac('sha256', 'test').update(stamp + '.' + body).digest('hex');
      assert.equal((await fetch(base + callbackPath, { method: 'POST', body, headers: {
        ...headers, 'x-vela-event': event, 'x-vela-delivery-id': id, 'x-vela-signature': signature,
      } })).status, 204);
    }
    assert.equal((await pendingJobs()).length, 1);
    const before = sends.length;
    await work();
    assert.equal(sends.at(-1).msg_type, 'interactive');
    request.status = 'completed';
    await pool.query('UPDATE personal_agent.feishu_jobs SET available_at = now() WHERE vela_id = $1', [request.id]);
    await work();
    assert.equal(sends.length, before + 1);
    assert.deepEqual(await pendingJobs(), []);
  });

  await t.test('retryable errors preserve the lease and a failed notice send never resubmits', async () => {
    await dm({ event: 'quota', id: 'quota' });
    let attempts = 0;
    const worker = deliveryWorker(pool, options, sessions, { ...vela, async submit() {
      attempts++;
      if (attempts === 1) throw new VelaError(429, 'quota', 'vela_http_429', true);
      throw new VelaError(400, 'invalid', 'vela_http_400');
    } });
    const before = sends.length;
    await assert.rejects(worker(), /quota/);
    assert.equal(sends.length, before);
    const [{ id }] = await pendingJobs();
    const retry = () => pool.query('UPDATE personal_agent.feishu_jobs SET available_at = now() WHERE id = $1', [id]);
    await retry();
    offline = true;
    await assert.rejects(worker(), /Feishu API/);
    offline = false;
    await retry();
    assert.equal(await worker(), true);
    assert.equal(attempts, 2);
    assert.deepEqual(sends.at(-1), sends.at(-2));
    assert.deepEqual(await pendingJobs(), []);
  });
});

test('Vela input uses the tenant endpoint with an unmodified approval payload', async t => {
  let received;
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    received = [req.method, req.url, req.headers.authorization, JSON.parse(body)];
    res.writeHead(202).end('{"delivery":"queued"}');
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const vela = createVela({ velaUrl: 'http://127.0.0.1:' + server.address().port, tenantKey: 'tenant' });
  const id = randomUUID();
  const body = { target: 'pi_1', kind: 'approve', payload: {}, idempotencyKey: randomUUID() };
  await vela.input(id, body, performance.now() + 2400);
  assert.deepEqual(received, ['POST', `/v1/requests/${id}/input`, 'Bearer tenant', body]);
});
