CREATE TABLE docs_import_claims (
  tenant_id text NOT NULL,
  owner_subject text NOT NULL,
  source_request text NOT NULL,
  source_artifact text NOT NULL,
  token text NOT NULL,
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, owner_subject, source_request, source_artifact)
);
