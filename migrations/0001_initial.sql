PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS migrations (
  version TEXT PRIMARY KEY,
  applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  telegram_id TEXT NOT NULL UNIQUE,
  username TEXT,
  first_name TEXT NOT NULL DEFAULT '',
  last_name TEXT NOT NULL DEFAULT '',
  language_code TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','blocked')),
  referral_code TEXT NOT NULL UNIQUE,
  referred_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_users_created_at ON users(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_users_username ON users(username);

CREATE TABLE IF NOT EXISTS admins (
  id TEXT PRIMARY KEY,
  telegram_user_id TEXT UNIQUE,
  login_name TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0,1)),
  is_owner INTEGER NOT NULL DEFAULT 0 CHECK (is_owner IN (0,1)),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_admins_single_owner ON admins(is_owner) WHERE is_owner = 1;

CREATE TABLE IF NOT EXISTS roles (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  title_fa TEXT NOT NULL,
  description_fa TEXT NOT NULL DEFAULT '',
  is_system INTEGER NOT NULL DEFAULT 0 CHECK (is_system IN (0,1)),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE IF NOT EXISTS permissions (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  description_fa TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS role_permissions (
  role_id TEXT NOT NULL REFERENCES roles(id) ON DELETE CASCADE,
  permission_id TEXT NOT NULL REFERENCES permissions(id) ON DELETE CASCADE,
  PRIMARY KEY (role_id, permission_id)
);
CREATE TABLE IF NOT EXISTS admin_roles (
  admin_id TEXT NOT NULL REFERENCES admins(id) ON DELETE CASCADE,
  role_id TEXT NOT NULL REFERENCES roles(id) ON DELETE RESTRICT,
  assigned_by TEXT REFERENCES admins(id) ON DELETE SET NULL,
  assigned_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (admin_id, role_id)
);
CREATE TABLE IF NOT EXISTS admin_sessions (
  id TEXT PRIMARY KEY,
  admin_id TEXT NOT NULL REFERENCES admins(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  csrf_hash TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  last_seen_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_admin_sessions_expiry ON admin_sessions(expires_at);
CREATE TABLE IF NOT EXISTS login_attempts (
  key_hash TEXT PRIMARY KEY,
  window_started_at TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  blocked_until TEXT
);

CREATE TABLE IF NOT EXISTS products (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  volume_gb INTEGER NOT NULL CHECK (volume_gb > 0),
  validity_days INTEGER NOT NULL CHECK (validity_days > 0),
  price_amount INTEGER NOT NULL CHECK (price_amount > 0),
  currency_unit TEXT NOT NULL DEFAULT '',
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0,1)),
  created_by TEXT REFERENCES admins(id) ON DELETE SET NULL,
  updated_by TEXT REFERENCES admins(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_products_active ON products(active, created_at DESC);

CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  product_id TEXT REFERENCES products(id) ON DELETE SET NULL,
  product_name_snapshot TEXT NOT NULL,
  volume_gb_snapshot INTEGER NOT NULL CHECK (volume_gb_snapshot > 0),
  validity_days_snapshot INTEGER NOT NULL CHECK (validity_days_snapshot > 0),
  price_amount_snapshot INTEGER NOT NULL CHECK (price_amount_snapshot > 0),
  currency_unit_snapshot TEXT NOT NULL DEFAULT '',
  config_name TEXT NOT NULL COLLATE NOCASE UNIQUE,
  payment_method TEXT NOT NULL CHECK (payment_method IN ('bank_transfer','wallet')),
  status TEXT NOT NULL CHECK (status IN ('pending_payment','awaiting_review','paid_ready','cancelled','rejected')),
  idempotency_key TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE(user_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS idx_orders_user_created ON orders(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_orders_status_created ON orders(status, created_at DESC);

CREATE TABLE IF NOT EXISTS payments (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  order_id TEXT REFERENCES orders(id) ON DELETE RESTRICT,
  payment_type TEXT NOT NULL CHECK (payment_type IN ('order','wallet_topup')),
  amount INTEGER NOT NULL CHECK (amount > 0),
  currency_unit TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL CHECK (status IN ('awaiting_receipt','pending_review','approved','rejected','cancelled')),
  idempotency_key TEXT NOT NULL UNIQUE,
  reviewed_by TEXT REFERENCES admins(id) ON DELETE SET NULL,
  reject_reason TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  reviewed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_payments_status_created ON payments(status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_payments_user_created ON payments(user_id, created_at DESC);
CREATE TABLE IF NOT EXISTS payment_receipts (
  id TEXT PRIMARY KEY,
  payment_id TEXT NOT NULL REFERENCES payments(id) ON DELETE RESTRICT,
  storage_kind TEXT NOT NULL CHECK (storage_kind IN ('r2','telegram_file')),
  object_key TEXT,
  telegram_file_id TEXT,
  content_type TEXT NOT NULL DEFAULT 'application/octet-stream',
  size_bytes INTEGER NOT NULL DEFAULT 0 CHECK (size_bytes >= 0),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  CHECK ((storage_kind = 'r2' AND object_key IS NOT NULL) OR (storage_kind = 'telegram_file' AND telegram_file_id IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS idx_receipts_payment ON payment_receipts(payment_id, created_at DESC);

CREATE TABLE IF NOT EXISTS wallets (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE RESTRICT,
  balance INTEGER NOT NULL DEFAULT 0 CHECK (balance >= 0),
  currency_unit TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE IF NOT EXISTS wallet_transactions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  transaction_type TEXT NOT NULL CHECK (transaction_type IN ('topup','purchase','refund','adjustment','referral_reward')),
  amount_delta INTEGER NOT NULL CHECK (amount_delta <> 0),
  balance_before INTEGER NOT NULL CHECK (balance_before >= 0),
  balance_after INTEGER NOT NULL CHECK (balance_after >= 0),
  reason TEXT NOT NULL,
  order_id TEXT REFERENCES orders(id) ON DELETE RESTRICT,
  payment_id TEXT REFERENCES payments(id) ON DELETE RESTRICT,
  actor_type TEXT NOT NULL CHECK (actor_type IN ('user','admin','system')),
  actor_id TEXT,
  idempotency_key TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_wallet_transactions_user ON wallet_transactions(user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS referrals (
  id TEXT PRIMARY KEY,
  inviter_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  invitee_user_id TEXT NOT NULL UNIQUE REFERENCES users(id) ON DELETE RESTRICT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  CHECK (inviter_user_id <> invitee_user_id)
);
CREATE TABLE IF NOT EXISTS referral_rewards (
  id TEXT PRIMARY KEY,
  referral_id TEXT NOT NULL REFERENCES referrals(id) ON DELETE RESTRICT,
  qualifying_order_id TEXT NOT NULL UNIQUE REFERENCES orders(id) ON DELETE RESTRICT,
  amount INTEGER NOT NULL CHECK (amount > 0),
  status TEXT NOT NULL CHECK (status IN ('pending','credited','cancelled')),
  wallet_transaction_id TEXT UNIQUE REFERENCES wallet_transactions(id) ON DELETE RESTRICT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  credited_at TEXT
);

CREATE TABLE IF NOT EXISTS support_tickets (
  id TEXT PRIMARY KEY,
  public_code TEXT NOT NULL UNIQUE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  subject_key TEXT NOT NULL,
  subject TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','claimed','closed')),
  assigned_admin_id TEXT REFERENCES admins(id) ON DELETE SET NULL,
  last_response_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_tickets_status_updated ON support_tickets(status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_tickets_user_created ON support_tickets(user_id, created_at DESC);
CREATE TABLE IF NOT EXISTS support_messages (
  id TEXT PRIMARY KEY,
  ticket_id TEXT NOT NULL REFERENCES support_tickets(id) ON DELETE RESTRICT,
  sender_type TEXT NOT NULL CHECK (sender_type IN ('user','admin','system')),
  sender_id TEXT,
  body TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_support_messages_ticket ON support_messages(ticket_id, created_at);
CREATE TABLE IF NOT EXISTS support_assignments (
  id TEXT PRIMARY KEY,
  ticket_id TEXT NOT NULL REFERENCES support_tickets(id) ON DELETE RESTRICT,
  from_admin_id TEXT REFERENCES admins(id) ON DELETE SET NULL,
  to_admin_id TEXT REFERENCES admins(id) ON DELETE SET NULL,
  action TEXT NOT NULL CHECK (action IN ('claimed','transferred','released','closed','reopened')),
  actor_admin_id TEXT REFERENCES admins(id) ON DELETE SET NULL,
  note TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS bot_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_by TEXT REFERENCES admins(id) ON DELETE SET NULL,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE IF NOT EXISTS system_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_by TEXT REFERENCES admins(id) ON DELETE SET NULL,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE IF NOT EXISTS telegram_admin_chats (
  chat_id TEXT PRIMARY KEY,
  chat_title TEXT NOT NULL DEFAULT '',
  is_forum INTEGER NOT NULL DEFAULT 0 CHECK (is_forum IN (0,1)),
  is_verified INTEGER NOT NULL DEFAULT 0 CHECK (is_verified IN (0,1)),
  setup_by_admin_id TEXT REFERENCES admins(id) ON DELETE SET NULL,
  verified_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE IF NOT EXISTS telegram_topics (
  id TEXT PRIMARY KEY,
  chat_id TEXT NOT NULL REFERENCES telegram_admin_chats(chat_id) ON DELETE CASCADE,
  topic_key TEXT NOT NULL,
  title_fa TEXT NOT NULL,
  message_thread_id INTEGER NOT NULL,
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1)),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE(chat_id, topic_key),
  UNIQUE(chat_id, message_thread_id)
);
CREATE TABLE IF NOT EXISTS admin_conversations (
  id TEXT PRIMARY KEY,
  telegram_user_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  message_thread_id INTEGER,
  flow_key TEXT NOT NULL,
  step_key TEXT NOT NULL,
  state_json TEXT NOT NULL DEFAULT '{}',
  expires_at TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE(telegram_user_id, chat_id)
);
CREATE INDEX IF NOT EXISTS idx_admin_conversations_expiry ON admin_conversations(expires_at);
CREATE TABLE IF NOT EXISTS trial_usage (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE RESTRICT,
  uses_count INTEGER NOT NULL DEFAULT 0 CHECK (uses_count >= 0),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE IF NOT EXISTS notifications (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  event_key TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','sent','failed')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  sent_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications(user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS audit_logs (
  id TEXT PRIMARY KEY,
  actor_type TEXT NOT NULL CHECK (actor_type IN ('admin','user','system')),
  actor_id TEXT,
  event_type TEXT NOT NULL,
  target_type TEXT,
  target_id TEXT,
  details_json TEXT NOT NULL DEFAULT '{}',
  result TEXT NOT NULL CHECK (result IN ('success','denied','failure')),
  request_id TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_logs(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_actor ON audit_logs(actor_type, actor_id, created_at DESC);
CREATE TABLE IF NOT EXISTS idempotency_keys (
  scope TEXT NOT NULL,
  key TEXT NOT NULL,
  result_id TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (scope, key)
);
CREATE TABLE IF NOT EXISTS telegram_updates (
  update_id TEXT PRIMARY KEY,
  received_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  processed_at TEXT,
  status TEXT NOT NULL DEFAULT 'received' CHECK (status IN ('received','processing','processed','failed'))
);

INSERT OR IGNORE INTO roles (id, name, title_fa, description_fa, is_system) VALUES
  ('role-super-admin', 'super_admin', 'مدیرکل', 'دسترسی کامل سامانه', 1),
  ('role-technical-admin', 'technical_admin', 'مدیر فنی', 'مدیریت تنظیمات و سلامت فنی', 1),
  ('role-financial-admin', 'financial_admin', 'مدیر مالی', 'مدیریت پرداخت‌ها و کیف پول', 1),
  ('role-support-admin', 'support_admin', 'مدیر پشتیبانی', 'مدیریت تیکت‌ها و گفتگوها', 1),
  ('role-operator', 'operator', 'اپراتور', 'دسترسی محدود عملیاتی', 1),
  ('role-representative', 'representative', 'نماینده', 'نقش پایهٔ نمایندگی بدون مدل مالی', 1);

INSERT OR IGNORE INTO permissions (id, name, description_fa) VALUES
  ('perm-dashboard-read','dashboard.read','مشاهده داشبورد'),
  ('perm-users-read','users.read','مشاهده کاربران'),
  ('perm-users-write','users.write','مدیریت وضعیت کاربران'),
  ('perm-products-read','products.read','مشاهده محصولات'),
  ('perm-products-write','products.write','مدیریت محصولات'),
  ('perm-orders-read','orders.read','مشاهده سفارش‌ها'),
  ('perm-orders-write','orders.write','تغییر وضعیت مجاز سفارش'),
  ('perm-payments-read','payments.read','مشاهده پرداخت‌ها'),
  ('perm-payments-review','payments.review','بررسی و تصمیم‌گیری دربارهٔ پرداخت'),
  ('perm-wallets-read','wallets.read','مشاهده کیف پول و Ledger'),
  ('perm-wallets-adjust','wallets.adjust','ثبت تراکنش اصلاحی با دلیل'),
  ('perm-referrals-read','referrals.read','مشاهده رفرال‌ها'),
  ('perm-referrals-write','referrals.write','مدیریت تنظیمات رفرال'),
  ('perm-support-read','support.read','مشاهده تیکت‌ها'),
  ('perm-support-claim','support.claim','قبول تیکت'),
  ('perm-support-reply','support.reply','پاسخ به تیکت'),
  ('perm-support-transfer','support.transfer','انتقال مسئولیت تیکت'),
  ('perm-support-close','support.close','بستن یا بازکردن تیکت'),
  ('perm-roles-manage','roles.manage','مدیریت نقش‌ها و مدیران'),
  ('perm-settings-read','settings.read','مشاهده تنظیمات'),
  ('perm-settings-write','settings.write','تغییر تنظیمات عمومی'),
  ('perm-technical-read','technical.read','مشاهده سلامت فنی'),
  ('perm-technical-write','technical.write','تغییر تنظیمات فنی'),
  ('perm-telegram-topics-manage','telegram_topics.manage','ثبت و مدیریت گروه Topics'),
  ('perm-audit-read','audit.read','مشاهده گزارش رویدادها'),
  ('perm-representatives-read','representatives.read','مشاهده نمایندگان'),
  ('perm-representatives-write','representatives.write','مدیریت نقش پایهٔ نمایندگان');

INSERT OR IGNORE INTO role_permissions(role_id, permission_id)
SELECT 'role-super-admin', id FROM permissions;
INSERT OR IGNORE INTO role_permissions(role_id, permission_id)
SELECT 'role-technical-admin', id FROM permissions WHERE name IN ('dashboard.read','technical.read','technical.write','settings.read','settings.write','telegram_topics.manage','audit.read');
INSERT OR IGNORE INTO role_permissions(role_id, permission_id)
SELECT 'role-financial-admin', id FROM permissions WHERE name IN ('dashboard.read','users.read','orders.read','orders.write','payments.read','payments.review','wallets.read','wallets.adjust','referrals.read','audit.read');
INSERT OR IGNORE INTO role_permissions(role_id, permission_id)
SELECT 'role-support-admin', id FROM permissions WHERE name IN ('dashboard.read','users.read','support.read','support.claim','support.reply','support.transfer','support.close','audit.read');
INSERT OR IGNORE INTO role_permissions(role_id, permission_id)
SELECT 'role-operator', id FROM permissions WHERE name IN ('dashboard.read','users.read','products.read','orders.read','support.read','support.claim','support.reply');
INSERT OR IGNORE INTO role_permissions(role_id, permission_id)
SELECT 'role-representative', id FROM permissions WHERE name IN ('dashboard.read','representatives.read');

INSERT OR IGNORE INTO system_settings(key, value) VALUES
  ('system_name','"EZpacket_beta"'),
  ('currency_unit','""'),
  ('sales_enabled','false'),
  ('test_configs_enabled','false'),
  ('trial_limit','2'),
  ('trial_volume_gb','1'),
  ('trial_validity_days','1'),
  ('referral_enabled','false'),
  ('referral_reward_amount','0'),
  ('button_color','"default"'),
  ('support_enabled','true'),
  ('card_number','""'),
  ('card_holder_name','""'),
  ('start_message','"به ربات ایزی‌پکت خوش آمدید."'),
  ('help_message','"برای خرید، کیف پول یا پشتیبانی از دکمه‌های زیر استفاده کنید."');

INSERT OR IGNORE INTO bot_settings(key, value) VALUES
  ('button_color','"default"'),
  ('bot_welcome','"به ربات ایزی‌پکت خوش آمدید."');

INSERT OR IGNORE INTO migrations(version) VALUES ('0001_initial');
