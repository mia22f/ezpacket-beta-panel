import type { Env, TelegramInlineKeyboard, TelegramMessage } from "../types";
import { first } from "../db";
import { ApiError, newId } from "../utils";

export interface TelegramChat {
  id: number;
  type: string;
  title?: string;
  is_forum?: boolean;
}
export interface TelegramMember {
  status: string;
  user?: { id: number; is_bot?: boolean };
  can_manage_topics?: boolean;
}
export interface TelegramTopic {
  message_thread_id: number;
  name: string;
}

const TOPICS = [
  { key: "orders", title: "سفارش‌ها" },
  { key: "payments", title: "پرداخت‌ها" },
  { key: "support", title: "پشتیبانی" },
  { key: "users", title: "کاربران" },
  { key: "products", title: "محصولات" },
  { key: "wallet", title: "کیف پول" },
  { key: "reports", title: "گزارش‌ها" },
  { key: "technical", title: "رویدادهای فنی" },
  { key: "admins", title: "مدیران و نقش‌ها" },
] as const;

export async function telegramCall<T>(env: Env, method: string, params: Record<string, unknown>): Promise<T> {
  if (!env.BOT_TOKEN) throw new ApiError(503, "BOT_NOT_CONFIGURED", "توکن ربات در این محیط تنظیم نشده است.");
  let response: Response;
  try {
    response = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(params),
      signal: AbortSignal.timeout(12_000),
    });
  } catch {
    throw new ApiError(502, "TELEGRAM_UNAVAILABLE", "ارتباط با تلگرام برقرار نشد؛ کمی بعد دوباره تلاش کنید.");
  }
  let body: { ok?: boolean; result?: T; description?: string; error_code?: number };
  try { body = await response.json() as typeof body; }
  catch { throw new ApiError(502, "TELEGRAM_BAD_RESPONSE", "پاسخ تلگرام قابل پردازش نبود."); }
  if (!response.ok || !body.ok || body.result === undefined) {
    const description = typeof body.description === "string" ? body.description.slice(0, 300) : "";
    console.warn(JSON.stringify({ event: "telegram_api_error", method, status: response.status, error_code: body.error_code, description }));
    throw new ApiError(502, "TELEGRAM_API_ERROR", "تلگرام عملیات را نپذیرفت؛ دسترسی ربات و تنظیمات را بررسی کنید.");
  }
  return body.result;
}

export async function sendMessage(
  env: Env,
  chatId: string | number,
  message: string,
  options: { threadId?: number; keyboard?: TelegramInlineKeyboard } = {},
): Promise<TelegramMessage> {
  return telegramCall<TelegramMessage>(env, "sendMessage", {
    chat_id: chatId,
    text: message.slice(0, 4096),
    ...(options.threadId ? { message_thread_id: options.threadId } : {}),
    ...(options.keyboard ? { reply_markup: { inline_keyboard: options.keyboard } } : {}),
  });
}

export async function sendAdminTopicMessage(env: Env, topicKey: string, message: string, keyboard?: TelegramInlineKeyboard): Promise<TelegramMessage> {
  const topic = await first<{ chat_id: string; message_thread_id: number; is_verified: number }>(
    env.DB,
    `SELECT t.chat_id,t.message_thread_id,c.is_verified FROM telegram_topics t JOIN telegram_admin_chats c ON c.chat_id=t.chat_id
      WHERE t.topic_key=? AND t.is_active=1 AND c.is_verified=1 ORDER BY c.verified_at DESC LIMIT 1`, topicKey);
  if (!topic) throw new ApiError(503, "ADMIN_TOPIC_NOT_READY", "گروه ادمین و Topic مربوطه هنوز راه‌اندازی نشده است.");
  return sendMessage(env, topic.chat_id, message, { threadId: topic.message_thread_id, keyboard });
}

export async function sendAdminReceiptPrivate(env: Env, telegramUserId: string, paymentId: string): Promise<void> {
  if (!env.BOT_TOKEN) throw new ApiError(503, "BOT_NOT_CONFIGURED", "توکن ربات در این محیط تنظیم نشده است.");
  const receipt = await first<{ storage_kind: string; object_key: string | null; telegram_file_id: string | null; content_type: string; receipt_id: string }>(
    env.DB,
    `SELECT r.storage_kind,r.object_key,r.telegram_file_id,r.content_type,r.id AS receipt_id
       FROM payment_receipts r JOIN payments p ON p.id=r.payment_id
      WHERE p.id=? ORDER BY r.created_at DESC LIMIT 1`, paymentId,
  );
  if (!receipt) throw new ApiError(404, "RECEIPT_NOT_FOUND", "برای این پرداخت رسیدی ثبت نشده است.");
  const isImage = receipt.content_type.toLowerCase().startsWith("image/");
  const mediaField = isImage ? "photo" : "document";
  const method = isImage ? "sendPhoto" : "sendDocument";
  const caption = `رسید خصوصی پرداخت ${paymentId}`;
  if (receipt.storage_kind === "telegram_file" && receipt.telegram_file_id) {
    await telegramCall(env, method, { chat_id: telegramUserId, [mediaField]: receipt.telegram_file_id, caption });
    return;
  }
  if (receipt.storage_kind !== "r2" || !receipt.object_key || !env.RECEIPTS) {
    throw new ApiError(503, "RECEIPT_STORAGE_UNAVAILABLE", "فضای نگهداری رسید در دسترس نیست.");
  }
  const object = await env.RECEIPTS.get(receipt.object_key);
  if (!object) throw new ApiError(404, "RECEIPT_NOT_FOUND", "فایل رسید پیدا نشد.");
  if (object.size > 10_000_000) throw new ApiError(413, "RECEIPT_TOO_LARGE", "حجم رسید بیشتر از حد مجاز است.");
  const form = new FormData();
  form.append("chat_id", telegramUserId);
  form.append("caption", caption);
  form.append(mediaField, new File([await object.arrayBuffer()], receipt.receipt_id, { type: receipt.content_type }));
  let response: Response;
  try {
    response = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
      method: "POST", body: form, signal: AbortSignal.timeout(12_000),
    });
  } catch {
    throw new ApiError(502, "TELEGRAM_UNAVAILABLE", "ارسال خصوصی رسید به تلگرام انجام نشد.");
  }
  const body = await response.json().catch(() => null) as { ok?: boolean } | null;
  if (!response.ok || !body?.ok) throw new ApiError(502, "TELEGRAM_RECEIPT_DELIVERY_FAILED", "ارسال خصوصی رسید به تلگرام انجام نشد.");
}

export async function setupAdminGroup(env: Env, actorId: string, chatIdInput: string): Promise<{ chatId: string; title: string; topics: number }> {
  const chatId = chatIdInput.trim();
  if (!/^-?\d{5,24}$/.test(chatId)) throw new ApiError(400, "INVALID_CHAT_ID", "شناسهٔ عددی گروه معتبر نیست.");
  const chat = await telegramCall<TelegramChat>(env, "getChat", { chat_id: chatId });
  if (chat.type !== "supergroup") throw new ApiError(422, "GROUP_NOT_SUPERGROUP", "گروه باید از نوع Supergroup باشد.");
  if (chat.is_forum !== true) throw new ApiError(422, "GROUP_TOPICS_DISABLED", "Topics گروه فعال نیست؛ در تنظیمات گروه Topics را روشن کنید.");
  const bot = await telegramCall<{ id: number; is_bot: boolean }>(env, "getMe", {});
  const membership = await telegramCall<TelegramMember>(env, "getChatMember", { chat_id: chatId, user_id: bot.id });
  if (membership.status !== "administrator" || membership.can_manage_topics !== true) {
    throw new ApiError(422, "BOT_TOPIC_PERMISSION_MISSING", "بات باید ادمین گروه باشد و مجوز مدیریت Topicها (can_manage_topics) داشته باشد.");
  }

  const lockScope = "telegram-topic-setup";
  await env.DB.prepare("DELETE FROM idempotency_keys WHERE scope=? AND key=? AND created_at<strftime('%Y-%m-%dT%H:%M:%fZ','now','-5 minutes')")
    .bind(lockScope, chatId).run();
  const lockToken = newId("setup_");
  const lock = await env.DB.prepare("INSERT OR IGNORE INTO idempotency_keys(scope,key,result_id) VALUES(?,?,?)")
    .bind(lockScope, chatId, lockToken).run();
  if ((lock.meta?.changes ?? 0) !== 1) throw new ApiError(409, "TOPIC_SETUP_IN_PROGRESS", "راه‌اندازی این گروه هم‌اکنون در جریان است؛ کمی بعد دوباره تلاش کنید.");
  try {
  await env.DB.prepare(
    `INSERT INTO telegram_admin_chats(chat_id,chat_title,is_forum,is_verified,setup_by_admin_id,verified_at)
     VALUES(?,?,1,1,?,?) ON CONFLICT(chat_id) DO UPDATE SET chat_title=excluded.chat_title,is_forum=1,is_verified=1,setup_by_admin_id=excluded.setup_by_admin_id,verified_at=excluded.verified_at`,
  ).bind(chatId, chat.title ?? "گروه مدیران", actorId, new Date().toISOString()).run();

  let createdOrLinked = 0;
  try {
    for (const definition of TOPICS) {
      const known = await first<{ message_thread_id: number }>(env.DB,
        "SELECT message_thread_id FROM telegram_topics WHERE chat_id=? AND topic_key=?", chatId, definition.key);
      let threadId = known?.message_thread_id;
      if (!threadId) {
        const topic = await telegramCall<TelegramTopic>(env, "createForumTopic", { chat_id: chatId, name: definition.title });
        threadId = topic.message_thread_id;
        await env.DB.prepare(
          "INSERT OR IGNORE INTO telegram_topics(id,chat_id,topic_key,title_fa,message_thread_id,is_active) VALUES(?,?,?,?,?,1)",
        ).bind(newId("topic_"), chatId, definition.key, definition.title, threadId).run();
        const persisted = await first<{ message_thread_id: number }>(env.DB,
          "SELECT message_thread_id FROM telegram_topics WHERE chat_id=? AND topic_key=?", chatId, definition.key);
        if (!persisted) throw new ApiError(503, "TOPIC_MAPPING_FAILED", "ذخیرهٔ نگاشت Topic در پایگاه داده انجام نشد.");
        threadId = persisted.message_thread_id;
      }
      createdOrLinked += 1;
    }
  } catch (error) {
    await env.DB.prepare("UPDATE telegram_admin_chats SET is_verified=0 WHERE chat_id=?").bind(chatId).run();
    throw error;
  }
  await sendMessage(env, chatId, "گروه مدیریت EZpacket_beta آماده شد. پیام‌های عملیاتی در Topicهای مربوط ارسال می‌شوند.");
  return { chatId, title: chat.title ?? "گروه مدیران", topics: createdOrLinked };
  } finally {
    await env.DB.prepare("DELETE FROM idempotency_keys WHERE scope=? AND key=? AND result_id=?")
      .bind(lockScope, chatId, lockToken).run();
  }
}

export async function sendUserNotification(env: Env, telegramId: string, text: string): Promise<void> {
  await sendMessage(env, telegramId, text);
}

export async function isTelegramAdmin(env: Env, chatId: string | number, userId: number): Promise<boolean> {
  try {
    const member = await telegramCall<TelegramMember>(env, "getChatMember", { chat_id: chatId, user_id: userId });
    return ["administrator", "creator"].includes(member.status);
  } catch {
    return false;
  }
}
