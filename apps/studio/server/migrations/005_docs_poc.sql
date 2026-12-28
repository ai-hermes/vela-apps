CREATE TABLE docs_copies (
  tenant_id text NOT NULL,
  owner_subject text NOT NULL,
  source_request text NOT NULL,
  source_artifact text NOT NULL,
  source_digest text NOT NULL,
  agent_id text NOT NULL,
  aggregate_id text NOT NULL,
  editor_id text UNIQUE NOT NULL,
  PRIMARY KEY (tenant_id, owner_subject, source_request, source_artifact)
);

CREATE TABLE docs_grants (
  token_hash text PRIMARY KEY,
  editor_id text NOT NULL REFERENCES docs_copies(editor_id),
  session_hash text NOT NULL REFERENCES oidc_sessions(token_hash) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL,
  redeemed boolean NOT NULL DEFAULT false
);

CREATE TABLE docs_feedback (
  editor_id text NOT NULL REFERENCES docs_copies(editor_id),
  thread_id text NOT NULL,
  message_id text NOT NULL,
  author_subject text NOT NULL,
  version text NOT NULL,
  request_key text UNIQUE NOT NULL,
  prompt text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  vela_request_id text,
  PRIMARY KEY (editor_id, thread_id, message_id)
);
