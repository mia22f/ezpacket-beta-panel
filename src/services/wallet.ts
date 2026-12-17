import type { Env } from "../types";
import { all, first } from "../db";
import { ApiError, newId, positiveInteger, text } from "../utils";

export async function listWallets(env: Env, limit: number, offset: number): Promise<Array<Record<string, unknown>>> {
  return all(env.DB,
    `SELECT w.user_id,w.balance,w.currency_unit,w.updated_at,u.telegram_id,u.username,u.first_name
       FROM wallets w JOIN users u ON u.id=w.user_id ORDER BY w.updated_at DESC LIMIT ? OFFSET ?`, limit, offset);
}

export async function walletTransactions(env: Env, userId: string, limit: number, offset: number): Promise<Array<Record<string, unknown>>> {
  return all(env.DB,
    `SELECT id,transaction_type,amount_delta,balance_before,balance_after,reason,order_id,payment_id,actor_type,created_at
       FROM wallet_transactions WHERE user_id=? ORDER BY created_at DESC LIMIT ? OFFSET ?`, userId, limit, offset);
}

export async function adjustWallet(
  env: Env,
  adminId: string,
  userId: string,
  direction: "credit" | "debit",
  amountInput: unknown,
  reasonInput: unknown,
  idempotencyKey: string,
  requestId?: string,
): Promise<void> {
  const amount = positiveInteger(amountInput, "مبلغ اصلاح");
  const reason = text(reasonInput, 500);
  if (reason.length < 5) throw new ApiError(400, "ADJUSTMENT_REASON_REQUIRED", "برای اصلاح موجودی دلیل دست‌کم ۵ نویسه‌ای ثبت کنید.");
  if (!/^[A-Za-z0-9_-]{8,100}$/.test(idempotencyKey)) throw new ApiError(400, "INVALID_IDEMPOTENCY_KEY", "شناسهٔ درخواست معتبر نیست.");
  const prior = await first<{ id: string }>(env.DB, "SELECT id FROM wallet_transactions WHERE idempotency_key=?", `admin-adjust:${idempotencyKey}`);
  if (prior) return;
  const wallet = await first<{ balance: number }>(env.DB, "SELECT balance FROM wallets WHERE user_id=?", userId);
  if (!wallet) throw new ApiError(404, "WALLET_NOT_FOUND", "کیف پول کاربر پیدا نشد.");
  if (direction === "debit" && wallet.balance < amount) throw new ApiError(409, "INSUFFICIENT_BALANCE", "موجودی برای این برداشت کافی نیست.");
  const delta = direction === "credit" ? amount : -amount;
  const id = newId("wtx_");
  try {
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO wallet_transactions(id,user_id,transaction_type,amount_delta,balance_before,balance_after,reason,actor_type,actor_id,idempotency_key)
         SELECT ?,user_id,'adjustment',?,balance,balance+?,?,'admin',?,? FROM wallets WHERE user_id=?`,
      ).bind(id, delta, delta, reason, adminId, `admin-adjust:${idempotencyKey}`, userId),
      env.DB.prepare("UPDATE wallets SET balance=balance+?,updated_at=? WHERE user_id=?")
        .bind(delta, new Date().toISOString(), userId),
      env.DB.prepare(
        `INSERT INTO audit_logs(id,actor_type,actor_id,event_type,target_type,target_id,details_json,result,request_id)
         VALUES(?, 'admin', ?, 'wallet.adjustment', 'user', ?, ?, 'success', ?)`,
      ).bind(newId("audit_"), adminId, userId, JSON.stringify({ amount_delta: delta, reason }), requestId ?? null),
    ]);
  } catch {
    const duplicate = await first<{ id: string }>(env.DB, "SELECT id FROM wallet_transactions WHERE idempotency_key=?", `admin-adjust:${idempotencyKey}`);
    if (duplicate) return;
    throw new ApiError(409, "WALLET_ADJUSTMENT_FAILED", "اصلاح کیف پول ثبت نشد؛ موجودی یا درخواست را دوباره بررسی کنید.");
  }
}
