CREATE TABLE IF NOT EXISTS user_conversations (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  chat_id TEXT NOT NULL,
  flow_key TEXT NOT NULL,
  step_key TEXT NOT NULL,
  state_json TEXT NOT NULL DEFAULT '{}',
  expires_at TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_user_conversations_expiry ON user_conversations(expires_at);
CREATE INDEX IF NOT EXISTS idx_admins_telegram_id ON admins(telegram_user_id);
CREATE INDEX IF NOT EXISTS idx_orders_idempotency ON orders(user_id,idempotency_key);
INSERT OR IGNORE INTO migrations(version) VALUES ('0002_user_conversations');
