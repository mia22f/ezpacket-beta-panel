export interface Env {
  DB: D1Database;
  ASSETS?: Fetcher;
  RECEIPTS?: R2Bucket;
  APP_ENV: string;
  BOT_TOKEN?: string;
  TELEGRAM_WEBHOOK_SECRET?: string;
  BOOTSTRAP_TOKEN?: string;
  SESSION_TTL_HOURS?: string;
  PUBLIC_BASE_URL?: string;
  EZPACKET_PANEL_BASE_URL?: string;
  STORE_API_BASE_URL?: string;
  STORE_API_ALLOWED_HOSTS?: string;
  STORE_CREDENTIAL_ENCRYPTION_KEY?: string;
  STORE_PAYOUT_ENCRYPTION_KEY?: string;
  ULTRA_API_TOKEN_ENCRYPTION_KEY?: string;
}

export interface AdminIdentity {
  id: string;
  login_name: string;
  display_name: string;
  telegram_user_id: string | null;
  is_owner: number;
}

export interface AuthContext {
  admin: AdminIdentity;
  sessionId: string;
  csrfToken: string;
  permissions: Set<string>;
}

export interface TelegramUser {
  id: number;
  is_bot?: boolean;
  first_name?: string;
  last_name?: string;
  username?: string;
  language_code?: string;
}

export interface TelegramMessage {
  message_id: number;
  message_thread_id?: number;
  from?: TelegramUser;
  chat: { id: number; type: string; title?: string; is_forum?: boolean };
  text?: string;
  photo?: Array<{ file_id: string; file_unique_id: string; width: number; height: number; file_size?: number }>;
  document?: { file_id: string; file_name?: string; mime_type?: string; file_size?: number };
  caption?: string;
}

export interface TelegramCallbackQuery {
  id: string;
  from: TelegramUser;
  message?: TelegramMessage;
  data?: string;
}

export interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
  callback_query?: TelegramCallbackQuery;
}

export interface TelegramInlineKeyboardButton {
  text: string;
  callback_data?: string;
  style?: "danger" | "success" | "primary";
}

export type TelegramInlineKeyboard = TelegramInlineKeyboardButton[][];

export type ConfigServiceStatus =
  | "queued"
  | "provisioning"
  | "active"
  | "failed"
  | "expired"
  | "revoked"
  | "replace_pending";

export interface ConfigServiceRequest {
  requestId: string;
  idempotencyKey: string;
  orderId: string;
  userRef: string;
  configName: string;
  volumeGb: number;
  validityDays: number;
  mode: "purchase" | "trial" | "replacement";
}

export interface ConfigServiceResult {
  requestId: string;
  providerRequestId: string;
  configId: string;
  status: ConfigServiceStatus;
  configName: string;
  volumeGb: number;
  validityDays: number;
  subscriptionUrl?: string | null;
  createdAt: string;
  expiresAt?: string | null;
}

export interface ConfigServiceUsage {
  configId: string;
  downloadedBytes: number;
  uploadedBytes: number;
  totalBytes: number;
  observedAt: string;
}
