-- SpoolGrid control plane: tenants, warehouses, API keys, pairing codes, label templates.

CREATE TABLE orgs (
  org_id TEXT PRIMARY KEY,
  parent_org_id TEXT,
  name TEXT NOT NULL,
  plan_tier TEXT NOT NULL,
  stripe_customer_id TEXT,
  stripe_subscription_id TEXT,
  printer_limit INTEGER NOT NULL,
  scale_limit INTEGER NOT NULL,
  monthly_print_limit INTEGER,
  created_at_ms INTEGER NOT NULL
);
CREATE INDEX idx_orgs_parent ON orgs (parent_org_id);
CREATE INDEX idx_orgs_stripe_customer ON orgs (stripe_customer_id);
CREATE INDEX idx_orgs_stripe_subscription ON orgs (stripe_subscription_id);

CREATE TABLE locations (
  location_id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  name TEXT NOT NULL,
  location_hint TEXT NOT NULL,
  timezone TEXT NOT NULL,
  maintenance_start_hour INTEGER NOT NULL DEFAULT 2,
  maintenance_end_hour INTEGER NOT NULL DEFAULT 4,
  created_at_ms INTEGER NOT NULL
);
CREATE INDEX idx_locations_org ON locations (org_id);

CREATE TABLE api_keys (
  key_id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  label TEXT NOT NULL,
  key_prefix TEXT NOT NULL,
  key_hash TEXT NOT NULL UNIQUE,
  scopes_json TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  created_at_ms INTEGER NOT NULL,
  revoked_at_ms INTEGER
);
CREATE INDEX idx_api_keys_org ON api_keys (org_id);

CREATE TABLE pairing_codes (
  code TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  location_id TEXT NOT NULL,
  station_id TEXT NOT NULL,
  location_hint TEXT NOT NULL,
  expires_at_ms INTEGER NOT NULL,
  claimed_at_ms INTEGER,
  claimed_agent_id TEXT,
  created_at_ms INTEGER NOT NULL
);
CREATE INDEX idx_pairing_codes_expiry ON pairing_codes (expires_at_ms);

CREATE TABLE label_templates (
  template_id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  name TEXT NOT NULL,
  standard TEXT NOT NULL,
  dsl_json TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);
CREATE INDEX idx_label_templates_org ON label_templates (org_id);
