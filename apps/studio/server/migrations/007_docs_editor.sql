-- Keep uncertain attempts discoverable when a subsequent launch claims the same source.
ALTER TABLE docs_import_claims DROP CONSTRAINT docs_import_claims_pkey;
ALTER TABLE docs_import_claims ADD PRIMARY KEY (token);
ALTER TABLE docs_import_claims
  ADD COLUMN active boolean NOT NULL DEFAULT true,
  ADD COLUMN import_started boolean NOT NULL DEFAULT false,
  ADD COLUMN editor_id text,
  ADD COLUMN reconcile_after timestamptz;
CREATE UNIQUE INDEX docs_import_claims_active_scope ON docs_import_claims
  (tenant_id, owner_subject, source_request, source_artifact) WHERE active;
CREATE INDEX docs_import_claims_reconcile ON docs_import_claims ((COALESCE(reconcile_after, expires_at)));

-- Existing copies still use the original host service principal.
ALTER TABLE docs_copies ADD COLUMN import_token text;

-- Native page tokens resolve a persistent host principal, even when the browser cookie rotates.
ALTER TABLE docs_grants ADD COLUMN binding text;
CREATE UNIQUE INDEX docs_grants_binding ON docs_grants(binding) WHERE binding IS NOT NULL;
