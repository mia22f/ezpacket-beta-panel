CREATE TABLE IF NOT EXISTS order_config_assignments (
  order_id TEXT PRIMARY KEY REFERENCES orders(id) ON DELETE RESTRICT,
  config_uuid TEXT NOT NULL UNIQUE COLLATE NOCASE,
  delivery_status TEXT NOT NULL CHECK (delivery_status IN ('pending','sent','failed')),
  delivery_attempts INTEGER NOT NULL DEFAULT 0,
  delivered_at TEXT,
  last_attempt_at TEXT,
  created_by TEXT NOT NULL REFERENCES admins(id) ON DELETE RESTRICT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_order_config_delivery ON order_config_assignments(delivery_status,updated_at);
INSERT OR IGNORE INTO migrations(version) VALUES ('0003_order_config_assignments');
