import type { Env } from "../types";
import { first } from "../db";
import { ApiError } from "../utils";
import { writeAudit } from "./audit";
import { sendUserNotification } from "../telegram/api";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function subscriptionUrl(baseUrl: string | undefined, configUuid: string): string | null {
  if (!baseUrl || !UUID_RE.test(configUuid)) return null;
  try {
    const parsed = new URL(baseUrl);
    if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.pathname !== "/" || parsed.search || parsed.hash) return null;
    return `${parsed.origin}/link/${configUuid}`;
  } catch { return null; }
}

export async function getOrderConfig(env: Env, orderId: string): Promise<Record<string, unknown>> {
  const row = await first<{ config_uuid: string; delivery_status: string; delivery_attempts: number; delivered_at: string | null }>(env.DB,
    "SELECT config_uuid,delivery_status,delivery_attempts,delivered_at FROM order_config_assignments WHERE order_id=?", orderId);
  if (!row) throw new ApiError(404, "ORDER_CONFIG_NOT_FOUND", "برای این سفارش توکنی ثبت نشده است.");
  return { config_uuid: row.config_uuid, subscription_url: subscriptionUrl(env.EZPACKET_PANEL_BASE_URL, row.config_uuid), delivery_status: row.delivery_status, delivery_attempts: row.delivery_attempts, delivered_at: row.delivered_at, url_configured: Boolean(subscriptionUrl(env.EZPACKET_PANEL_BASE_URL, row.config_uuid)) };
}

async function deliver(env: Env, orderId: string, uuid: string): Promise<boolean> {
  const order = await first<{ telegram_id: string }>(env.DB,
    "SELECT u.telegram_id FROM orders o JOIN users u ON u.id=o.user_id WHERE o.id=?", orderId);
  if (!order) throw new ApiError(404, "ORDER_NOT_FOUND", "سفارش پیدا نشد.");
  const url = subscriptionUrl(env.EZPACKET_PANEL_BASE_URL, uuid);
  const message = url ? `لینک اشتراک شما:\n${url}` : `توکن کانفیگ شما:\n${uuid}`;
  let status: "sent" | "failed" = "sent";
  try { await sendUserNotification(env, order.telegram_id, message); } catch { status = "failed"; }
  const now = new Date().toISOString();
  await env.DB.prepare("UPDATE order_config_assignments SET delivery_status=?,delivery_attempts=delivery_attempts+1,last_attempt_at=?,delivered_at=?,updated_at=? WHERE order_id=?")
    .bind(status, now, status === "sent" ? now : null, now, orderId).run();
  return status === "sent";
}

export async function assignOrderConfig(env: Env, actorId: string, orderId: string, uuidInput: unknown, requestId: string): Promise<Record<string, unknown>> {
  if (typeof uuidInput !== "string" || !UUID_RE.test(uuidInput)) throw new ApiError(400, "INVALID_CONFIG_UUID", "توکن باید UUID استانداردِ دارای خط تیره باشد.");
  const uuid = uuidInput.toLowerCase();
  const order = await first<{ status: string }>(env.DB, "SELECT status FROM orders WHERE id=?", orderId);
  if (!order) throw new ApiError(404, "ORDER_NOT_FOUND", "سفارش پیدا نشد.");
  if (order.status !== "paid_ready") throw new ApiError(409, "ORDER_NOT_READY", "فقط سفارش آمادهٔ اتصال قابل ثبت توکن است.");
  let existing = await first<{ config_uuid: string; delivery_status: string }>(env.DB, "SELECT config_uuid,delivery_status FROM order_config_assignments WHERE order_id=?", orderId);
  if (existing && existing.config_uuid.toLowerCase() !== uuid) throw new ApiError(409, "ORDER_CONFIG_CONFLICT", "برای این سفارش قبلاً توکن دیگری ثبت شده است.");
  let inserted = false;
  if (!existing) {
    try {
      const result = await env.DB.prepare(`INSERT INTO order_config_assignments(order_id,config_uuid,delivery_status,created_by)
        SELECT ?,?,'pending',? WHERE EXISTS(SELECT 1 FROM orders WHERE id=? AND status='paid_ready')`)
        .bind(orderId, uuid, actorId, orderId).run();
      if ((result.meta?.changes ?? 0) !== 1) throw new ApiError(409, "ORDER_NOT_READY", "وضعیت سفارش تغییر کرده است؛ دوباره بارگذاری کنید.");
      inserted = true;
    } catch (error) {
      if (error instanceof ApiError) throw error;
      const conflict = await first<{ order_id: string }>(env.DB, "SELECT order_id FROM order_config_assignments WHERE config_uuid=?", uuid);
      if (conflict?.order_id === orderId) existing = await first<{ config_uuid: string; delivery_status: string }>(env.DB, "SELECT config_uuid,delivery_status FROM order_config_assignments WHERE order_id=?", orderId);
      else if (conflict) throw new ApiError(409, "CONFIG_UUID_ALREADY_ASSIGNED", "این توکن قبلاً به سفارش دیگری متصل شده است.");
      if (!existing) throw new ApiError(409, "ORDER_CONFIG_CONFLICT", "ثبت توکن با تغییر هم‌زمان دیگری برخورد کرد.");
    }
    if (inserted) {
      await writeAudit(env, { actorType: "admin", actorId, eventType: "order.config.assign", targetType: "order", targetId: orderId, result: "success", requestId });
      await deliver(env, orderId, uuid);
    }
  }
  return getOrderConfig(env, orderId);
}

export async function retryOrderConfigDelivery(env: Env, actorId: string, orderId: string, requestId: string): Promise<Record<string, unknown>> {
  const row = await first<{ config_uuid: string; delivery_status: string }>(env.DB, "SELECT config_uuid,delivery_status FROM order_config_assignments WHERE order_id=?", orderId);
  if (!row) throw new ApiError(404, "ORDER_CONFIG_NOT_FOUND", "برای این سفارش توکنی ثبت نشده است.");
  if (row.delivery_status !== "failed") throw new ApiError(409, "DELIVERY_NOT_FAILED", "ارسال ناموفق نیست و نیازی به تلاش دوباره ندارد.");
  await writeAudit(env, { actorType: "admin", actorId, eventType: "order.config.delivery_retry", targetType: "order", targetId: orderId, result: "success", requestId });
  await deliver(env, orderId, row.config_uuid);
  return getOrderConfig(env, orderId);
}
