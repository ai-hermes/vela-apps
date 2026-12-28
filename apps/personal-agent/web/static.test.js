import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { createApp } from '../src/app.js';

const navigation = { Accept: 'text/html', 'Sec-Fetch-Mode': 'navigate' };

test('the built SPA and its assets leave service routes in control', async (t) => {
  const local = new URL('http://127.0.0.1');
  const server = createApp(null, { publicUrl: local, issuer: local }).listen(0, '127.0.0.1');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  const request = (path, options) => fetch(new URL(path, origin), { headers: navigation, ...options });
  const entry = await request('/');
  assert.equal(entry.status, 200);
  assert.match(entry.headers.get('content-type'), /^text\/html/);
  const html = await entry.text();
  assert.equal(await (await request('/signed-out')).text(), html);
  const assets = [...html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map(([, path]) => path);
  assert.equal(assets.length, 2);
  for (const path of assets) {
    const response = await request(path);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), path.endsWith('.js') ? /^text\/javascript/ : /^text\/css/);
    assert.match(response.headers.get('cache-control'), /immutable/);
    assert.ok((await response.arrayBuffer()).byteLength > 0);
    const head = await request(path, { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(await head.text(), '');
  }
  const routes = {
    '/api/sessions': [401, 'login required'],
    '/auth/session': [401, 'login required'],
    '/auth/callback': [400, 'invalid login flow'],
    '/auth/missing': [404, 'route not found'],
    '/healthz': [200, 'ok'],
    '/assets/missing-hash.js': [404, 'route not found'],
    '/assets/%2e%2e%2findex.html': [404, 'route not found'],
  };
  for (const [path, [status, detail]] of Object.entries(routes)) {
    const response = await request(path);
    assert.equal(response.status, status, path);
    assert.deepEqual(await response.json(), status === 200 ? { status: detail } : { error: detail }, path);
  }
  const mcp = await request('/mcp');
  assert.equal(mcp.status, 405);
  assert.deepEqual(await mcp.json(), { jsonrpc: '2.0', id: null, error: { code: -32000, message: 'MCP requires POST' } });
  assert.equal((await request('/', { method: 'POST' })).status, 404);
});
