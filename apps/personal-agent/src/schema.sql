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
