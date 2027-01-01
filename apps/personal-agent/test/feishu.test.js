import assert from 'node:assert/strict';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { VelaError } from '../src/vela.js';
import { Pool } from 'pg';
import { configureFeishu, deliveryWorker, feishuRoute } from '../src/feishu.js';
import { callbackPath, callbackRoute } from '../src/notifications.js';
import { withOwner } from '../src/scheduler.js';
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
  const incoming = feishuRoute(pool, options);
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
  await pool.query(`INSERT INTO personal_agent.schedule_runs
    (schedule_id, scheduled_at, tenant_id, agent_id, aggregate_id, request_id, prompt, callback_url)
    VALUES ($1, now(), $2, $3, $4, $5, 'brief', 'test')`, [randomUUID(), tenantId, agentId, aggregateId, run]);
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
