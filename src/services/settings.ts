import type { Env } from "../types";
import { all } from "../db";
import { writeAudit } from "./audit";
import { ApiError, positiveInteger, text } from "../utils";

const EDITABLE = new Set([
  "system_name", "currency_unit", "sales_enabled", "test_configs_enabled", "trial_limit", "trial_volume_gb",
  "trial_validity_days", "referral_enabled", "referral_reward_amount", "button_color", "support_enabled",
  "card_number", "card_holder_name", "start_message", "help_message",
]);
const SUPPORTED_BUTTON_COLORS = new Set(["default", "red", "blue", "green"]);
const BOOL_KEYS = new Set(["sales_enabled", "test_configs_enabled", "referral_enabled", "support_enabled"]);
const NUMBER_KEYS = new Set(["trial_limit", "trial_volume_gb", "trial_validity_days", "referral_reward_amount"]);
const TEXT_LIMITS: Record<string, number> = {
  system_name: 80, currency_unit: 30, card_holder_name: 120, start_message: 1000, help_message: 2000,
};

function parseValue(raw: string): unknown {
  try { return JSON.parse(raw); } catch { return raw; }
}

export async function readSettings(env: Env, includePrivate: boolean): Promise<Record<string, unknown>> {
  const rows = await all<{ key: string; value: string }>(env.DB, "SELECT key,value FROM system_settings ORDER BY key");
  const data: Record<string, unknown> = Object.fromEntries(rows.map((row) => [row.key, parseValue(row.value)]));
  if (!includePrivate) {
    delete data.card_number;
    delete data.card_holder_name;
  }
  return data;
}

export function publicSettingsSubset(settings: Record<string, unknown>): Record<string, unknown> {
  return {
    system_name: settings.system_name,
    currency_unit: settings.currency_unit,
    sales_enabled: settings.sales_enabled,
    test_configs_enabled: settings.test_configs_enabled,
    support_enabled: settings.support_enabled,
    start_message: settings.start_message,
    help_message: settings.help_message,
    button_color: settings.button_color,
  };
}

function normalize(key: string, value: unknown): unknown {
  if (!EDITABLE.has(key)) throw new ApiError(400, "SETTING_NOT_EDITABLE", "این تنظیم قابل تغییر نیست.");
  if (BOOL_KEYS.has(key)) {
    if (typeof value !== "boolean") throw new ApiError(400, "INVALID_SETTING", "مقدار این گزینه باید روشن یا خاموش باشد.");
    if (key === "referral_enabled" && value) throw new ApiError(409, "REFERRAL_REWARD_UNSET", "برای فعال‌کردن پاداش دعوت، ابتدا مبلغ پاداش و شرایط آن را مشخص کنید.");
    return value;
  }
  if (NUMBER_KEYS.has(key)) {
    const max = key === "referral_reward_amount" ? 2_000_000_000 : key === "trial_validity_days" ? 36_500 : 100_000;
    const number = Number(value);
    if (!Number.isSafeInteger(number) || number < 0 || number > max || (key !== "referral_reward_amount" && number < 1)) {
      throw new ApiError(400, "INVALID_SETTING", "عدد واردشده برای این تنظیم معتبر نیست.");
    }
    if (key === "referral_reward_amount" && number > 0) throw new ApiError(409, "REFERRAL_RULE_UNCONFIRMED", "شرایط نهایی پاداش رفرال باید پیش از ثبت مبلغ تأیید شود.");
    return number;
  }
  if (key === "button_color") {
    const color = text(value, 20);
    if (!SUPPORTED_BUTTON_COLORS.has(color)) throw new ApiError(422, "BUTTON_STYLE_UNSUPPORTED", "تلگرام فقط رنگ‌های قرمز، آبی، سبز و حالت پیش‌فرض را پشتیبانی می‌کند؛ زرد و نارنجی قابل فعال‌سازی نیستند.");
    return color;
  }
  const normalized = text(value, TEXT_LIMITS[key] ?? 200);
  if (key === "card_number" && normalized && !/^[0-9 -]{16,23}$/.test(normalized)) throw new ApiError(400, "INVALID_CARD_NUMBER", "شماره کارت را با ۱۶ تا ۱۹ رقم وارد کنید.");
  if ((key === "system_name" || key === "card_holder_name") && normalized.length < 2) throw new ApiError(400, "INVALID_SETTING", "این مقدار باید دست‌کم ۲ نویسه باشد.");
  return normalized;
}

export async function updateSettings(env: Env, adminId: string, patch: Record<string, unknown>, requestId?: string): Promise<Record<string, unknown>> {
  const entries = Object.entries(patch);
  if (!entries.length || entries.length > 30) throw new ApiError(400, "EMPTY_SETTINGS", "تنظیم قابل ذخیره‌ای ارسال نشده است.");
  const normalized = entries.map(([key, value]) => [key, normalize(key, value)] as const);
  const timestamp = new Date().toISOString();
  const statements: D1PreparedStatement[] = [];
  for (const [key, value] of normalized) {
    const encoded = JSON.stringify(value);
    statements.push(env.DB.prepare(
      "INSERT INTO system_settings(key,value,updated_by,updated_at) VALUES(?,?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_by=excluded.updated_by,updated_at=excluded.updated_at",
    ).bind(key, encoded, adminId, timestamp));
    if (key === "button_color") {
      statements.push(env.DB.prepare(
        "INSERT INTO bot_settings(key,value,updated_by,updated_at) VALUES('button_color',?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_by=excluded.updated_by,updated_at=excluded.updated_at",
      ).bind(encoded, adminId, timestamp));
    }
  }
  statements.push(env.DB.prepare(
    "INSERT INTO audit_logs(id,actor_type,actor_id,event_type,target_type,details_json,result,request_id) VALUES(?, 'admin', ?, 'settings.update', 'system_settings', ?, 'success', ?)",
  ).bind(crypto.randomUUID(), adminId, JSON.stringify({ keys: normalized.map(([key]) => key) }), requestId ?? null));
  await env.DB.batch(statements);
  return readSettings(env, true);
}

export async function updateCurrencySettings(env: Env, adminId: string, amount: unknown, unit: unknown, requestId?: string): Promise<void> {
  const currency = text(unit, 30);
  if (!currency) throw new ApiError(400, "CURRENCY_REQUIRED", "واحد پول را مشخص کنید.");
  await updateSettings(env, adminId, { currency_unit: currency, referral_reward_amount: amount }, requestId);
}
