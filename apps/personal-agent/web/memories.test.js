import assert from 'node:assert/strict';
import { test } from 'node:test';
import { emptyView, loadView, startView } from './memories.ts';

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

test('retry after a failed search starts from the search first page, not the list cursor', async (t) => {
  const listItem = memory('list-1', 'list item');
  const hit = memory('hit-1', 'x hit');
  mockFetch(t, [
    get('/api/memories', () => Response.json(page([listItem], 'LIST_CURSOR'))),
    get('/api/memories/search?q=x', () => { throw new TypeError('network'); }),
    get('/api/memories/search?q=x', () => Response.json(page([hit], 'SEARCH_CURSOR'))),
  ]);
  const list = await loadView(emptyView, null);
  assert.equal(list.cursor, 'LIST_CURSOR');
  assert.deepEqual(list.items.map(({ id }) => id), ['list-1']);

  const base = startView('x');
  await assert.rejects(loadView(base, null), /network/);
  // The retry button reloads the pending view from its own cursor (null).
  const retried = await loadView(base, base.cursor);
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
  const search = await loadView(startView('x'), null);
  assert.equal(search.cursor, 'SEARCH_CURSOR');
  assert.deepEqual(search.items.map(({ id }) => id), ['hit-1']);

  const base = startView('');
  await assert.rejects(loadView(base, null), /network/);
  const retried = await loadView(base, base.cursor);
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
  const view = await loadView(emptyView, null);
  assert.deepEqual(view.items.map(({ id }) => id), ['m1']);
  await assert.rejects(loadView(view, view.cursor), /network/);
  const next = await loadView(view, view.cursor);
  assert.deepEqual(next.items.map(({ id }) => id), ['m1', 'm2']);
  assert.equal(next.cursor, null);
});
