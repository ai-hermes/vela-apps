import assert from 'node:assert/strict';
import { test } from 'node:test';
import { describeSchedule, summarizeResult } from './format.ts';

const base = {
  id: '6de1f153-5e1a-43b2-a842-16775233319a', scheduleId: 'schedule-id', velaRequestId: 'vela-id',
  status: 'completed', result: null, createdAt: '2027-01-01T00:00:00Z', readAt: null,
  aggregateId: 'personal-session', scheduleCron: '0 9 * * *', scheduleTimezone: 'Asia/Kolkata', schedulePrompt: 'daily brief',
};

test('notification display helpers summarize results and describe the source schedule', () => {
  assert.equal(summarizeResult({ text: 'done' }), 'done');
  assert.equal(summarizeResult({ kind: 'actor_failed', reason: 'boom' }), 'actor failed · boom');
  assert.equal(summarizeResult({ kind: 'actor_failed' }), 'actor failed');
  assert.equal(summarizeResult(null), '');
  assert.equal(summarizeResult({}), '');
  assert.equal(describeSchedule(base), '0 9 * * * (Asia/Kolkata) — daily brief');
  assert.equal(describeSchedule({ ...base, schedulePrompt: null }), '0 9 * * * (Asia/Kolkata)');
  assert.equal(describeSchedule({ ...base, scheduleTimezone: null }), '0 9 * * * (UTC) — daily brief');
  assert.equal(describeSchedule({ ...base, scheduleCron: null, scheduleTimezone: null, schedulePrompt: null }), 'Scheduled task');
});
