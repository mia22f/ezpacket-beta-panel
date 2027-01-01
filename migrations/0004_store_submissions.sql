CREATE TABLE IF NOT EXISTS store_submissions (
  id TEXT PRIMARY KEY,
  admin_id TEXT NOT NULL REFERENCES admins(id) ON DELETE RESTRICT,
  credential_ciphertext TEXT NOT NULL,
  credential_iv TEXT NOT NULL,
  credential_fingerprint TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','approved','rejected')),
  probe_outcome TEXT NOT NULL DEFAULT 'not_tested' CHECK (probe_outcome IN ('not_tested','success','failed','uncertain')),
  probe_message TEXT,
  submitted_at TEXT NOT NULL,
  approved_at TEXT,
  probe_lease_until TEXT,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_store_submissions_admin ON store_submissions(admin_id,submitted_at DESC);
CREATE INDEX IF NOT EXISTS idx_store_submissions_status ON store_submissions(status,submitted_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_store_submissions_fingerprint ON store_submissions(credential_fingerprint);

CREATE TABLE IF NOT EXISTS store_submission_history (
  id TEXT PRIMARY KEY,
  submission_id TEXT NOT NULL REFERENCES store_submissions(id) ON DELETE RESTRICT,
  actor_admin_id TEXT NOT NULL REFERENCES admins(id) ON DELETE RESTRICT,
  from_status TEXT,
  to_status TEXT NOT NULL CHECK (to_status IN ('pending','approved','rejected')),
  event_type TEXT NOT NULL,
  note TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_store_submission_history ON store_submission_history(submission_id,created_at);

CREATE TABLE IF NOT EXISTS store_payout_profiles (
  admin_id TEXT PRIMARY KEY REFERENCES admins(id) ON DELETE RESTRICT,
  ciphertext TEXT NOT NULL,
  iv TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
INSERT OR IGNORE INTO migrations(version) VALUES ('0004_store_submissions');
