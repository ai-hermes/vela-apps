import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createWriter, deleteMemories, listMemories, listNotifications, markNotification, replacementSession,
  searchMemories, sessionWasRotated, submitPrompt } from './api.ts';

const original = { aggregateId: 'personal-original', retiredAt: null };
const replacement = { aggregateId: 'personal-replacement', retiredAt: null };
const retired = { ...original, retiredAt: '2026-12-28T00:00:00Z' };
const submission = { session: original, body: { requestId: '695f627c-f221-4030-9473-69662ef78880', prompt: '  Original prompt  ' } };
const path = '/api/sessions/personal-original/requests';
const csrfError = 'invalid CSRF token or origin';
const rotated = 'session has been rotated';
const response = (data, status = 200) => Response.json(data, { status });

function mockFetch(t, steps) {
  const fetch = t.mock.method(globalThis, 'fetch', async (path, options) => {
    const step = steps.shift();
    assert.ok(step, `Unexpected fetch to ${path}`);
    assert.equal(path, step.path);
    assert.equal(options?.method, step.token ? 'POST' : undefined);
    assert.equal(options?.headers['X-CSRF-Token'], step.token);
    assert.equal(options?.body, step.body && JSON.stringify(step.body));
    return step.reply();
  });
  t.after(() => {
    fetch.mock.restore();
    assert.equal(steps.length, 0, 'Every expected fetch should occur');
  });
}

const post = (token, reply) => ({ path, token, body: submission.body, reply });
const sessionToken = (csrfToken) => ({ path: '/auth/session', reply: () => response({ csrfToken }) });
const sessionList = (...sessions) => ({ path: '/api/sessions', reply: () => response({ sessions }) });
const csrfRejected = () => response({ error: csrfError }, 403);

test('an ambiguous submission survives re-login and retries with the same aggregate, UUID and prompt', async (t) => {
  const result = { request: { id: 'accepted', status: 'completed' } };
  mockFetch(t, [
    post('old', () => { throw new TypeError('Response lost'); }),
    post('old', () => response({ error: 'login required' }, 401)),
    post('old', csrfRejected),
    sessionToken('fresh'),
    sessionList(original),
    post('fresh', () => response(result, 202)),
  ]);
  const write = createWriter('old');
  await assert.rejects(submitPrompt(write, submission), /Response lost/);
  await assert.rejects(submitPrompt(write, submission), { status: 401 });
  assert.deepEqual(await submitPrompt(write, submission), result);
});

test('a rotated aggregate opens its replacement without resubmitting to it', async (t) => {
  mockFetch(t, [
    post('old', () => { throw new TypeError('Response lost'); }),
    post('old', csrfRejected),
    sessionToken('fresh'),
    sessionList(replacement, retired),
    post('fresh', () => response({ error: rotated }, 409)),
    sessionList(replacement, retired),
  ]);
  const write = createWriter('old');
  await assert.rejects(submitPrompt(write, submission), /Response lost/);
  await assert.rejects(submitPrompt(write, submission), sessionWasRotated);
  assert.deepEqual(await replacementSession(submission.session), replacement);
});

test('rotation conflicts recover the current conversation, and other conflicts keep their original meaning', async (t) => {
  mockFetch(t, [
    { path: '/api/sessions/personal-original/rotate', token: 'old', reply: () => response({ error: rotated }, 409) },
    sessionList(replacement, retired),
    post('old', () => response({ error: 'request submission already in flight' }, 409)),
  ]);
  const write = createWriter('old');
  await assert.rejects(write('/api/sessions/personal-original/rotate', { session: original }), sessionWasRotated);
  assert.deepEqual(await replacementSession(original), replacement);
  await assert.rejects(submitPrompt(write, submission), (error) => error.status === 409 && !sessionWasRotated(error));
});

test('a different account cannot receive a pending submission or replace the open conversation', async (t) => {
  mockFetch(t, [post('old', csrfRejected), sessionToken('other'), sessionList(replacement), sessionList(replacement)]);
  await assert.rejects(submitPrompt(createWriter('old'), submission), /account changed/);
  await assert.rejects(replacementSession(original), /account changed/);
});

test('CSRF recovery stops when the token is unchanged or the retried write still fails', async (t) => {
  mockFetch(t, [
    post('old', csrfRejected), sessionToken('old'),
    post('old', csrfRejected), sessionToken('fresh'), sessionList(original), post('fresh', csrfRejected),
  ]);
  const write = createWriter('old');
  await assert.rejects(submitPrompt(write, submission), { status: 403, message: csrfError });
  await assert.rejects(submitPrompt(write, submission), { status: 403, message: csrfError });
});

const notification = {
  id: '6de1f153-5e1a-43b2-a842-16775233319a', scheduleId: 'schedule-id', velaRequestId: 'vela-id',
  status: 'completed', result: { text: 'done' }, createdAt: '2027-01-01T00:00:00Z', readAt: null,
  aggregateId: 'personal-session', scheduleCron: '0 9 * * *', scheduleTimezone: 'UTC', schedulePrompt: 'daily',
};
const readPath = `/api/notifications/${notification.id}/read`;
const read = { ...notification, readAt: '2027-01-01T01:00:00Z' };
const page = (key, items, nextCursor = null) => ({ [key]: items, nextCursor });
const get = (path, reply) => ({ path, reply });
const writeStep = (path, token, body, reply) => ({ path, token, body, reply });
const cursorPath = (base, value) => value ? `${base}?${new URLSearchParams({ cursor: value })}` : base;
const notificationsPath = (value) => cursorPath('/api/notifications', value);
const memoriesPath = (value) => cursorPath('/api/memories', value);
const memory = { id: '0d4a8f02-80c8-4641-9555-78ed6afbc6fe', collection: 'default', text: 'Alice likes espresso',
  createdAt: '2027-01-01T00:00:00Z', expiresAt: '2027-01-31T00:00:00Z' };

function mockWrite(t, steps) {
  const fetch = t.mock.method(globalThis, 'fetch', async (path, options) => {
    const step = steps.shift();
    assert.ok(step, `Unexpected fetch to ${path}`);
    assert.equal(path, step.path);
    assert.equal(options?.method, step.token ? 'POST' : undefined);
    assert.equal(options?.headers?.['X-CSRF-Token'], step.token);
    assert.equal(options?.body, step.body && JSON.stringify(step.body));
    return step.reply();
  });
  t.after(() => {
    fetch.mock.restore();
    assert.equal(steps.length, 0, 'Every expected fetch should occur');
  });
}

test('notifications client lists pages and toggles read state', async (t) => {
  mockWrite(t, [
    get(notificationsPath(), () => response(page('notifications', [notification], 'next'))),
    get(notificationsPath('next'), () => response(page('notifications', []))),
    writeStep(readPath, 't', { read: false }, () => response({ notification: { ...notification, readAt: null } })),
    writeStep(readPath, 't', { read: true }, () => response({ notification: read })),
  ]);
  assert.equal((await listNotifications()).notifications[0].id, notification.id);
  assert.deepEqual(await listNotifications('next'), page('notifications', []));
  assert.equal((await markNotification(createWriter('t'), notification.id, false)).notification.readAt, null);
  assert.deepEqual((await markNotification(createWriter('t'), notification.id, true)).notification, read);
});

test('a notification write retries a CSRF refresh with the same read intent', async (t) => {
  mockWrite(t, [
    writeStep(readPath, 'old', { read: true }, () => response({ error: csrfError }, 403)),
    sessionToken('fresh'), sessionList(original),
    writeStep(readPath, 'fresh', { read: true }, () => response({ notification: read })),
  ]);
  assert.deepEqual((await markNotification(createWriter('old'), notification.id, true)).notification, read);
});

test('memories client lists, searches and deletes with cursors', async (t) => {
  mockWrite(t, [
    get(memoriesPath(), () => response(page('memories', [memory], 'next'))),
    get(memoriesPath('next'), () => response(page('memories', []))),
    get('/api/memories/search?q=espresso', () => response(page('memories', [memory]))),
    get('/api/memories/search?q=espresso&cursor=next', () => response(page('memories', []))),
    writeStep('/api/memories/delete', 't', { ids: [memory.id] }, () => response({ deleted: 1 })),
  ]);
  assert.equal((await listMemories()).memories[0].id, memory.id);
  assert.deepEqual(await listMemories('next'), page('memories', []));
  assert.deepEqual(await searchMemories('espresso'), page('memories', [memory]));
  assert.deepEqual(await searchMemories('espresso', 'next'), page('memories', []));
  assert.deepEqual(await deleteMemories(createWriter('t'), [memory.id]), { deleted: 1 });
});
