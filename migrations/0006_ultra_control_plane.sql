CREATE TABLE IF NOT EXISTS ultra_pairings (
  id TEXT PRIMARY KEY, expected_origin TEXT NOT NULL, expected_name TEXT NOT NULL,
  code_hash TEXT NOT NULL UNIQUE, expires_at TEXT NOT NULL, consumed_at TEXT,
  created_by TEXT NOT NULL REFERENCES admins(id), created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS ultra_instances (
  id TEXT PRIMARY KEY, instance_id TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
  origin TEXT NOT NULL UNIQUE, token_ciphertext TEXT NOT NULL, token_iv TEXT NOT NULL,
  token_digest TEXT NOT NULL, token_created_at TEXT NOT NULL, rotated_at TEXT,
  status TEXT NOT NULL DEFAULT 'active', settings_version INTEGER NOT NULL DEFAULT 0,
  settings_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  last_error TEXT
);
CREATE TABLE IF NOT EXISTS ultra_rotation_requests (
  request_id TEXT PRIMARY KEY, instance_id TEXT NOT NULL REFERENCES ultra_instances(id),
  token_digest TEXT NOT NULL, created_at TEXT NOT NULL, status TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS ultra_control_audit (
  id TEXT PRIMARY KEY, actor_id TEXT, event_type TEXT NOT NULL, instance_id TEXT,
  details_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL
);
INSERT OR IGNORE INTO permissions(id,name,description_fa) VALUES
 ('perm-ultra-manage','ultra.manage','مدیریت پنل‌های Ultra و اتصال مرکزی');
INSERT OR IGNORE INTO role_permissions(role_id,permission_id)
 SELECT 'role-super-admin','perm-ultra-manage';
