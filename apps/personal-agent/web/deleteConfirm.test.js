import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createWriter } from './api.ts';
import { askDelete, cancelDelete, confirmDelete, idleConfirmation, resolveDelete } from './deleteConfirm.ts';

const memoryId = '0d4a8f02-80c8-4641-9555-78ed6afbc6fe';

test('asking for confirmation targets exactly one memory', () => {
  assert.deepEqual(askDelete(memoryId), { pending: memoryId });
  assert.deepEqual(idleConfirmation, { pending: null });
});

test('cancelling the confirmation sends no delete request', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch');
  const flow = cancelDelete(askDelete(memoryId));
  assert.deepEqual(resolveDelete(flow), { id: null, next: idleConfirmation });
  const deleted = await confirmDelete(createWriter('t'), flow, () => assert.fail('onDeleted must not fire'));
  assert.equal(deleted, false);
  assert.equal(fetch.mock.callCount(), 0);
});

test('a confirmed delete sends exactly one request and reports the id', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async (path, options) => {
    assert.equal(path, '/api/memories/delete');
    assert.equal(options?.method, 'POST');
    assert.equal(options?.headers['X-CSRF-Token'], 't');
    assert.equal(options?.body, JSON.stringify({ ids: [memoryId] }));
    return Response.json({ deleted: 1 });
  });
  const deleted = [];
  const ok = await confirmDelete(createWriter('t'), askDelete(memoryId), (id) => deleted.push(id));
  assert.equal(ok, true);
  assert.deepEqual(deleted, [memoryId]);
  assert.equal(fetch.mock.callCount(), 1);
});

test('after confirming, the flow resets so no second delete is sent', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ deleted: 1 }));
  const flow = askDelete(memoryId);
  assert.equal(await confirmDelete(createWriter('t'), flow, () => {}), true);
  assert.equal(await confirmDelete(createWriter('t'), idleConfirmation, () => {}), false);
  assert.equal(fetch.mock.callCount(), 1);
});
