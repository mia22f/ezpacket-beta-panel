CREATE TABLE IF NOT EXISTS panel_api_token_sales (
  token_id TEXT PRIMARY KEY REFERENCES panel_api_tokens(id) ON DELETE RESTRICT,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  provision_status TEXT NOT NULL CHECK (provision_status IN ('pending','provisioning','provisioned','failed','uncertain')),
  delivery_status TEXT NOT NULL CHECK (delivery_status IN ('not_sent','pending','sending','sent','failed','uncertain')),
  ultra_user_id TEXT,
  ultra_subscription_id TEXT,
  subscription_ciphertext TEXT,
  subscription_iv TEXT,
  provision_started_at TEXT,
  delivery_attempted_at TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- Existing sales predate the service ledger. Backfill them as pending so the
-- owner can provision them using the same idempotent recovery path.
INSERT OR IGNORE INTO panel_api_token_sales(token_id,user_id,provision_status,delivery_status,created_at,updated_at)
SELECT id,sold_to_user_id,'pending','not_sent',COALESCE(sold_at,created_at),COALESCE(sold_at,updated_at,created_at)
FROM panel_api_tokens
WHERE status='sold' AND sold_to_user_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_panel_api_token_sales_status ON panel_api_token_sales(provision_status,delivery_status,updated_at DESC);
INSERT OR IGNORE INTO migrations(version) VALUES ('0010_panel_token_sales');
