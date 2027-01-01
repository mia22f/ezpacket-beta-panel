CREATE TABLE IF NOT EXISTS store_provisioning (
  submission_id TEXT PRIMARY KEY REFERENCES store_submissions(id) ON DELETE RESTRICT,
  admin_id TEXT NOT NULL REFERENCES admins(id) ON DELETE RESTRICT,
  user_id TEXT,
  subscription_id TEXT,
  subscription_ciphertext TEXT,
  subscription_iv TEXT,
  settings_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('created','updated','failed','uncertain')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS store_provisioning_history (
  id TEXT PRIMARY KEY,
  submission_id TEXT NOT NULL REFERENCES store_provisioning(submission_id) ON DELETE RESTRICT,
  actor_admin_id TEXT NOT NULL REFERENCES admins(id) ON DELETE RESTRICT,
  from_status TEXT,
  to_status TEXT NOT NULL CHECK (to_status IN ('created','updated','failed','uncertain')),
  event_type TEXT NOT NULL,
  note TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_store_provisioning_history ON store_provisioning_history(submission_id,created_at,id);
INSERT OR IGNORE INTO migrations(version) VALUES ('0005_store_provisioning');
