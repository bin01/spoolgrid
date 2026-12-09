-- Customer webhook subscriptions (mirrored into shared API_KEYS KV under wh_org:<org_id>
-- so workers/relay's Queue consumer delivers HMAC-SHA256 signed events directly at the edge).

CREATE TABLE webhooks (
  webhook_id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  url TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  secret TEXT NOT NULL,
  events_json TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  created_at_ms INTEGER NOT NULL,
  last_delivery_at_ms INTEGER,
  last_delivery_status INTEGER
);
CREATE INDEX idx_webhooks_org ON webhooks (org_id);
