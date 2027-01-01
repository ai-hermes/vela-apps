CREATE SCHEMA IF NOT EXISTS personal_agent;

CREATE TABLE IF NOT EXISTS personal_agent.login_flows (
  state text PRIMARY KEY,
  binding_hash text NOT NULL,
  verifier text NOT NULL,
  nonce text NOT NULL,
  expires_at timestamptz NOT NULL
);

CREATE TABLE IF NOT EXISTS personal_agent.logins (
  token_hash text PRIMARY KEY,
  issuer text NOT NULL,
  subject text NOT NULL,
  csrf text NOT NULL,
  expires_at timestamptz NOT NULL
);

CREATE TABLE IF NOT EXISTS personal_agent.users (
  id uuid PRIMARY KEY,
  tenant_id text NOT NULL,
  agent_id uuid NOT NULL,
  issuer text NOT NULL,
  subject text NOT NULL,
  UNIQUE (tenant_id, agent_id, issuer, subject),
  UNIQUE (tenant_id, agent_id, id)
);

CREATE TABLE IF NOT EXISTS personal_agent.aggregates (
  tenant_id text NOT NULL,
  agent_id uuid NOT NULL,
  aggregate_id text NOT NULL,
  user_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  retired_at timestamptz,
  PRIMARY KEY (tenant_id, agent_id, aggregate_id),
  FOREIGN KEY (tenant_id, agent_id, user_id) REFERENCES personal_agent.users (tenant_id, agent_id, id)
);

ALTER TABLE personal_agent.aggregates ADD COLUMN IF NOT EXISTS submission_revision bigint NOT NULL DEFAULT 0;

CREATE UNIQUE INDEX IF NOT EXISTS one_current_aggregate
  ON personal_agent.aggregates (user_id) WHERE retired_at IS NULL;
CREATE INDEX IF NOT EXISTS user_aggregate_history
  ON personal_agent.aggregates (user_id, created_at DESC, aggregate_id DESC);

CREATE TABLE IF NOT EXISTS personal_agent.submissions (
  tenant_id text NOT NULL,
  agent_id uuid NOT NULL,
  aggregate_id text NOT NULL,
  request_id uuid NOT NULL,
  prompt_hash text NOT NULL,
  attempt_id uuid,
  lease_until timestamptz,
  PRIMARY KEY (tenant_id, agent_id, aggregate_id, request_id),
  FOREIGN KEY (tenant_id, agent_id, aggregate_id)
    REFERENCES personal_agent.aggregates (tenant_id, agent_id, aggregate_id),
  CHECK ((attempt_id IS NULL) = (lease_until IS NULL))
);

CREATE INDEX IF NOT EXISTS submission_leases
  ON personal_agent.submissions (tenant_id, agent_id, aggregate_id, lease_until)
  WHERE lease_until IS NOT NULL;

CREATE TABLE IF NOT EXISTS personal_agent.memories (
  user_id uuid NOT NULL,
  id uuid NOT NULL,
  collection text NOT NULL,
  text text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (user_id, id),
  FOREIGN KEY (user_id) REFERENCES personal_agent.users (id)
);

CREATE INDEX IF NOT EXISTS user_memory_recall
  ON personal_agent.memories (user_id, collection, created_at DESC, id DESC);
ALTER TABLE personal_agent.memories ENABLE ROW LEVEL SECURITY;
ALTER TABLE personal_agent.memories FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS memory_owner ON personal_agent.memories;
CREATE POLICY memory_owner ON personal_agent.memories
  USING (user_id::text = current_setting('personal_agent.memory_user', true));

CREATE TABLE IF NOT EXISTS personal_agent.schedules (
  id uuid PRIMARY KEY,
  tenant_id text NOT NULL,
  agent_id uuid NOT NULL,
  owner uuid NOT NULL,
  cron text NOT NULL,
  timezone text NOT NULL,
  prompt text NOT NULL,
  enabled boolean NOT NULL,
  next_run_at timestamptz NOT NULL,
  FOREIGN KEY (tenant_id, agent_id, owner) REFERENCES personal_agent.users (tenant_id, agent_id, id)
);
CREATE INDEX IF NOT EXISTS schedules_owner ON personal_agent.schedules (owner, id);
CREATE INDEX IF NOT EXISTS schedules_due
  ON personal_agent.schedules (tenant_id, agent_id, next_run_at, id) WHERE enabled;
ALTER TABLE personal_agent.schedules ENABLE ROW LEVEL SECURITY;
ALTER TABLE personal_agent.schedules FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS schedule_owner ON personal_agent.schedules;
CREATE POLICY schedule_owner ON personal_agent.schedules
  USING (owner::text = current_setting('personal_agent.schedule_owner', true));
DROP POLICY IF EXISTS schedule_worker ON personal_agent.schedules;
CREATE POLICY schedule_worker ON personal_agent.schedules
  USING (tenant_id = current_setting('personal_agent.scheduler_tenant', true)
    AND agent_id::text = current_setting('personal_agent.scheduler_agent', true));

CREATE TABLE IF NOT EXISTS personal_agent.schedule_runs (
  schedule_id uuid NOT NULL,
  scheduled_at timestamptz NOT NULL,
  skipped_from timestamptz CHECK (skipped_from < scheduled_at),
  tenant_id text NOT NULL,
  agent_id uuid NOT NULL,
  aggregate_id text NOT NULL,
  request_id uuid NOT NULL UNIQUE,
  prompt text NOT NULL,
  callback_url text NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'failed')),
  vela_id uuid,
  failure text,
  attempt_id uuid,
  available_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (schedule_id, scheduled_at),
  FOREIGN KEY (tenant_id, agent_id, aggregate_id)
    REFERENCES personal_agent.aggregates (tenant_id, agent_id, aggregate_id)
);
ALTER TABLE personal_agent.schedule_runs
  ADD COLUMN IF NOT EXISTS dispatch_attempts integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS last_dispatch_error text;
CREATE INDEX IF NOT EXISTS schedule_runs_pending
  ON personal_agent.schedule_runs (tenant_id, agent_id, available_at, request_id) WHERE status = 'pending';

CREATE TABLE IF NOT EXISTS personal_agent.callback_receipts (
  tenant_id text NOT NULL,
  agent_id uuid NOT NULL,
  delivery_id uuid NOT NULL,
  PRIMARY KEY (tenant_id, agent_id, delivery_id)
);

CREATE TABLE IF NOT EXISTS personal_agent.notifications (
  id uuid PRIMARY KEY,
  owner uuid NOT NULL REFERENCES personal_agent.users (id),
  schedule_id uuid NOT NULL,
  vela_request_id uuid NOT NULL,
  status text NOT NULL CHECK (status IN ('completed', 'failed')),
  result jsonb,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  read_at timestamptz,
  UNIQUE (owner, vela_request_id)
);
CREATE INDEX IF NOT EXISTS notifications_owner_created
  ON personal_agent.notifications (owner, created_at DESC, id DESC);
ALTER TABLE personal_agent.notifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE personal_agent.notifications FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS notification_owner ON personal_agent.notifications;
CREATE POLICY notification_owner ON personal_agent.notifications
  USING (owner::text = current_setting('personal_agent.schedule_owner', true));

-- Preserve pre-retention notifications in the run ledger before allowing pruning.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_attribute
    WHERE attrelid = 'personal_agent.schedule_runs'::regclass AND attname = 'notification_recorded' AND NOT attisdropped) THEN
    ALTER TABLE personal_agent.schedule_runs ADD COLUMN notification_recorded boolean NOT NULL DEFAULT false;
    ALTER TABLE personal_agent.notifications NO FORCE ROW LEVEL SECURITY;
    UPDATE personal_agent.schedule_runs r SET notification_recorded = true
      FROM personal_agent.notifications n, personal_agent.aggregates a
      WHERE (a.tenant_id, a.agent_id, a.aggregate_id) = (r.tenant_id, r.agent_id, r.aggregate_id)
        AND (n.owner, n.vela_request_id) = (a.user_id, r.vela_id);
    ALTER TABLE personal_agent.notifications FORCE ROW LEVEL SECURITY;
  END IF;
END $$;

ALTER TABLE personal_agent.callback_receipts
  ADD COLUMN IF NOT EXISTS expires_at timestamptz NOT NULL DEFAULT (statement_timestamp() + interval '2160 hours');
CREATE INDEX IF NOT EXISTS callback_receipts_expiry
  ON personal_agent.callback_receipts (expires_at, tenant_id, agent_id, delivery_id);
CREATE INDEX IF NOT EXISTS notifications_expiry ON personal_agent.notifications (created_at, id);

DROP POLICY IF EXISTS notification_retention_select ON personal_agent.notifications;
CREATE POLICY notification_retention_select ON personal_agent.notifications FOR SELECT
  USING (current_setting('personal_agent.notification_cleanup', true) = 'on'
    AND created_at <= now() - interval '2160 hours');
DROP POLICY IF EXISTS notification_retention_delete ON personal_agent.notifications;
CREATE POLICY notification_retention_delete ON personal_agent.notifications FOR DELETE
  USING (current_setting('personal_agent.notification_cleanup', true) = 'on'
    AND created_at <= now() - interval '2160 hours');

CREATE TABLE IF NOT EXISTS personal_agent.feishu_events (
  app_id text NOT NULL,
  event_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (app_id, event_id)
);

CREATE TABLE IF NOT EXISTS personal_agent.feishu_jobs (
  id uuid PRIMARY KEY,
  app_id text NOT NULL,
  open_id text NOT NULL,
  owner uuid NOT NULL REFERENCES personal_agent.users(id),
  message_id text,
  aggregate_id text,
  prompt text,
  vela_id uuid,
  notification_id uuid REFERENCES personal_agent.notifications(id) ON DELETE CASCADE,
  available_at timestamptz DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (app_id, message_id),
  UNIQUE (notification_id)
);
CREATE INDEX IF NOT EXISTS feishu_pending ON personal_agent.feishu_jobs(app_id, available_at)
  WHERE available_at IS NOT NULL;
ALTER TABLE personal_agent.feishu_jobs ADD COLUMN IF NOT EXISTS notice text;

-- Web and scheduled requests only need approval cards, not a DM reply.
ALTER TABLE personal_agent.feishu_jobs ADD COLUMN IF NOT EXISTS watched_request text;
CREATE UNIQUE INDEX IF NOT EXISTS feishu_watched_request
  ON personal_agent.feishu_jobs(app_id, vela_id) WHERE watched_request IS NOT NULL;

CREATE TABLE IF NOT EXISTS personal_agent.feishu_approvals (
  id uuid PRIMARY KEY,
  job_id uuid NOT NULL REFERENCES personal_agent.feishu_jobs(id) ON DELETE CASCADE,
  vela_id uuid NOT NULL,
  target text NOT NULL,
  sent boolean NOT NULL DEFAULT false,
  decision text CHECK (decision IN ('approve', 'reject'))
);

ALTER TABLE personal_agent.feishu_approvals
  ADD COLUMN IF NOT EXISTS attempt integer NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS wait_state text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS rejection_status integer,
  ADD COLUMN IF NOT EXISTS decided_at timestamptz,
  ADD COLUMN IF NOT EXISTS fallback_id uuid DEFAULT gen_random_uuid(),
  DROP CONSTRAINT IF EXISTS feishu_approvals_vela_id_target_key;
CREATE UNIQUE INDEX IF NOT EXISTS feishu_approval_attempt
  ON personal_agent.feishu_approvals (vela_id, target, attempt);
