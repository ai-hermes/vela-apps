import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyPage, emptyView, loadPage, startView } from './memories.ts';

const memory = (id, text) => ({ id, collection: 'default', text, createdAt: '2027-01-01T00:00:00Z', expiresAt: '2027-01-31T00:00:00Z' });
const page = (items, nextCursor = null) => ({ memories: items, nextCursor });
const get = (path, reply) => ({ path, reply });

function mockFetch(t, steps) {
  const fetch = t.mock.method(globalThis, 'fetch', async (path) => {
    const step = steps.shift();
    assert.ok(step, `Unexpected fetch to ${path}`);
    assert.equal(path, step.path);
    return step.reply();
  });
  t.after(() => {
    fetch.mock.restore();
    assert.equal(steps.length, 0, 'Every expected fetch should occur');
  });
}

const load = async (view, cursor) => applyPage(view, await loadPage(view, cursor));

test('retry after a failed search starts from the search first page, not the list cursor', async (t) => {
  const listItem = memory('list-1', 'list item');
  const hit = memory('hit-1', 'x hit');
  mockFetch(t, [
    get('/api/memories', () => Response.json(page([listItem], 'LIST_CURSOR'))),
    get('/api/memories/search?q=x', () => { throw new TypeError('network'); }),
    get('/api/memories/search?q=x', () => Response.json(page([hit], 'SEARCH_CURSOR'))),
  ]);
  const list = await load(emptyView, null);
  assert.equal(list.cursor, 'LIST_CURSOR');
  assert.deepEqual(list.items.map(({ id }) => id), ['list-1']);

  const base = startView('x');
  await assert.rejects(loadPage(base, null), /network/);
  // The retry button reloads the pending view from its own cursor (null).
  const retried = await load(base, base.cursor);
  assert.equal(retried.term, 'x');
  assert.deepEqual(retried.items.map(({ id }) => id), ['hit-1']);
  assert.equal(retried.cursor, 'SEARCH_CURSOR');
});

test('retry after a failed clear-search starts from the list first page, not the search cursor', async (t) => {
  const hit = memory('hit-1', 'x hit');
  const listItem = memory('list-1', 'list item');
  mockFetch(t, [
    get('/api/memories/search?q=x', () => Response.json(page([hit], 'SEARCH_CURSOR'))),
    get('/api/memories', () => { throw new TypeError('network'); }),
    get('/api/memories', () => Response.json(page([listItem], 'LIST_CURSOR'))),
  ]);
  const search = await load(startView('x'), null);
  assert.equal(search.cursor, 'SEARCH_CURSOR');

  const base = startView('');
  await assert.rejects(loadPage(base, null), /network/);
  const retried = await load(base, base.cursor);
  assert.equal(retried.term, '');
  assert.deepEqual(retried.items.map(({ id }) => id), ['list-1']);
  assert.equal(retried.cursor, 'LIST_CURSOR');
});

test('load-more appends within one query and a failed page retries the same cursor', async (t) => {
  const first = memory('m1', 'one');
  const second = memory('m2', 'two');
  mockFetch(t, [
    get('/api/memories', () => Response.json(page([first], 'C2'))),
    get('/api/memories?cursor=C2', () => { throw new TypeError('network'); }),
    get('/api/memories?cursor=C2', () => Response.json(page([second]))),
  ]);
  const view = await load(emptyView, null);
  assert.deepEqual(view.items.map(({ id }) => id), ['m1']);
  await assert.rejects(loadPage(view, view.cursor), /network/);
  const next = await load(view, view.cursor);
  assert.deepEqual(next.items.map(({ id }) => id), ['m1', 'm2']);
  assert.equal(next.cursor, null);
});

test('a memory deleted while load-more is in flight does not reappear', async (t) => {
  const first = memory('m1', 'one');
  const second = memory('m2', 'two');
  const third = memory('m3', 'three');
  const release = Promise.withResolvers();
  mockFetch(t, [
    get('/api/memories', () => Response.json(page([first, second], 'C2'))),
    get('/api/memories?cursor=C2', async () => { await release.promise; return Response.json(page([third])); }),
  ]);
  let view = await load(emptyView, null);
  assert.deepEqual(view.items.map(({ id }) => id), ['m1', 'm2']);

  const pending = loadPage(view, view.cursor); // "Load more" request still in flight
  // A delete of m1 completes before the page response arrives.
  view = { ...view, items: view.items.filter(({ id }) => id !== 'm1') };
  release.resolve();
  view = applyPage(view, await pending);
  assert.deepEqual(view.items.map(({ id }) => id), ['m2', 'm3']);
  assert.equal(view.cursor, null);
});

test('a slower page from a superseded query does not overwrite the current view', async (t) => {
  const stale = memory('stale-1', 'old hit');
  const fresh = memory('list-1', 'current item');
  const release = Promise.withResolvers();
  mockFetch(t, [
    get('/api/memories/search?q=x', async () => { await release.promise; return Response.json(page([stale])); }),
    get('/api/memories', () => Response.json(page([fresh]))),
  ]);
  const pending = loadPage(startView('x'), null);
  // The user clears the search and loads the list before the search responds.
  let view = await load(startView(''), null);
  release.resolve();
  view = applyPage(view, await pending);
  assert.equal(view.term, '');
  assert.deepEqual(view.items.map(({ id }) => id), ['list-1']);
});
