import { Pool } from 'pg';
import { createApp } from './app.js';
import { configureFeishu, deliveryWorker } from './feishu.js';
import { aggregatePattern, uuidPattern, webUrl } from './http.js';
import { callbackPath, startNotificationRetention } from './notifications.js';
import { createScheduler, poll, startScheduler } from './scheduler.js';
import { createSessions, migrate } from './store.js';
import { createVela } from './vela.js';

function required(name) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}

const allowLoopback = process.env.PERSONAL_ALLOW_HTTP_LOOPBACK === '1';
const issuerId = required('PERSONAL_OIDC_ISSUER');
const actorIssuer = required('PERSONAL_ACTOR_ISSUER');
const options = {
  allowLoopback,
  feishu: configureFeishu(process.env),
  publicUrl: webUrl(required('PERSONAL_PUBLIC_URL'), allowLoopback),
  issuerId, issuer: webUrl(issuerId, allowLoopback),
  clientId: required('PERSONAL_OIDC_CLIENT_ID'),
  clientSecret: required('PERSONAL_OIDC_CLIENT_SECRET'),
  velaUrl: webUrl(required('VELA_URL'), allowLoopback),
  tenantId: required('VELA_TENANT_ID'),
  tenantKey: required('VELA_TENANT_KEY'),
  adminToken: required('VELA_ACTOR_LOOKUP_ADMIN_TOKEN'),
  agentId: required('VELA_PERSONAL_AGENT_ID').toLowerCase(),
  actorIssuer,
  actorAtespace: required('PERSONAL_ACTOR_ATESPACE'),
  actorAudience: process.env.PERSONAL_ACTOR_AUDIENCE || 'vela-personal-memory',
  callbackSecret: process.env.PERSONAL_VELA_CALLBACK_SECRET,
  studioToken: process.env.PERSONAL_STUDIO_TOKEN,
};
webUrl(actorIssuer, allowLoopback);
if (!uuidPattern.test(options.agentId) || !aggregatePattern.test(options.actorAtespace) ||
    options.publicUrl.pathname !== '/' || options.velaUrl.pathname !== '/') {
  throw new Error('Invalid agent ID, atespace, or public/Vela base URL');
}
if (options.callbackSecret !== undefined && (!options.callbackSecret || Buffer.byteLength(options.callbackSecret) > 512)) {
  throw new Error('PERSONAL_VELA_CALLBACK_SECRET must be 1 to 512 bytes');
}
if (options.studioToken !== undefined &&
    (Buffer.byteLength(options.studioToken) < 32 || Buffer.byteLength(options.studioToken) > 512)) {
  throw new Error('PERSONAL_STUDIO_TOKEN must be 32 to 512 bytes');
}
const port = Number(process.env.PORT ?? 8080);
if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid PORT');

const max = Number(process.env.PERSONAL_DATABASE_POOL_MAX ?? 10);
if (!Number.isSafeInteger(max) || max < 1) throw new Error('Invalid PERSONAL_DATABASE_POOL_MAX');
const pool = new Pool({ connectionString: required('PERSONAL_DATABASE_URL'), max, connectionTimeoutMillis: 5000,
  statement_timeout: 5000, idle_in_transaction_session_timeout: 5000 });
pool.on('error', (error) => console.error('personal-agent idle database connection failed', error.code ?? error.name));
await migrate(pool);
const server = createApp(pool, options);
server.listen(port, process.env.HOST ?? '127.0.0.1', () => console.log(`personal-agent listening on ${server.address().port}`));
const stopFeishu = options.feishu && poll(deliveryWorker(pool, options, createSessions(pool, options), createVela(options)));
const stopNotificationRetention = startNotificationRetention(pool);
const stopScheduler = options.callbackSecret ? startScheduler(createScheduler(pool, {
  ...options, callbackUrl: new URL(callbackPath, options.publicUrl).href,
}, createSessions(pool, options), createVela(options))) : undefined;
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, async () => {
    await Promise.all([stopFeishu?.(), stopScheduler?.(), stopNotificationRetention(), new Promise((done) => server.close(done))]);
    await pool.end();
  });
}
