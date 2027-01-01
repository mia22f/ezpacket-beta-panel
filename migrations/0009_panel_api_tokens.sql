CREATE TABLE IF NOT EXISTS panel_admin_labels (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0,1)),
  created_by TEXT NOT NULL REFERENCES admins(id) ON DELETE RESTRICT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS panel_api_tokens (
  id TEXT PRIMARY KEY,
  instance_id TEXT NOT NULL REFERENCES ultra_instances(id) ON DELETE RESTRICT,
  label_id TEXT REFERENCES panel_admin_labels(id) ON DELETE SET NULL,
  label_name TEXT NOT NULL,
  name TEXT NOT NULL,
  token_digest TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'created' CHECK (status IN ('created','configured','sold','expired','broken')),
  config_json TEXT NOT NULL DEFAULT '{}',
  config_version INTEGER NOT NULL DEFAULT 0,
  sold_to_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  sold_at TEXT,
  configured_at TEXT,
  expires_at TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_panel_api_tokens_status ON panel_api_tokens(status,created_at DESC);
CREATE INDEX IF NOT EXISTS idx_panel_api_tokens_instance ON panel_api_tokens(instance_id,created_at DESC);
CREATE INDEX IF NOT EXISTS idx_panel_api_tokens_label ON panel_api_tokens(label_id);
CREATE INDEX IF NOT EXISTS idx_panel_api_tokens_user ON panel_api_tokens(sold_to_user_id);

CREATE TABLE IF NOT EXISTS panel_api_token_events (
  id TEXT PRIMARY KEY,
  token_id TEXT NOT NULL REFERENCES panel_api_tokens(id) ON DELETE CASCADE,
  event TEXT NOT NULL,
  detail_json TEXT NOT NULL DEFAULT '{}',
  actor TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_panel_api_token_events ON panel_api_token_events(token_id,created_at DESC);

CREATE TABLE IF NOT EXISTS panel_config_profile (
  id TEXT PRIMARY KEY CHECK (id = 'default'),
  settings_json TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL REFERENCES admins(id) ON DELETE RESTRICT
);

ALTER TABLE ultra_instances ADD COLUMN panel_key_hash TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_ultra_instances_panel_key ON ultra_instances(panel_key_hash) WHERE panel_key_hash IS NOT NULL;

INSERT OR IGNORE INTO migrations(version) VALUES ('0009_panel_api_tokens');
