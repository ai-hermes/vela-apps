CREATE TABLE feishu_event_dedup (
    event_id text PRIMARY KEY,
    expires_at timestamptz NOT NULL
);

CREATE INDEX feishu_event_dedup_expires_at_idx ON feishu_event_dedup (expires_at);
