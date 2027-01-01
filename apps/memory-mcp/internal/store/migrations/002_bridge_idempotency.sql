-- Bridge tool-call idempotency (§3.3): first outcome per bridge _meta key/tool,
-- partitioned by (tenant, agent, aggregate); 24h TTL, swept and purged.
CREATE TABLE IF NOT EXISTS memory_mcp.tool_idempotency (
    tenant text NOT NULL CHECK (char_length(tenant) > 0),
    agent text NOT NULL CHECK (char_length(agent) > 0),
    aggregate text NOT NULL CHECK (char_length(aggregate) > 0),
    tool text NOT NULL CHECK (char_length(tool) > 0),
    idempotency_key text NOT NULL CHECK (char_length(idempotency_key) > 0),
    args_hash text NOT NULL,
    result jsonb,
    created_at timestamptz NOT NULL,
    expires_at timestamptz NOT NULL,
    PRIMARY KEY (tenant, agent, aggregate, tool, idempotency_key)
);

CREATE INDEX IF NOT EXISTS tool_idempotency_expires_idx ON memory_mcp.tool_idempotency (expires_at);

ALTER TABLE memory_mcp.tool_idempotency ENABLE ROW LEVEL SECURITY;
ALTER TABLE memory_mcp.tool_idempotency FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS memory_tool_idem_scope_isolation ON memory_mcp.tool_idempotency;
CREATE POLICY memory_tool_idem_scope_isolation ON memory_mcp.tool_idempotency
    USING (current_setting('memory.admin', true) = 'on' OR (
        tenant = current_setting('memory.tenant', true)
        AND agent = current_setting('memory.agent', true)
        AND aggregate = current_setting('memory.aggregate', true)))
    WITH CHECK (current_setting('memory.admin', true) = 'on' OR (
        tenant = current_setting('memory.tenant', true)
        AND agent = current_setting('memory.agent', true)
        AND aggregate = current_setting('memory.aggregate', true)));
