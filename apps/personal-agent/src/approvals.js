import { createHash, randomUUID } from 'node:crypto';
import { createApprovalCard } from '../../../packages/feishu/index.js';
import { HttpError, uuidPattern } from './http.js';

export async function watchApprovals(db, { feishu, tenantId, agentId, issuerId }, request) {
  if (!feishu || ['completed', 'failed'].includes(request.status)) return;
  const { rows: [owner] } = await db.query(`SELECT u.id, u.subject FROM personal_agent.users u
    JOIN personal_agent.aggregates a ON a.user_id = u.id
    WHERE u.tenant_id = $1 AND u.agent_id = $2 AND u.issuer = $3 AND a.aggregate_id = $4`,
  [tenantId, agentId, issuerId, request.aggregateId]);
  const openId = feishu.bySubject.get(owner?.subject);
  if (!openId) return;
  await db.query(`INSERT INTO personal_agent.feishu_jobs
    (id, app_id, open_id, owner, aggregate_id, vela_id, watched_request)
    VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING`,
  [randomUUID(), feishu.appId, openId, owner.id, request.aggregateId, request.id, request.requestId]);
}

export function waiting(request) {
  return request.status === 'waiting' || (request.waiting && ['queued', 'admitted'].includes(request.status));
}

export function toolApprovals(request) {
  if (!waiting(request)) return [];
  return (request.pendingInputs ?? []).filter(input => input.kind === 'tool_approval' &&
    typeof input.id === 'string' && input.id);
}

function expired(input) {
  return [input.deadlineAt, input.expiresAt].some(value => value != null &&
    !((typeof value === 'number' ? value : Date.parse(value)) > Date.now()));
}

// Preserve the stored fingerprint format. Only the request exposes updatedAt.
function waitState(input) {
  if (input.lastRejection == null) return '';
  return createHash('sha256').update(JSON.stringify([input.lastRejection, null])).digest('hex');
}

export async function sendApprovals(pool, client, job, request, inputs) {
  for (const input of inputs) {
    if (expired(input)) continue;
    const key = [request.id, input.id];
    const state = waitState(input);
    const { rows: [previous] } = await pool.query(`SELECT * FROM personal_agent.feishu_approvals
      WHERE vela_id = $1 AND target = $2 ORDER BY attempt DESC LIMIT 1`, key);
    if (previous && previous.job_id !== job.id) continue;
    let card = previous;
    // A worker can fetch the snapshot before the click and read the row after it.
    // Repeated runtime rejections may have identical text.
    const updated = Date.parse(request.updatedAt);
    const changed = previous?.wait_state !== state;
    const fresh = previous?.decided_at && Number.isFinite(updated)
      ? updated > previous.decided_at.getTime() : changed;
    if (previous?.decision && !fresh) {
      // Allow stale reads to settle. If freshness stays unverifiable, notify once
      // without consuming the job's UUID for its eventual final reply.
      if (previous.fallback_id && (!previous.decided_at || Date.now() - previous.decided_at >= 30_000)) {
        await client.sendText({ receiveIdType: 'open_id', receiveId: job.open_id, uuid: previous.fallback_id,
          text: 'This request needs your input in Personal Agent.' });
        await pool.query('UPDATE personal_agent.feishu_approvals SET fallback_id = NULL WHERE id = $1', [previous.id]);
      }
      continue;
    }
    if (!previous || changed || previous.decision || previous.rejection_status) {
      const attempt = (previous?.attempt ?? 0) + 1;
      const inserted = await pool.query(`INSERT INTO personal_agent.feishu_approvals
        (id, job_id, vela_id, target, attempt, wait_state) VALUES ($1,$2,$3,$4,$5,$6)
        ON CONFLICT DO NOTHING RETURNING *`, [randomUUID(), job.id, ...key, attempt, state]);
      card = inserted.rows[0];
    }
    if (!card || card.job_id !== job.id || card.sent || card.decision) continue;
    const title = card.attempt > 1 ? '上次审批未通过，请重新审批' : '工具审批';
    const text = [title, input.name, input.summary].filter(Boolean).join('\n').slice(0, 2000).toWellFormed();
    await client.sendCard({ receiveIdType: 'open_id', receiveId: job.open_id, uuid: card.id,
      card: createApprovalCard({ businessId: card.id, text }) });
    await pool.query('UPDATE personal_agent.feishu_approvals SET sent = true WHERE id = $1', [card.id]);
  }
}

export async function decide(db, options, vela, event, deadline) {
  const { feishu, tenantId, agentId, issuerId } = options;
  const subject = feishu.byOpenId.get(event.openId);
  if (!subject || !uuidPattern.test(event.businessId)) throw new HttpError(403, 'invalid approval');
  // Serialize different events (including opposite decisions) for the same wait.
  const { rows: [card] } = await db.query(`SELECT c.*, j.aggregate_id, j.watched_request
    FROM personal_agent.feishu_approvals c
    JOIN personal_agent.feishu_jobs j ON j.id = c.job_id AND j.vela_id = c.vela_id
    JOIN personal_agent.users u ON u.id = j.owner
    JOIN personal_agent.aggregates a ON a.user_id = u.id AND a.aggregate_id = j.aggregate_id
    WHERE c.id = $1 AND j.app_id = $2 AND j.open_id = $3 AND u.subject = $4
      AND u.tenant_id = $5 AND u.agent_id = $6 AND u.issuer = $7 FOR UPDATE OF c`,
  [event.businessId, feishu.appId, event.openId, subject, tenantId, agentId, issuerId]);
  if (!card) throw new HttpError(403, 'invalid approval');
  const rejected = { toast: { type: 'error', content: '审批被拒绝，请使用新卡片重试' } };
  if (card.rejection_status) return rejected;
  if (card.decision) return { toast: { type: 'info', content: '该审批已提交' } };
  const { request } = await vela.request(card.vela_id, deadline);
  const input = toolApprovals(request).find(item => item.id === card.target);
  if (request.aggregateId !== card.aggregate_id ||
      request.requestId !== (card.watched_request ?? `${card.aggregate_id}:${card.job_id}`) ||
      !input || expired(input) || waitState(input) !== card.wait_state) throw new HttpError(409, 'approval expired');
  const newer = await db.query(`SELECT 1 FROM personal_agent.feishu_approvals
    WHERE vela_id = $1 AND target = $2 AND attempt > $3`, [card.vela_id, card.target, card.attempt]);
  if (newer.rowCount) throw new HttpError(409, 'approval superseded');
  // Capture the click before submission, since the runtime can reopen before POST returns.
  const decidedAt = new Date();
  // The same key also covers a lost response or rollback after Vela accepted the input.
  try {
    await vela.input(card.vela_id, { idempotencyKey: card.id, target: card.target,
      kind: event.decision, payload: {} }, deadline);
  } catch (error) {
    if (!(error.status >= 400 && error.status < 500) || error.retryable || error.status === 409) throw error;
    // Commit the terminal receipt with the event. The worker will issue a fresh card.
    await db.query('UPDATE personal_agent.feishu_approvals SET rejection_status = $2 WHERE id = $1',
      [card.id, error.status]);
    return rejected;
  }
  await db.query('UPDATE personal_agent.feishu_approvals SET decision = $2, decided_at = $3 WHERE id = $1',
    [card.id, event.decision, decidedAt]);
  return { toast: { type: 'success', content: '已提交审批决定' } };
}
