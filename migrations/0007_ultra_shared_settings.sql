CREATE TABLE IF NOT EXISTS ultra_shared_settings (
  id TEXT PRIMARY KEY CHECK (id = 'default'),
  settings_json TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL REFERENCES admins(id)
);
INSERT OR IGNORE INTO ultra_shared_settings(id, settings_json, updated_at, updated_by)
SELECT 'default', '{}', datetime('now'), id FROM admins WHERE is_owner = 1 ORDER BY created_at LIMIT 1;
CREATE TABLE IF NOT EXISTS ultra_settings_apply (
  instance_id TEXT PRIMARY KEY REFERENCES ultra_instances(id) ON DELETE CASCADE,
  attempted_version INTEGER NOT NULL,
  applied_version INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL CHECK(status IN ('pending','applied','failed')),
  error_code TEXT,
  updated_at TEXT NOT NULL
);
INSERT OR IGNORE INTO migrations(version) VALUES ('0007_ultra_shared_settings');
