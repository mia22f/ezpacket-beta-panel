import type { Env, TelegramUser } from "../types";
import { all, first } from "../db";
import { writeAudit } from "./audit";
import { ApiError, newId, positiveInteger, text } from "../utils";

export interface ProductInput {
  name: unknown;
  description?: unknown;
  volume_gb: unknown;
  validity_days: unknown;
  price_amount: unknown;
  currency_unit?: unknown;
  active?: unknown;
}

export async function ensureTelegramUser(env: Env, person: TelegramUser, referralCode?: string): Promise<{ id: string; referralCode: string; created: boolean }> {
  const telegramId = String(person.id);
  const existing = await first<{ id: string; referral_code: string }>(env.DB,
    "SELECT id,referral_code FROM users WHERE telegram_id=?", telegramId);
  if (existing) return { id: existing.id, referralCode: existing.referral_code, created: false };

  const id = newId("usr_");
  const ownReferralCode = crypto.randomUUID().replaceAll("-", "").slice(0, 12).toUpperCase();
  const currencyRow = await first<{ value: string }>(env.DB, "SELECT value FROM system_settings WHERE key='currency_unit'");
  let currencyUnit = "";
  try {
    const parsed = JSON.parse(currencyRow?.value ?? '""') as unknown;
    if (typeof parsed === "string") currencyUnit = parsed;
  } catch { /* retain the safe empty default */ }
  await env.DB.batch([
    env.DB.prepare("INSERT OR IGNORE INTO users(id,telegram_id,username,first_name,last_name,language_code,referral_code) VALUES(?,?,?,?,?,?,?)")
      .bind(id, telegramId, person.username ?? null, person.first_name ?? "", person.last_name ?? "", person.language_code ?? null, ownReferralCode),
    env.DB.prepare("INSERT OR IGNORE INTO wallets(user_id,balance,currency_unit) SELECT id,0,? FROM users WHERE telegram_id=?")
      .bind(currencyUnit, telegramId),
    env.DB.prepare("INSERT OR IGNORE INTO trial_usage(user_id,uses_count) SELECT id,0 FROM users WHERE telegram_id=?")
      .bind(telegramId),
  ]);
  const user = await first<{ id: string; referral_code: string }>(env.DB,
    "SELECT id,referral_code FROM users WHERE telegram_id=?", telegramId);
  if (!user) throw new ApiError(503, "USER_CREATE_FAILED", "ساخت حساب انجام نشد؛ دوباره تلاش کنید.");

  if (referralCode) {
    const inviter = await first<{ id: string }>(env.DB, "SELECT id FROM users WHERE referral_code=?", referralCode.toUpperCase());
    if (inviter && inviter.id !== user.id) {
      await env.DB.batch([
        env.DB.prepare("INSERT OR IGNORE INTO referrals(id,inviter_user_id,invitee_user_id) VALUES(?,?,?)")
          .bind(newId("ref_"), inviter.id, user.id),
        env.DB.prepare("UPDATE users SET referred_by_user_id=?,updated_at=? WHERE id=? AND referred_by_user_id IS NULL")
          .bind(inviter.id, new Date().toISOString(), user.id),
      ]);
    }
  }
  await writeAudit(env, { actorType: "user", actorId: user.id, eventType: "user.register", targetType: "user", targetId: user.id });
  return { id: user.id, referralCode: user.referral_code, created: true };
}

export async function getPublicProducts(env: Env): Promise<Array<Record<string, unknown>>> {
  return all(env.DB,
    "SELECT id,name,description,volume_gb,validity_days,price_amount,currency_unit FROM products WHERE active=1 ORDER BY created_at DESC");
}

export async function listProducts(env: Env): Promise<Array<Record<string, unknown>>> {
  return all(env.DB,
    "SELECT id,name,description,volume_gb,validity_days,price_amount,currency_unit,active,created_at,updated_at FROM products ORDER BY created_at DESC");
}

export async function saveProduct(env: Env, actorId: string, input: ProductInput, productId?: string): Promise<string> {
  const name = text(input.name, 120);
  if (name.length < 2) throw new ApiError(400, "INVALID_PRODUCT_NAME", "نام محصول باید دست‌کم ۲ نویسه باشد.");
  const description = text(input.description, 1000);
  const volume = positiveInteger(input.volume_gb, "حجم", 100_000);
  const days = positiveInteger(input.validity_days, "مدت اعتبار", 36_500);
  const price = positiveInteger(input.price_amount, "قیمت");
  const unit = text(input.currency_unit, 30);
  const active = input.active === false || input.active === 0 ? 0 : 1;
  const id = productId ?? newId("prd_");
  const timestamp = new Date().toISOString();
  if (productId) {
    const existing = await first<{ id: string }>(env.DB, "SELECT id FROM products WHERE id=?", productId);
    if (!existing) throw new ApiError(404, "PRODUCT_NOT_FOUND", "محصول پیدا نشد.");
    await env.DB.prepare(
      `UPDATE products SET name=?,description=?,volume_gb=?,validity_days=?,price_amount=?,currency_unit=?,active=?,updated_by=?,updated_at=? WHERE id=?`,
    ).bind(name, description, volume, days, price, unit, active, actorId, timestamp, productId).run();
  } else {
    await env.DB.prepare(
      `INSERT INTO products(id,name,description,volume_gb,validity_days,price_amount,currency_unit,active,created_by,updated_by) VALUES(?,?,?,?,?,?,?,?,?,?)`,
    ).bind(id, name, description, volume, days, price, unit, active, actorId, actorId).run();
  }
  await writeAudit(env, { actorType: "admin", actorId, eventType: productId ? "product.update" : "product.create", targetType: "product", targetId: id,
    details: { name, volume_gb: volume, validity_days: days, price_amount: price, active } });
  return id;
}

export async function setProductActive(env: Env, actorId: string, productId: string, active: boolean): Promise<void> {
  const result = await env.DB.prepare("UPDATE products SET active=?,updated_by=?,updated_at=? WHERE id=?")
    .bind(active ? 1 : 0, actorId, new Date().toISOString(), productId).run();
  if ((result.meta?.changes ?? 0) === 0) throw new ApiError(404, "PRODUCT_NOT_FOUND", "محصول پیدا نشد.");
  await writeAudit(env, { actorType: "admin", actorId, eventType: active ? "product.activate" : "product.deactivate", targetType: "product", targetId: productId });
}

export interface CreateOrderInput {
  userId: string;
  productId: string;
  configName: string;
  paymentMethod: "bank_transfer" | "wallet";
  idempotencyKey: string;
}

export async function createOrder(env: Env, input: CreateOrderInput): Promise<{ orderId: string; paymentId?: string; reused: boolean; status: string }> {
  const configName = input.configName.trim();
  if (!/^[A-Za-z][A-Za-z0-9]{2}$/.test(configName)) {
    throw new ApiError(400, "INVALID_CONFIG_NAME", "نام کانفیگ باید دقیقاً ۳ نویسه و به شکل یک حرف انگلیسی و دو حرف یا عدد باشد.");
  }
  if (!/^[A-Za-z0-9_-]{8,100}$/.test(input.idempotencyKey)) throw new ApiError(400, "INVALID_IDEMPOTENCY_KEY", "شناسهٔ درخواست معتبر نیست.");
  if (input.paymentMethod !== "bank_transfer" && input.paymentMethod !== "wallet") throw new ApiError(400, "INVALID_PAYMENT_METHOD", "روش پرداخت انتخاب‌شده معتبر نیست.");
  const prior = await first<{ id: string; status: string }>(env.DB,
    "SELECT id,status FROM orders WHERE user_id=? AND idempotency_key=?", input.userId, input.idempotencyKey);
  if (prior) {
    const payment = await first<{ id: string }>(env.DB, "SELECT id FROM payments WHERE order_id=? ORDER BY created_at LIMIT 1", prior.id);
    return { orderId: prior.id, paymentId: payment?.id, reused: true, status: prior.status };
  }
  const product = await first<{ id: string; name: string; volume_gb: number; validity_days: number; price_amount: number; currency_unit: string; active: number }>(
    env.DB, "SELECT id,name,volume_gb,validity_days,price_amount,currency_unit,active FROM products WHERE id=?", input.productId);
  if (!product || product.active !== 1) throw new ApiError(404, "PRODUCT_UNAVAILABLE", "این محصول فعال یا در دسترس نیست.");
  const orderId = newId("ord_");
  const paymentId = input.paymentMethod === "bank_transfer" ? newId("pay_") : undefined;
  const walletTxId = newId("wtx_");
  const status = input.paymentMethod === "bank_transfer" ? "pending_payment" : "paid_ready";
  const timestamp = new Date().toISOString();
  const orderInsert = env.DB.prepare(
    `INSERT INTO orders(id,user_id,product_id,product_name_snapshot,volume_gb_snapshot,validity_days_snapshot,price_amount_snapshot,currency_unit_snapshot,config_name,payment_method,status,idempotency_key,created_at,updated_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).bind(orderId, input.userId, product.id, product.name, product.volume_gb, product.validity_days, product.price_amount, product.currency_unit, configName, input.paymentMethod, status, input.idempotencyKey, timestamp, timestamp);
  try {
    if (input.paymentMethod === "bank_transfer") {
      await env.DB.batch([
        orderInsert,
        env.DB.prepare("INSERT INTO payments(id,user_id,order_id,payment_type,amount,currency_unit,status,idempotency_key) VALUES(?,?,?,'order',?,?,'awaiting_receipt',?)")
          .bind(paymentId!, input.userId, orderId, product.price_amount, product.currency_unit, `order:${orderId}`),
      ]);
    } else {
      const wallet = await first<{ balance: number }>(env.DB, "SELECT balance FROM wallets WHERE user_id=?", input.userId);
      if (!wallet || wallet.balance < product.price_amount) throw new ApiError(409, "INSUFFICIENT_WALLET", "موجودی کیف پول برای این خرید کافی نیست.");
      await env.DB.batch([
        orderInsert,
        env.DB.prepare(
          `INSERT INTO wallet_transactions(id,user_id,transaction_type,amount_delta,balance_before,balance_after,reason,order_id,actor_type,actor_id,idempotency_key)
           SELECT ?,user_id,'purchase',-?,balance,balance-?,'خرید محصول',?,'user',?,? FROM wallets WHERE user_id=?`,
        ).bind(walletTxId, product.price_amount, product.price_amount, orderId, input.userId, `order:${orderId}`, input.userId),
        env.DB.prepare("UPDATE wallets SET balance=balance-?,updated_at=? WHERE user_id=?")
          .bind(product.price_amount, timestamp, input.userId),
      ]);
    }
  } catch (error) {
    const duplicate = await first<{ id: string; status: string }>(env.DB,
      "SELECT id,status FROM orders WHERE user_id=? AND idempotency_key=?", input.userId, input.idempotencyKey);
    if (duplicate) return { orderId: duplicate.id, paymentId, reused: true, status: duplicate.status };
    if (input.paymentMethod === "wallet") {
      const wallet = await first<{ balance: number }>(env.DB, "SELECT balance FROM wallets WHERE user_id=?", input.userId);
      if (!wallet || wallet.balance < product.price_amount) throw new ApiError(409, "INSUFFICIENT_WALLET", "موجودی کیف پول برای این خرید کافی نیست.");
    }
    if (error instanceof ApiError) throw error;
    const duplicateName = await first<{ id: string }>(env.DB, "SELECT id FROM orders WHERE config_name=? COLLATE NOCASE", configName);
    if (duplicateName) throw new ApiError(409, "CONFIG_NAME_TAKEN", "این نام قبلاً استفاده شده است؛ نام دیگری انتخاب کنید.");
    throw new ApiError(409, "ORDER_CREATE_FAILED", "ثبت سفارش انجام نشد؛ اطلاعات را بررسی و دوباره تلاش کنید.");
  }
  if (input.paymentMethod === "wallet") {
    await writeAudit(env, { actorType: "user", actorId: input.userId, eventType: "wallet.purchase", targetType: "order", targetId: orderId,
      details: { amount: product.price_amount, currency_unit: product.currency_unit } });
  } else {
    await writeAudit(env, { actorType: "user", actorId: input.userId, eventType: "order.create", targetType: "order", targetId: orderId,
      details: { payment_method: input.paymentMethod, amount: product.price_amount } });
  }
  return { orderId, paymentId, reused: false, status };
}

export async function createWalletTopup(env: Env, userId: string, amountInput: unknown, idempotencyKey: string): Promise<{ paymentId: string; reused: boolean }> {
  const amount = positiveInteger(amountInput, "مبلغ شارژ");
  if (!/^[A-Za-z0-9_-]{8,100}$/.test(idempotencyKey)) throw new ApiError(400, "INVALID_IDEMPOTENCY_KEY", "شناسهٔ درخواست معتبر نیست.");
  const prior = await first<{ id: string }>(env.DB, "SELECT id FROM payments WHERE idempotency_key=?", `topup:${userId}:${idempotencyKey}`);
  if (prior) return { paymentId: prior.id, reused: true };
  const currencyRow = await first<{ value: string }>(env.DB, "SELECT value FROM system_settings WHERE key='currency_unit'");
  let currencyUnit = "";
  try {
    const parsed = JSON.parse(currencyRow?.value ?? '""') as unknown;
    if (typeof parsed === "string") currencyUnit = parsed;
  } catch { /* retain the safe empty default */ }
  const paymentId = newId("pay_");
  try {
    await env.DB.prepare(
      "INSERT INTO payments(id,user_id,payment_type,amount,currency_unit,status,idempotency_key) SELECT ?,?, 'wallet_topup', ?, ?, 'awaiting_receipt', ? FROM users WHERE id=?",
    ).bind(paymentId, userId, amount, currencyUnit, `topup:${userId}:${idempotencyKey}`, userId).run();
  } catch {
    const duplicate = await first<{ id: string }>(env.DB, "SELECT id FROM payments WHERE idempotency_key=?", `topup:${userId}:${idempotencyKey}`);
    if (duplicate) return { paymentId: duplicate.id, reused: true };
    throw new ApiError(404, "USER_NOT_FOUND", "حساب کاربری پیدا نشد.");
  }
  await writeAudit(env, { actorType: "user", actorId: userId, eventType: "wallet.topup.request", targetType: "payment", targetId: paymentId, details: { amount } });
  return { paymentId, reused: false };
}

async function downloadTelegramFile(env: Env, fileId: string): Promise<{ bytes: ArrayBuffer; contentType: string; size: number } | null> {
  if (!env.BOT_TOKEN || !env.RECEIPTS) return null;
  const metaResponse = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/getFile?file_id=${encodeURIComponent(fileId)}`);
  if (!metaResponse.ok) throw new ApiError(502, "TELEGRAM_FILE_LOOKUP_FAILED", "دریافت رسید از تلگرام انجام نشد.");
  const meta = await metaResponse.json() as { ok: boolean; result?: { file_path?: string; file_size?: number } };
  const filePath = meta.result?.file_path;
  if (!meta.ok || !filePath || (meta.result?.file_size ?? 0) > 10_000_000) throw new ApiError(413, "RECEIPT_TOO_LARGE", "حجم رسید بیشتر از حد مجاز است.");
  const fileResponse = await fetch(`https://api.telegram.org/file/bot${env.BOT_TOKEN}/${filePath}`);
  if (!fileResponse.ok) throw new ApiError(502, "TELEGRAM_FILE_DOWNLOAD_FAILED", "ذخیرهٔ رسید انجام نشد.");
  const bytes = await fileResponse.arrayBuffer();
  if (bytes.byteLength > 10_000_000) throw new ApiError(413, "RECEIPT_TOO_LARGE", "حجم رسید بیشتر از حد مجاز است.");
  return { bytes, contentType: fileResponse.headers.get("content-type") ?? "application/octet-stream", size: bytes.byteLength };
}

export async function attachReceipt(env: Env, userId: string, paymentId: string, fileId: string, fallbackSize = 0, contentType = "image/jpeg"): Promise<void> {
  if (!fileId || fileId.length > 512) throw new ApiError(400, "INVALID_RECEIPT", "فایل رسید معتبر نیست.");
  const payment = await first<{ id: string; order_id: string | null; status: string }>(env.DB,
    "SELECT id,order_id,status FROM payments WHERE id=? AND user_id=?", paymentId, userId);
  if (!payment || payment.status !== "awaiting_receipt") throw new ApiError(409, "PAYMENT_NOT_AWAITING_RECEIPT", "این درخواست پرداخت دیگر منتظر رسید نیست.");

  const downloaded = await downloadTelegramFile(env, fileId);
  const receiptId = newId("rcpt_");
  let storageKind: "r2" | "telegram_file" = "telegram_file";
  let objectKey: string | null = null;
  let storedContentType = contentType;
  let size = fallbackSize;
  if (downloaded && env.RECEIPTS) {
    objectKey = `receipts/${paymentId}/${receiptId}`;
    storedContentType = downloaded.contentType;
    size = downloaded.size;
    await env.RECEIPTS.put(objectKey, downloaded.bytes, { httpMetadata: { contentType: storedContentType } });
    storageKind = "r2";
  }
  if (size > 10_000_000) throw new ApiError(413, "RECEIPT_TOO_LARGE", "حجم رسید بیشتر از حد مجاز است.");
  const updatePayment = env.DB.prepare("UPDATE payments SET status='pending_review' WHERE id=? AND user_id=? AND status='awaiting_receipt'")
    .bind(paymentId, userId);
  const insertReceipt = env.DB.prepare(
    `INSERT INTO payment_receipts(id,payment_id,storage_kind,object_key,telegram_file_id,content_type,size_bytes)
     SELECT ?,?,?,?, ?,?,? WHERE changes()=1`,
  ).bind(receiptId, paymentId, storageKind, objectKey, storageKind === "telegram_file" ? fileId : null, storedContentType, size);
  const statements: D1PreparedStatement[] = [updatePayment, insertReceipt];
  if (payment.order_id) {
    statements.push(env.DB.prepare("UPDATE orders SET status='awaiting_review',updated_at=? WHERE id=? AND status='pending_payment' AND changes()>=0")
      .bind(new Date().toISOString(), payment.order_id));
  }
  const results = await env.DB.batch(statements);
  if ((results[0]?.meta?.changes ?? 0) === 0) {
    if (objectKey) await env.RECEIPTS?.delete(objectKey);
    throw new ApiError(409, "PAYMENT_NOT_AWAITING_RECEIPT", "این رسید قبلاً ثبت شده یا پرداخت تغییر وضعیت داده است.");
  }
  await writeAudit(env, { actorType: "user", actorId: userId, eventType: "payment.receipt.submit", targetType: "payment", targetId: paymentId,
    details: { receipt_id: receiptId, storage_kind: storageKind, size_bytes: size } });
}

export async function reviewPayment(env: Env, adminId: string, paymentId: string, decision: "approve" | "reject", reason = "", requestId?: string): Promise<void> {
  const payment = await first<{ id: string; user_id: string; order_id: string | null; payment_type: string; amount: number; status: string }>(
    env.DB, "SELECT id,user_id,order_id,payment_type,amount,status FROM payments WHERE id=?", paymentId);
  if (!payment) throw new ApiError(404, "PAYMENT_NOT_FOUND", "پرداخت پیدا نشد.");
  if (payment.status !== "pending_review") throw new ApiError(409, "PAYMENT_ALREADY_REVIEWED", "این پرداخت قبلاً بررسی شده است.");
  if (decision === "reject" && text(reason, 500).length < 3) throw new ApiError(400, "REJECTION_REASON_REQUIRED", "برای رد پرداخت دلیل کوتاهی ثبت کنید.");
  const timestamp = new Date().toISOString();
  const status = decision === "approve" ? "approved" : "rejected";
  const guardedUpdate = env.DB.prepare(
    `UPDATE payments SET status=?,reviewed_by=?,reject_reason=?,reviewed_at=?
      WHERE id=? AND status='pending_review'
        AND (order_id IS NULL OR EXISTS (SELECT 1 FROM orders o WHERE o.id=payments.order_id AND o.status='awaiting_review'))
        AND (payment_type<>'wallet_topup' OR EXISTS (SELECT 1 FROM wallets w WHERE w.user_id=payments.user_id))`,
  ).bind(status, adminId, decision === "reject" ? text(reason, 500) : null, timestamp, paymentId);
  const batch: D1PreparedStatement[] = [guardedUpdate];
  if (payment.payment_type === "wallet_topup" && decision === "approve") {
    batch.push(env.DB.prepare(
      `INSERT INTO wallet_transactions(id,user_id,transaction_type,amount_delta,balance_before,balance_after,reason,payment_id,actor_type,actor_id,idempotency_key)
       SELECT ?,w.user_id,'topup',?,w.balance,w.balance+?,'تأیید شارژ کیف پول',?,'admin',?,? FROM wallets w WHERE w.user_id=? AND changes()=1`,
    ).bind(newId("wtx_"), payment.amount, payment.amount, paymentId, adminId, `payment:${paymentId}`, payment.user_id));
    batch.push(env.DB.prepare("UPDATE wallets SET balance=balance+?,updated_at=? WHERE user_id=? AND changes()=1")
      .bind(payment.amount, timestamp, payment.user_id));
  } else if (payment.order_id) {
    batch.push(env.DB.prepare("UPDATE orders SET status=?,updated_at=? WHERE id=? AND status='awaiting_review' AND changes()=1")
      .bind(decision === "approve" ? "paid_ready" : "rejected", timestamp, payment.order_id));
  }
  batch.push(env.DB.prepare(
    `INSERT INTO audit_logs(id,actor_type,actor_id,event_type,target_type,target_id,details_json,result,request_id)
     SELECT ?,'admin',?,?, 'payment',?,?, 'success',? WHERE changes()=1`,
  ).bind(newId("audit_"), adminId, `payment.${decision}`, paymentId, JSON.stringify({ reason: decision === "reject" ? text(reason, 500) : undefined, amount: payment.amount }), requestId ?? null));
  const results = await env.DB.batch(batch);
  if ((results[0]?.meta?.changes ?? 0) === 0) throw new ApiError(409, "PAYMENT_ALREADY_REVIEWED", "وضعیت پرداخت تغییر کرده است؛ فهرست را تازه‌سازی کنید.");
  if (payment.payment_type === "wallet_topup" && decision === "approve" && (results[1]?.meta?.changes ?? 0) !== 1) {
    throw new ApiError(409, "WALLET_CREDIT_FAILED", "ثبت تراکنش کیف پول انجام نشد.");
  }
}

export async function listOrders(env: Env, limit: number, offset: number): Promise<Array<Record<string, unknown>>> {
  return all(env.DB,
    `SELECT o.id,o.config_name,o.product_name_snapshot,o.volume_gb_snapshot,o.validity_days_snapshot,o.price_amount_snapshot,o.currency_unit_snapshot,o.payment_method,o.status,o.created_at,u.telegram_id,u.username,u.first_name
       FROM orders o JOIN users u ON u.id=o.user_id ORDER BY o.created_at DESC LIMIT ? OFFSET ?`, limit, offset);
}

export async function listPayments(env: Env, limit: number, offset: number): Promise<Array<Record<string, unknown>>> {
  return all(env.DB,
    `SELECT p.id,p.user_id,p.order_id,p.payment_type,p.amount,p.currency_unit,p.status,p.reject_reason,p.created_at,p.reviewed_at,
            u.telegram_id,u.username,u.first_name,o.config_name,
            (SELECT r.id FROM payment_receipts r WHERE r.payment_id=p.id ORDER BY r.created_at DESC LIMIT 1) AS receipt_id
       FROM payments p JOIN users u ON u.id=p.user_id LEFT JOIN orders o ON o.id=p.order_id
      ORDER BY p.created_at DESC LIMIT ? OFFSET ?`, limit, offset);
}

export async function getReceipt(env: Env, receiptId: string): Promise<{ body: ReadableStream<Uint8Array> | ArrayBuffer; contentType: string } | null> {
  const receipt = await first<{ storage_kind: string; object_key: string | null; telegram_file_id: string | null; content_type: string }>(
    env.DB, "SELECT storage_kind,object_key,telegram_file_id,content_type FROM payment_receipts WHERE id=?", receiptId);
  if (!receipt) return null;
  if (receipt.storage_kind === "r2" && receipt.object_key && env.RECEIPTS) {
    const object = await env.RECEIPTS.get(receipt.object_key);
    if (!object) return null;
    return { body: object.body, contentType: receipt.content_type };
  }
  if (receipt.storage_kind === "telegram_file" && receipt.telegram_file_id && env.BOT_TOKEN) {
    const metaResponse = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/getFile?file_id=${encodeURIComponent(receipt.telegram_file_id)}`);
    if (!metaResponse.ok) throw new ApiError(502, "RECEIPT_FETCH_FAILED", "نمایش رسید از تلگرام انجام نشد.");
    const meta = await metaResponse.json() as { ok: boolean; result?: { file_path?: string } };
    if (!meta.ok || !meta.result?.file_path) throw new ApiError(502, "RECEIPT_FETCH_FAILED", "نمایش رسید از تلگرام انجام نشد.");
    const response = await fetch(`https://api.telegram.org/file/bot${env.BOT_TOKEN}/${meta.result.file_path}`);
    if (!response.ok) throw new ApiError(502, "RECEIPT_FETCH_FAILED", "نمایش رسید از تلگرام انجام نشد.");
    return { body: response.body ?? await response.arrayBuffer(), contentType: receipt.content_type };
  }
  throw new ApiError(503, "RECEIPT_STORAGE_UNAVAILABLE", "فضای نگهداری رسید در دسترس نیست.");
}
