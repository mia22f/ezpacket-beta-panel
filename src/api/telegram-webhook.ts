import type { Env, TelegramUpdate } from "../types";
import { processTelegramUpdate } from "../bot/handler";
import { constantTimeEqual } from "../security/crypto";
import { json, readJson } from "../utils";

export async function handleTelegramWebhook(request: Request, env: Env, requestId: string): Promise<Response> {
  const configured = env.TELEGRAM_WEBHOOK_SECRET ?? "";
  const supplied = request.headers.get("x-telegram-bot-api-secret-token") ?? "";
  if (!configured || !constantTimeEqual(supplied, configured)) return json({ ok: false }, 403);
  const update = await readJson<TelegramUpdate>(request, 1_000_000);
  if (!Number.isSafeInteger(update.update_id) || update.update_id < 0) return json({ ok: false }, 400);
  const updateId = String(update.update_id);
  await env.DB.prepare("INSERT OR IGNORE INTO telegram_updates(update_id,status) VALUES(?,'received')").bind(updateId).run();
  const claimed = await env.DB.prepare(
    "UPDATE telegram_updates SET status='processing',received_at=? WHERE update_id=? AND status IN ('received','failed')",
  ).bind(new Date().toISOString(), updateId).run();
  if ((claimed.meta?.changes ?? 0) !== 1) return json({ ok: true, duplicate: true });
  try {
    await processTelegramUpdate(env, update);
    await env.DB.prepare("UPDATE telegram_updates SET status='processed',processed_at=? WHERE update_id=? AND status='processing'")
      .bind(new Date().toISOString(), updateId).run();
    return json({ ok: true });
  } catch (error) {
    await env.DB.prepare("UPDATE telegram_updates SET status='failed' WHERE update_id=? AND status='processing'").bind(updateId).run();
    const code = error instanceof Error && "code" in error ? String((error as Error & { code: unknown }).code).slice(0, 80) : "UNEXPECTED";
    console.error(JSON.stringify({ event: "telegram_update_failed", request_id: requestId, update_id: updateId, code }));
    return json({ ok: false }, 500);
  }
}
