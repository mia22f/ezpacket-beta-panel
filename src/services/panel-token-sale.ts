import type { Env } from "../types";
import { first } from "../db";
import { ApiError, nowIso } from "../utils";
import { createUltraUser } from "../api/ultra";
import { sendUserNotification } from "../telegram/api";

type Row = Record<string, unknown>;
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const SALE_KEY_INFO = encoder.encode("ezpacket:panel-token-subscription:v1");
const SALE_KEY_SALT = encoder.encode("ezpacket:panel-token-subscription:salt:v1");

function masterKey(value: string | undefined): Uint8Array {
  if (!value) throw new ApiError(503, "SALE_ENCRYPTION_UNAVAILABLE", "رمزگذاری لینک اشتراک در دسترس نیست.");
  let bytes: Uint8Array;
  try { bytes = Uint8Array.from(atob(value.replace(/-/g, "+").replace(/_/g, "/")), (char) => char.charCodeAt(0)); }
  catch { throw new ApiError(503, "SALE_ENCRYPTION_UNAVAILABLE", "رمزگذاری لینک اشتراک در دسترس نیست."); }
  if (bytes.length !== 32) throw new ApiError(503, "SALE_ENCRYPTION_UNAVAILABLE", "رمزگذاری لینک اشتراک در دسترس نیست.");
  return bytes;
}
function toBuffer(bytes: Uint8Array): ArrayBuffer { return bytes.slice().buffer as ArrayBuffer; }
async function saleKey(env: Env): Promise<CryptoKey> {
  const raw = await crypto.subtle.importKey("raw", toBuffer(masterKey(env.ULTRA_API_TOKEN_ENCRYPTION_KEY)), "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: SALE_KEY_SALT, info: SALE_KEY_INFO }, raw, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}
function aad(tokenId: string, userId: string): Uint8Array {
  return encoder.encode(`ezpacket:panel-token-subscription:v1:${tokenId}:${userId}`);
}
async function sealLink(env: Env, tokenId: string, userId: string, link: string): Promise<{ ciphertext: string; iv: string }> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv: toBuffer(iv), additionalData: toBuffer(aad(tokenId, userId)) }, await saleKey(env), encoder.encode(link));
  return { ciphertext: btoa(String.fromCharCode(...new Uint8Array(ciphertext))), iv: btoa(String.fromCharCode(...iv)) };
}
async function openLink(env: Env, row: Row): Promise<string> {
  try {
    const iv = Uint8Array.from(atob(String(row.subscription_iv)), (char) => char.charCodeAt(0));
    const ciphertext = Uint8Array.from(atob(String(row.subscription_ciphertext)), (char) => char.charCodeAt(0));
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: toBuffer(iv), additionalData: toBuffer(aad(String(row.token_id), String(row.user_id))) }, await saleKey(env), toBuffer(ciphertext));
    return decoder.decode(plain);
  } catch {
    throw new ApiError(503, "SALE_ENCRYPTION_UNAVAILABLE", "رمزگشایی امن لینک اشتراک انجام نشد.");
  }
}

export async function assertTokenSaleReady(env: Env, userId: string): Promise<{ telegramId: string }> {
  if (!env.BOT_TOKEN) throw new ApiError(503, "BOT_NOT_CONFIGURED", "ارسال خصوصی اشتراک ممکن نیست؛ توکن ربات تنظیم نشده است.");
  await saleKey(env);
  const user = await first<{ id: string; telegram_id: string }>(env.DB, "SELECT id,telegram_id FROM users WHERE id=?", userId);
  if (!user) throw new ApiError(404, "USER_NOT_FOUND", "کاربر پیدا نشد.");
  const telegramId = String(user.telegram_id || "").trim();
  if (!telegramId) throw new ApiError(409, "BUYER_TELEGRAM_REQUIRED", "برای ارسال خصوصی، کاربر باید شناسهٔ تلگرام داشته باشد.");
  return { telegramId };
}

function safeErrorCode(error: unknown, fallback: string): string {
  const code = error instanceof ApiError ? error.code : fallback;
  return /^[A-Z0-9_]{1,80}$/.test(code) ? code : fallback;
}
function publicState(row: Row | null) {
  return row ? {
    provision_status: row.provision_status,
    delivery_status: row.delivery_status,
    ultra_user_id: row.ultra_user_id,
    last_error: row.sale_error,
    updated_at: row.sale_updated_at,
  } : null;
}
export async function getPanelTokenSaleState(env: Env, tokenId: string) {
  const row = await first<Row>(env.DB, "SELECT provision_status,delivery_status,ultra_user_id,last_error AS sale_error,updated_at AS sale_updated_at FROM panel_api_token_sales WHERE token_id=?", tokenId);
  return publicState(row);
}

export async function provisionPanelTokenSale(env: Env, tokenId: string): Promise<void> {
  const row = await first<Row>(env.DB, `SELECT s.token_id,s.user_id,s.provision_status,s.delivery_status,t.instance_id,t.config_json
    FROM panel_api_token_sales s JOIN panel_api_tokens t ON t.id=s.token_id WHERE s.token_id=?`, tokenId);
  if (!row) throw new ApiError(404, "TOKEN_SALE_NOT_FOUND", "رکورد فروش پیدا نشد.");
  if (row.provision_status === "provisioned") return;
  await assertTokenSaleReady(env, String(row.user_id));
  await saleKey(env);
  const stamp = nowIso();
  const staleBefore = new Date(Date.now() - 60_000).toISOString();
  const claim = await env.DB.prepare(`UPDATE panel_api_token_sales SET provision_status='provisioning',provision_started_at=?,last_error=NULL,updated_at=?
    WHERE token_id=? AND (provision_status IN ('pending','failed','uncertain') OR (provision_status='provisioning' AND provision_started_at<?))`)
    .bind(stamp, stamp, tokenId, staleBefore).run();
  if ((claim.meta?.changes ?? 0) !== 1) {
    const current = await first<Row>(env.DB, "SELECT provision_status FROM panel_api_token_sales WHERE token_id=?", tokenId);
    if (current?.provision_status === "provisioned") return;
    throw new ApiError(409, "TOKEN_PROVISION_IN_PROGRESS", "ساخت سرویس در حال اجراست؛ درخواست دیگری ارسال نشد.");
  }
  try {
    const username = `beta_${tokenId.replace(/^papi_/, "").replace(/[^A-Za-z0-9]/g, "").slice(0, 28)}`;
    const config = JSON.parse(String(row.config_json || "{}")) as Row;
    const created = await createUltraUser(env, String(row.instance_id), { ...config, username, idempotency_key: tokenId });
    if (typeof created.user_id !== "string" || !created.user_id || typeof created.subscription_id !== "string" || !created.subscription_id || typeof created.subscription_url !== "string") {
      throw new ApiError(502, "ULTRA_UNCERTAIN", "پاسخ ساخت کاربر از Ultra ناقص بود؛ نتیجه نامشخص است.");
    }
    const instance = await first<{ origin: string; status: string }>(env.DB, "SELECT origin,status FROM ultra_instances WHERE id=?", String(row.instance_id));
    if (!instance || instance.status !== "active") throw new ApiError(502, "ULTRA_UNCERTAIN", "مبدأ Ultra پس از ساخت قابل تأیید نبود.");
    let subscription: URL;
    try {
      const base = new URL(instance.origin);
      subscription = new URL(created.subscription_url, base);
      if (subscription.origin !== base.origin || !/^\/link\/[A-Za-z0-9_-]+$/.test(subscription.pathname) || subscription.search || subscription.hash) throw new Error("invalid subscription path");
    } catch {
      throw new ApiError(502, "ULTRA_UNCERTAIN", "لینک برگشتی Ultra معتبر نبود؛ نتیجه ساخت نیازمند بررسی است.");
    }
    const encrypted = await sealLink(env, tokenId, String(row.user_id), subscription.toString());
    const savedAt = nowIso();
    const saved = await env.DB.prepare(`UPDATE panel_api_token_sales SET provision_status='provisioned',delivery_status='pending',ultra_user_id=?,ultra_subscription_id=?,subscription_ciphertext=?,subscription_iv=?,last_error=NULL,updated_at=?
      WHERE token_id=? AND provision_status='provisioning'`)
      .bind(created.user_id, created.subscription_id, encrypted.ciphertext, encrypted.iv, savedAt, tokenId).run();
    if ((saved.meta?.changes ?? 0) !== 1) throw new ApiError(502, "SALE_STATE_SAVE_FAILED", "ذخیره وضعیت ایجاد سرویس ناموفق بود؛ برای بازیابی از همان کلید یکتا استفاده می‌شود.");
  } catch (error) {
    const code = safeErrorCode(error, "ULTRA_UNCERTAIN");
    const uncertain = code === "ULTRA_UNCERTAIN" || !(error instanceof ApiError);
    await env.DB.prepare("UPDATE panel_api_token_sales SET provision_status=?,last_error=?,updated_at=? WHERE token_id=? AND provision_status='provisioning'")
      .bind(uncertain ? "uncertain" : "failed", code, nowIso(), tokenId).run();
    throw error;
  }
}

export async function deliverPanelTokenSale(env: Env, tokenId: string, allowFailedRetry = false): Promise<void> {
  const row = await first<Row>(env.DB, `SELECT s.token_id,s.user_id,s.provision_status,s.delivery_status,s.subscription_ciphertext,s.subscription_iv,
      t.name,u.telegram_id FROM panel_api_token_sales s JOIN panel_api_tokens t ON t.id=s.token_id JOIN users u ON u.id=s.user_id WHERE s.token_id=?`, tokenId);
  if (!row) throw new ApiError(404, "TOKEN_SALE_NOT_FOUND", "رکورد فروش پیدا نشد.");
  if (row.delivery_status === "sent") return;
  if (row.provision_status !== "provisioned") throw new ApiError(409, "TOKEN_NOT_PROVISIONED", "ابتدا ساخت سرویس Ultra باید تکمیل شود.");
  if (row.delivery_status === "uncertain" || row.delivery_status === "sending") {
    throw new ApiError(409, "DELIVERY_OUTCOME_UNCERTAIN", "نتیجه ارسال قبلی نامشخص است؛ ابتدا پیام خصوصی خریدار را بررسی کنید و ارسال خودکار تکرار نمی‌شود.");
  }
  const allowed = row.delivery_status === "pending" || (allowFailedRetry && row.delivery_status === "failed");
  if (!allowed) throw new ApiError(409, "DELIVERY_NOT_RETRYABLE", "این وضعیت برای ارسال یا تلاش دوباره مجاز نیست.");
  const stamp = nowIso();
  const expected = String(row.delivery_status);
  const claim = await env.DB.prepare("UPDATE panel_api_token_sales SET delivery_status='sending',delivery_attempted_at=?,last_error=NULL,updated_at=? WHERE token_id=? AND delivery_status=?")
    .bind(stamp, stamp, tokenId, expected).run();
  if ((claim.meta?.changes ?? 0) !== 1) throw new ApiError(409, "DELIVERY_IN_PROGRESS", "ارسال هم‌زمان شروع شده است؛ درخواست دیگری ارسال نشد.");
  try {
    if (!env.BOT_TOKEN) throw new ApiError(503, "BOT_NOT_CONFIGURED", "ارسال خصوصی اشتراک ممکن نیست؛ توکن ربات تنظیم نشده است.");
    const link = await openLink(env, row);
    await sendUserNotification(env, String(row.telegram_id), `اشتراک VPN شما آماده است:\n${link}`);
    await env.DB.prepare("UPDATE panel_api_token_sales SET delivery_status='sent',last_error=NULL,updated_at=? WHERE token_id=? AND delivery_status='sending'")
      .bind(nowIso(), tokenId).run();
  } catch (error) {
    const code = safeErrorCode(error, "TELEGRAM_UNCERTAIN");
    const ambiguous = !(error instanceof ApiError) || ["TELEGRAM_UNAVAILABLE", "TELEGRAM_BAD_RESPONSE"].includes(code);
    await env.DB.prepare("UPDATE panel_api_token_sales SET delivery_status=?,last_error=?,updated_at=? WHERE token_id=? AND delivery_status='sending'")
      .bind(ambiguous ? "uncertain" : "failed", code, nowIso(), tokenId).run();
  }
}
