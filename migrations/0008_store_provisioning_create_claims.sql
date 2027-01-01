CREATE TABLE IF NOT EXISTS store_provisioning_create_claims (
  submission_id TEXT PRIMARY KEY REFERENCES store_submissions(id) ON DELETE RESTRICT,
  state TEXT NOT NULL CHECK (state IN ('in_progress','retryable','uncertain','complete')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
ALTER TABLE store_submissions ADD COLUMN probe_post_uncertain INTEGER NOT NULL DEFAULT 0 CHECK (probe_post_uncertain IN (0,1));
INSERT OR IGNORE INTO migrations(version) VALUES ('0008_store_provisioning_create_claims');
