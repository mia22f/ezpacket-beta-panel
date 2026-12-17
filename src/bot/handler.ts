import type { Env, TelegramCallbackQuery, TelegramInlineKeyboard, TelegramMessage, TelegramUpdate } from "../types";
import { all, first } from "../db";
import { writeAudit } from "../services/audit";
import { attachReceipt, createOrder, createWalletTopup, ensureTelegramUser, getPublicProducts, saveProduct, reviewPayment, setProductActive } from "../services/commerce";
import { readSettings } from "../services/settings";
import { claimTicket, createTicket, replyToTicket, setTicketClosed, transferTicket } from "../services/support";
import { adjustWallet } from "../services/wallet";
import { createTopicAdmin, createTopicRole, deleteTopicRole, setTopicAdminActive, setTopicAdminRole, updateTopicRolePermissions } from "../services/admin-management";
import { applyButtonStyle, type ButtonColor } from "../telegram/button-styles";
import { isTelegramAdmin, sendAdminReceiptPrivate, sendAdminTopicMessage, sendMessage, sendUserNotification, setupAdminGroup, telegramCall } from "../telegram/api";
import { ApiError, newId, parseObject, text } from "../utils";

interface ConversationRow { flow_key: string; step_key: string; state_json: string; expires_at: string }
interface TgAdmin { id: string; telegram_user_id: string; is_owner: number; active: number; display_name: string }

async function buttonColor(env: Env): Promise<ButtonColor> {
  const settings = await readSettings(env, false);
  const color = settings.button_color;
  return color === "red" || color === "blue" || color === "green" ? color : "default";
}

async function keyboard(env: Env, rows: Array<Array<{ text: string; callback_data?: string }>>): Promise<TelegramInlineKeyboard> {
  const color = await buttonColor(env);
  return rows.map((row) => row.map((button, index) => applyButtonStyle(button, button.callback_data?.includes("approve") ? "green" : button.callback_data?.includes("reject") ? "red" : color)));
}

async function userMenu(env: Env, chatId: string | number, message = "از منوی زیر انتخاب کنید:"): Promise<void> {
  await sendMessage(env, chatId, message, { keyboard: await keyboard(env, [
    [{ text: "خرید کانفیگ", callback_data: "u:products" }, { text: "دریافت کانفیگ تستی", callback_data: "u:trial" }],
    [{ text: "حساب کاربری من", callback_data: "u:account" }, { text: "کیف پول", callback_data: "u:wallet" }],
    [{ text: "دعوت از دوستان", callback_data: "u:ref" }, { text: "پشتیبانی", callback_data: "u:support" }],
    [{ text: "راهنمای استفاده", callback_data: "u:help" }, { text: "انصراف", callback_data: "u:cancel" }],
  ]) });
}

async function saveUserFlow(env: Env, userId: string, chatId: string, flow: string, step: string, state: Record<string, unknown>): Promise<void> {
  const expiresAt = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();
  await env.DB.prepare(
    `INSERT INTO user_conversations(user_id,chat_id,flow_key,step_key,state_json,expires_at,updated_at) VALUES(?,?,?,?,?,?,?)
     ON CONFLICT(user_id) DO UPDATE SET chat_id=excluded.chat_id,flow_key=excluded.flow_key,step_key=excluded.step_key,state_json=excluded.state_json,expires_at=excluded.expires_at,updated_at=excluded.updated_at`,
  ).bind(userId, chatId, flow, step, JSON.stringify(state), expiresAt, new Date().toISOString()).run();
}
async function getUserFlow(env: Env, userId: string): Promise<{ row: ConversationRow; state: Record<string, unknown> } | null> {
  const row = await first<ConversationRow>(env.DB, "SELECT flow_key,step_key,state_json,expires_at FROM user_conversations WHERE user_id=?", userId);
  if (!row) return null;
  if (row.expires_at <= new Date().toISOString()) { await clearUserFlow(env, userId); return null; }
  return { row, state: parseObject(row.state_json) };
}
async function clearUserFlow(env: Env, userId: string): Promise<void> {
  await env.DB.prepare("DELETE FROM user_conversations WHERE user_id=?").bind(userId).run();
}

async function saveAdminFlow(env: Env, telegramUserId: string, chatId: string, threadId: number | null, flow: string, step: string, state: Record<string, unknown>): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO admin_conversations(id,telegram_user_id,chat_id,message_thread_id,flow_key,step_key,state_json,expires_at,updated_at)
     VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(telegram_user_id,chat_id) DO UPDATE SET message_thread_id=excluded.message_thread_id,flow_key=excluded.flow_key,step_key=excluded.step_key,state_json=excluded.state_json,expires_at=excluded.expires_at,updated_at=excluded.updated_at`,
  ).bind(newId("conv_"), telegramUserId, chatId, threadId, flow, step, JSON.stringify(state), new Date(Date.now() + 60 * 60 * 1000).toISOString(), new Date().toISOString()).run();
}
async function getAdminFlow(env: Env, telegramUserId: string, chatId: string): Promise<{ row: ConversationRow & { message_thread_id: number | null }; state: Record<string, unknown> } | null> {
  const row = await first<ConversationRow & { message_thread_id: number | null }>(env.DB,
    "SELECT flow_key,step_key,state_json,expires_at,message_thread_id FROM admin_conversations WHERE telegram_user_id=? AND chat_id=?", telegramUserId, chatId);
  if (!row) return null;
  if (row.expires_at <= new Date().toISOString()) { await clearAdminFlow(env, telegramUserId, chatId); return null; }
  return { row, state: parseObject(row.state_json) };
}
async function clearAdminFlow(env: Env, telegramUserId: string, chatId: string): Promise<void> {
  await env.DB.prepare("DELETE FROM admin_conversations WHERE telegram_user_id=? AND chat_id=?").bind(telegramUserId, chatId).run();
}

async function getAdmin(env: Env, telegramUserId: number): Promise<TgAdmin | null> {
  return first<TgAdmin>(env.DB,
    "SELECT id,telegram_user_id,is_owner,active,display_name FROM admins WHERE telegram_user_id=? AND active=1", String(telegramUserId));
}
async function adminPermissions(env: Env, adminId: string): Promise<Set<string>> {
  const rows = await all<{ name: string }>(env.DB,
    "SELECT DISTINCT p.name FROM permissions p JOIN role_permissions rp ON rp.permission_id=p.id JOIN admin_roles ar ON ar.role_id=rp.role_id WHERE ar.admin_id=?", adminId);
  return new Set(rows.map((row) => row.name));
}
function can(admin: TgAdmin, permissions: Set<string>, permission: string): boolean {
  return admin.is_owner === 1 || permissions.has(permission);
}
async function ensureAdminContext(env: Env, personId: number, chatId: string, threadId?: number): Promise<{ admin: TgAdmin; permissions: Set<string> } | null> {
  const admin = await getAdmin(env, personId);
  if (!admin) return null;
  if (threadId !== undefined) {
    const chat = await first<{ is_verified: number }>(env.DB, "SELECT is_verified FROM telegram_admin_chats WHERE chat_id=?", chatId);
    if (!chat || chat.is_verified !== 1) return null;
    if (!(await isTelegramAdmin(env, chatId, personId))) return null;
  }
  return { admin, permissions: await adminPermissions(env, admin.id) };
}

async function userHome(env: Env, person: NonNullable<TelegramMessage["from"]>, chatId: string, startParameter?: string): Promise<void> {
  const referral = startParameter?.startsWith("ref_") ? startParameter.slice(4) : undefined;
  const user = await ensureTelegramUser(env, person, referral);
  const status = await first<{ status: string }>(env.DB, "SELECT status FROM users WHERE id=?", user.id);
  if (status?.status === "blocked") { await sendMessage(env, chatId, "دسترسی حساب شما غیرفعال است. برای پیگیری با پشتیبانی تماس بگیرید."); return; }
  const settings = await readSettings(env, false);
  await userMenu(env, chatId, typeof settings.start_message === "string" ? settings.start_message : "به ربات ایزی‌پکت خوش آمدید.");
}

async function accountMessage(env: Env, userId: string, chatId: string): Promise<void> {
  const user = await first<{ telegram_id: string; username: string | null; first_name: string; created_at: string }>(env.DB,
    "SELECT telegram_id,username,first_name,created_at FROM users WHERE id=?", userId);
  const wallet = await first<{ balance: number; currency_unit: string }>(env.DB, "SELECT balance,currency_unit FROM wallets WHERE user_id=?", userId);
  const counts = await first<{ orders: number; current: number }>(env.DB,
    "SELECT COUNT(*) AS orders, SUM(CASE WHEN status IN ('pending_payment','awaiting_review','paid_ready') THEN 1 ELSE 0 END) AS current FROM orders WHERE user_id=?", userId);
  await sendMessage(env, chatId,
    `حساب کاربری\nنام: ${user?.first_name ?? "کاربر"}\nشناسهٔ تلگرام: ${user?.telegram_id ?? "—"}\nتاریخ عضویت: ${user?.created_at ?? "—"}\nموجودی کیف پول: ${wallet?.balance ?? 0} ${wallet?.currency_unit ?? ""}\nتعداد سفارش‌ها: ${counts?.orders ?? 0}\nسفارش‌های جاری: ${counts?.current ?? 0}`,
    { keyboard: await keyboard(env, [[{ text: "بازگشت به منو", callback_data: "u:home" }]]) });
}

async function walletMessage(env: Env, userId: string, chatId: string): Promise<void> {
  const wallet = await first<{ balance: number; currency_unit: string }>(env.DB, "SELECT balance,currency_unit FROM wallets WHERE user_id=?", userId);
  const transactions = await all<{ transaction_type: string; amount_delta: number; reason: string; created_at: string }>(env.DB,
    "SELECT transaction_type,amount_delta,reason,created_at FROM wallet_transactions WHERE user_id=? ORDER BY created_at DESC LIMIT 5", userId);
  const history = transactions.length ? transactions.map((tx) => `${tx.amount_delta > 0 ? "+" : ""}${tx.amount_delta} — ${tx.reason}`).join("\n") : "تراکنشی ثبت نشده است.";
  await sendMessage(env, chatId, `کیف پول شما\nموجودی: ${wallet?.balance ?? 0} ${wallet?.currency_unit ?? ""}\n\nآخرین تراکنش‌ها:\n${history}`,
    { keyboard: await keyboard(env, [[{ text: "درخواست شارژ", callback_data: "u:topup" }, { text: "بازگشت", callback_data: "u:home" }]]) });
}

async function sendProducts(env: Env, chatId: string | number): Promise<void> {
  const settings = await readSettings(env, false);
  if (settings.sales_enabled !== true) { await sendMessage(env, chatId, "فروش در حال حاضر غیرفعال است."); return; }
  const products = await getPublicProducts(env);
  if (!products.length) { await sendMessage(env, chatId, "در حال حاضر محصول فعالی برای خرید وجود ندارد."); return; }
  const rows = products.map((product) => [{ text: `${product.name} — ${product.volume_gb} گیگابایت / ${product.validity_days} روز`, callback_data: `u:product:${product.id}` }]);
  rows.push([{ text: "بازگشت", callback_data: "u:home" }]);
  await sendMessage(env, chatId, "محصول موردنظر را انتخاب کنید:", { keyboard: await keyboard(env, rows) });
}

async function paymentInstructions(env: Env, chatId: string, paymentId: string, orderId: string, userId: string): Promise<void> {
  const payment = await first<{ amount: number; currency_unit: string; order_id: string | null }>(env.DB,
    "SELECT amount,currency_unit,order_id FROM payments WHERE id=?", paymentId);
  const settings = await readSettings(env, true);
  const cardNumber = typeof settings.card_number === "string" ? settings.card_number : "";
  const holder = typeof settings.card_holder_name === "string" ? settings.card_holder_name : "";
  if (!cardNumber || !holder) {
    await clearUserFlow(env, userId);
    await sendMessage(env, chatId, `سفارش ${orderId} ثبت شد؛ مبلغ ${payment?.amount ?? 0} ${payment?.currency_unit ?? ""} است. اطلاعات کارت مقصد هنوز توسط مدیر تنظیم نشده است. پس از تنظیم کارت، برای ادامه با پشتیبانی تماس بگیرید.`);
    return;
  }
  await saveUserFlow(env, userId, chatId, "payment", "awaiting_receipt", { paymentId, orderId });
  await sendMessage(env, chatId,
    `مبلغ پرداخت: ${payment?.amount ?? 0} ${payment?.currency_unit ?? ""}\nشماره کارت: ${cardNumber}\nبه نام: ${holder}\n\nپس از کارت‌به‌کارت، تصویر رسید را همین‌جا ارسال کنید. تا بررسی مدیر، سفارش در انتظار تأیید می‌ماند.`,
    { keyboard: await keyboard(env, [[{ text: "انصراف", callback_data: "u:cancel" }]]) });
}

async function handleUserCallback(env: Env, callback: TelegramCallbackQuery): Promise<void> {
  const message = callback.message;
  if (!message || message.chat.type !== "private") return;
  const chatId = String(message.chat.id);
  const user = await ensureTelegramUser(env, callback.from);
  const userStatus = await first<{ status: string }>(env.DB, "SELECT status FROM users WHERE id=?", user.id);
  if (userStatus?.status === "blocked") { await sendMessage(env, chatId, "دسترسی حساب شما غیرفعال است."); return; }
  const data = callback.data ?? "";
  if (data === "u:home") { await clearUserFlow(env, user.id); await userMenu(env, chatId); return; }
  if (data === "u:cancel") { await clearUserFlow(env, user.id); await userMenu(env, chatId, "عملیات لغو شد."); return; }
  if (data === "u:products") { await sendProducts(env, chatId); return; }
  if (data.startsWith("u:product:")) {
    const productId = data.slice("u:product:".length);
    const product = await first<{ id: string; name: string; volume_gb: number; validity_days: number; price_amount: number; currency_unit: string; active: number }>(env.DB,
      "SELECT id,name,volume_gb,validity_days,price_amount,currency_unit,active FROM products WHERE id=?", productId);
    if (!product || product.active !== 1) throw new ApiError(404, "PRODUCT_UNAVAILABLE", "محصول در دسترس نیست.");
    await saveUserFlow(env, user.id, chatId, "purchase", "config_name", { productId, idempotencyKey: crypto.randomUUID().replaceAll("-", "") });
    await sendMessage(env, chatId, `${product.name}\nحجم: ${product.volume_gb} گیگابایت\nمدت اعتبار: ${product.validity_days} روز\nقیمت: ${product.price_amount} ${product.currency_unit}\n\nنام سه‌نویسه‌ای کانفیگ را بفرستید؛ حرف اول انگلیسی و دو نویسهٔ بعدی حرف انگلیسی یا عدد باشد.`,
      { keyboard: await keyboard(env, [[{ text: "انصراف", callback_data: "u:cancel" }]]) });
    return;
  }
  if (data === "u:pay:bank" || data === "u:pay:wallet") {
    const flow = await getUserFlow(env, user.id);
    if (!flow || flow.row.flow_key !== "purchase" || flow.row.step_key !== "payment_method") {
      await sendMessage(env, chatId, "مرحلهٔ خرید پیدا نشد؛ از منوی خرید دوباره شروع کنید.");
      return;
    }
    const settings = await readSettings(env, false);
    if (settings.sales_enabled !== true) {
      await clearUserFlow(env, user.id);
      await sendMessage(env, chatId, "فروش در حال حاضر غیرفعال است.");
      return;
    }
    const method = data === "u:pay:wallet" ? "wallet" : "bank_transfer";
    const order = await createOrder(env, {
      userId: user.id,
      productId: String(flow.state.productId),
      configName: String(flow.state.configName),
      paymentMethod: method,
      idempotencyKey: String(flow.state.idempotencyKey),
    });
    if (method === "wallet") {
      await clearUserFlow(env, user.id);
      try { await sendAdminTopicMessage(env, "orders", `خرید از کیف پول ثبت شد\nسفارش: ${order.orderId}\nنام: ${String(flow.state.configName)}\nوضعیت: پرداخت انجام شد؛ آمادهٔ اتصال به سرویس مستقل.`); }
      catch { console.warn(JSON.stringify({ event: "order_topic_notify_failed", order_id: order.orderId })); }
      await sendMessage(env, chatId, `پرداخت انجام شد. سفارش ${order.orderId} آمادهٔ اتصال به سرویس ساخت کانفیگ است؛ در نسخهٔ فعلی کانفیگ واقعی ساخته نمی‌شود.`);
      return;
    }
    if (!order.paymentId) throw new ApiError(503, "PAYMENT_CREATE_FAILED", "درخواست پرداخت ساخته نشد.");
    await paymentInstructions(env, chatId, order.paymentId, order.orderId, user.id);
    return;
  }
  if (data === "u:account") { await accountMessage(env, user.id, chatId); return; }
  if (data === "u:wallet") { await walletMessage(env, user.id, chatId); return; }
  if (data === "u:topup") {
    await saveUserFlow(env, user.id, chatId, "topup", "amount", { idempotencyKey: crypto.randomUUID().replaceAll("-", "") });
    await sendMessage(env, chatId, "مبلغ موردنظر برای شارژ کیف پول را به‌صورت عدد صحیح بفرستید.", { keyboard: await keyboard(env, [[{ text: "انصراف", callback_data: "u:cancel" }]]) });
    return;
  }
  if (data === "u:ref") {
    const me = await telegramCall<{ username?: string }>(env, "getMe", {});
    const count = await first<{ invitees: number; buyers: number }>(env.DB,
      `SELECT COUNT(*) AS invitees,
              SUM(CASE WHEN EXISTS (SELECT 1 FROM orders o WHERE o.user_id=r.invitee_user_id AND o.status='paid_ready') THEN 1 ELSE 0 END) AS buyers
         FROM referrals r WHERE r.inviter_user_id=?`, user.id);
    const link = me.username ? `https://t.me/${me.username}?start=ref_${user.referralCode}` : `کد دعوت شما: ${user.referralCode}`;
    await sendMessage(env, chatId, `لینک دعوت اختصاصی:\n${link}\n\nدعوت‌شده‌ها: ${count?.invitees ?? 0}\nدارای خرید موفق: ${count?.buyers ?? 0}\nپاداش مالی تا تعیین شرایط نهایی غیرفعال است.`);
    return;
  }
  if (data === "u:support") {
    await sendMessage(env, chatId, "موضوع پشتیبانی را انتخاب کنید:", { keyboard: await keyboard(env, [
      [{ text: "قطعی کانفیگ", callback_data: "u:support:outage" }, { text: "اتصال برقرار نمی‌شود", callback_data: "u:support:connection" }],
      [{ text: "مشکل در استفاده", callback_data: "u:support:usage" }, { text: "تعویض کانفیگ", callback_data: "u:support:replace" }],
      [{ text: "مشکل پرداخت", callback_data: "u:support:payment" }, { text: "سایر موارد", callback_data: "u:support:other" }],
      [{ text: "موضوع دلخواه", callback_data: "u:support:custom" }, { text: "بازگشت", callback_data: "u:home" }],
    ]) });
    return;
  }
  if (data.startsWith("u:support:")) {
    const subjectKey = data.slice("u:support:".length);
    await saveUserFlow(env, user.id, chatId, "support", "message", { subjectKey });
    await sendMessage(env, chatId, "شرح درخواست خود را در یک پیام بنویسید. برای لغو، دکمهٔ انصراف را بزنید.", { keyboard: await keyboard(env, [[{ text: "انصراف", callback_data: "u:cancel" }]]) });
    return;
  }
  if (data === "u:trial") {
    const usage = await first<{ uses_count: number }>(env.DB, "SELECT uses_count FROM trial_usage WHERE user_id=?", user.id);
    const settings = await readSettings(env, false);
    const limit = Number(settings.trial_limit ?? 2);
    if (settings.test_configs_enabled !== true) { await sendMessage(env, chatId, `کانفیگ تستی فعلاً غیرفعال است. استفادهٔ ثبت‌شده: ${usage?.uses_count ?? 0} از ${limit}.`); return; }
    await sendMessage(env, chatId, `درخواست تست ثبت شد، اما سرویس مستقل ساخت کانفیگ هنوز متصل نیست؛ کانفیگ واقعی ایجاد نشد. سهمیهٔ فعلی: ${usage?.uses_count ?? 0} از ${limit}.`);
    return;
  }
  if (data === "u:help") {
    const settings = await readSettings(env, false);
    await sendMessage(env, chatId, typeof settings.help_message === "string" ? settings.help_message : "برای خرید محصول فعال انتخاب کنید؛ رسید پرداخت پس از بررسی مدیر تأیید می‌شود.");
  }
}

async function handleUserText(env: Env, message: TelegramMessage, userId: string): Promise<void> {
  const chatId = String(message.chat.id);
  const body = text(message.text ?? message.caption, 2500);
  if (body === "/cancel") { await clearUserFlow(env, userId); await userMenu(env, chatId, "عملیات لغو شد."); return; }
  const flow = await getUserFlow(env, userId);
  if (flow?.row.flow_key === "purchase" && flow.row.step_key === "config_name") {
    if (!/^[A-Za-z][A-Za-z0-9]{2}$/.test(body)) {
      await sendMessage(env, chatId, "نام معتبر نیست. دقیقاً ۳ نویسه بفرستید: یک حرف انگلیسی و سپس دو حرف انگلیسی یا عدد."); return;
    }
    if (await first<{ id: string }>(env.DB, "SELECT id FROM orders WHERE config_name=? COLLATE NOCASE", body)) {
      await sendMessage(env, chatId, "این نام قبلاً استفاده شده است؛ نام دیگری انتخاب کنید."); return;
    }
    await saveUserFlow(env, userId, chatId, "purchase", "payment_method", { ...flow.state, configName: body });
    await sendMessage(env, chatId, "روش پرداخت را انتخاب کنید:", { keyboard: await keyboard(env, [
      [{ text: "کارت‌به‌کارت", callback_data: "u:pay:bank" }, { text: "کیف پول", callback_data: "u:pay:wallet" }],
      [{ text: "انصراف", callback_data: "u:cancel" }],
    ]) });
    return;
  }
  if (flow?.row.flow_key === "topup" && flow.row.step_key === "amount") {
    const amount = Number(body.replaceAll(",", "").replaceAll("٬", ""));
    if (!Number.isSafeInteger(amount) || amount < 1) { await sendMessage(env, chatId, "مبلغ باید عدد صحیح مثبت باشد؛ دوباره ارسال کنید."); return; }
    const created = await createWalletTopup(env, userId, amount, String(flow.state.idempotencyKey));
    const settings = await readSettings(env, true);
    const card = typeof settings.card_number === "string" ? settings.card_number : "";
    const holder = typeof settings.card_holder_name === "string" ? settings.card_holder_name : "";
    if (!card || !holder) {
      await clearUserFlow(env, userId);
      await sendMessage(env, chatId, `درخواست شارژ به مبلغ ${amount} ثبت شد. اطلاعات کارت مقصد هنوز تنظیم نشده است؛ پس از تنظیم، رسید را ارسال کنید.`); return;
    }
    await saveUserFlow(env, userId, chatId, "payment", "awaiting_receipt", { paymentId: created.paymentId, topup: true });
    await sendMessage(env, chatId, `مبلغ شارژ: ${amount} ${String(settings.currency_unit ?? "")}\nشماره کارت: ${card}\nبه نام: ${holder}\n\nپس از پرداخت، تصویر رسید را ارسال کنید.`);
    return;
  }
  if (flow?.row.flow_key === "support" && flow.row.step_key === "message") {
    const ticket = await createTicket(env, userId, String(flow.state.subjectKey), body);
    await clearUserFlow(env, userId);
    try {
      await sendAdminTopicMessage(env, "support", `درخواست تازهٔ پشتیبانی\nشناسه: ${ticket.publicCode}\nموضوع: ${String(flow.state.subjectKey)}\nکاربر: ${message.from?.username ? `@${message.from.username}` : message.from?.id}\n\n${body}`,
        [[{ text: "قبول درخواست", callback_data: `a:ticket:claim:${ticket.id}` }]]);
    } catch { console.warn(JSON.stringify({ event: "support_topic_notify_failed", ticket_id: ticket.id })); }
    await sendMessage(env, chatId, `درخواست شما ثبت شد. شناسهٔ پیگیری: ${ticket.publicCode}. پاسخ از همین ربات برایتان ارسال می‌شود.`);
    return;
  }
  const activeTicket = await first<{ id: string; public_code: string; status: string }>(env.DB,
    "SELECT id,public_code,status FROM support_tickets WHERE user_id=? AND status IN ('open','claimed') ORDER BY updated_at DESC LIMIT 1", userId);
  if (activeTicket && body && !(flow?.row.flow_key === "payment" && flow.row.step_key === "awaiting_receipt")) {
    await env.DB.batch([
      env.DB.prepare("INSERT INTO support_messages(id,ticket_id,sender_type,sender_id,body) VALUES(?,?,'user',?,?)").bind(newId("msg_"), activeTicket.id, userId, body),
      env.DB.prepare("UPDATE support_tickets SET updated_at=? WHERE id=?").bind(new Date().toISOString(), activeTicket.id),
    ]);
    try { await sendAdminTopicMessage(env, "support", `پیام جدید در درخواست ${activeTicket.public_code}\nکاربر: ${message.from?.username ? `@${message.from.username}` : message.from?.id}\n\n${body}`); }
    catch { console.warn(JSON.stringify({ event: "support_reply_topic_notify_failed", ticket_id: activeTicket.id })); }
    await sendMessage(env, chatId, "پیام شما به پشتیبانی ارسال شد.");
    return;
  }
  if (flow?.row.flow_key === "payment" && flow.row.step_key === "awaiting_receipt") {
    if (!message.photo?.length && !message.document?.file_id) { await sendMessage(env, chatId, "برای ثبت رسید، تصویر یا فایل رسید را ارسال کنید."); return; }
    const photo = message.photo?.at(-1);
    const fileId = photo?.file_id ?? message.document?.file_id ?? "";
    const size = photo?.file_size ?? message.document?.file_size ?? 0;
    const contentType = message.document?.mime_type ?? "image/jpeg";
    await attachReceipt(env, userId, String(flow.state.paymentId), fileId, size, contentType);
    await clearUserFlow(env, userId);
    const payment = await first<{ amount: number; currency_unit: string; order_id: string | null }>(env.DB,
      "SELECT amount,currency_unit,order_id FROM payments WHERE id=?", String(flow.state.paymentId));
    try {
      await sendAdminTopicMessage(env, "payments", `رسید جدید برای بررسی\nشناسه پرداخت: ${String(flow.state.paymentId)}\nسفارش: ${payment?.order_id ?? "شارژ کیف پول"}\nمبلغ: ${payment?.amount ?? 0} ${payment?.currency_unit ?? ""}\nکاربر تلگرام: ${message.from?.id}`,
        [[{ text: "تأیید", callback_data: `a:pay:approve:${String(flow.state.paymentId)}` }, { text: "رد", callback_data: `a:pay:reject:${String(flow.state.paymentId)}` }]]);
    } catch { console.warn(JSON.stringify({ event: "payment_topic_notify_failed", payment_id: String(flow.state.paymentId) })); }
    await sendMessage(env, chatId, "رسید دریافت شد و برای بررسی مدیر ارسال شد. نتیجه از همین ربات اطلاع‌رسانی می‌شود.");
    return;
  }
  if (message.photo?.length || message.document?.file_id) { await sendMessage(env, chatId, "ابتدا از منوی کیف پول یا خرید، درخواست پرداخت را ایجاد کنید؛ سپس رسید را در همان گفتگو بفرستید."); return; }
  await userMenu(env, chatId, "پیامتان دریافت شد. برای ادامه از گزینه‌های زیر استفاده کنید.");
}

async function adminMenu(env: Env, admin: TgAdmin, permissions: Set<string>, chatId: string | number, threadId?: number): Promise<void> {
  const rows = [
    [{ text: "داشبورد", callback_data: "a:stats" }, { text: "پرداخت‌های در انتظار", callback_data: "a:payments" }],
    [{ text: "تیکت‌های باز", callback_data: "a:tickets" }, { text: "افزودن محصول", callback_data: "a:product:create" }],
    [{ text: "ثبت گروه Topics", callback_data: "a:group:help" }],
  ].map((row) => row.filter((button) => button.callback_data === "a:stats" ? can(admin, permissions, "dashboard.read")
    : button.callback_data === "a:payments" ? can(admin, permissions, "payments.read")
    : button.callback_data === "a:tickets" ? can(admin, permissions, "support.read")
    : button.callback_data === "a:product:create" ? can(admin, permissions, "products.write")
    : can(admin, permissions, "telegram_topics.manage"))).filter((row) => row.length);
  await sendMessage(env, chatId, rows.length ? "پنل مدیریت EZpacket_beta\nیک بخش را انتخاب کنید:" : "برای نقش شما عملیاتی در منوی مدیریت در دسترس نیست.", {
    threadId, keyboard: rows.length ? await keyboard(env, rows) : undefined,
  });
}


function requiredAdminTopic(data: string): string | null {
  if (data.startsWith("a:pay:") || data === "a:payments" || data === "a:payments:history") return "payments";
  if (data.startsWith("a:ticket:") || data === "a:tickets") return "support";
  if (data.startsWith("a:transfer:")) return "support";
  if (data.startsWith("a:product:") || data === "a:products") return "products";
  if (data.startsWith("a:user:") || data === "a:users") return "users";
  if (data.startsWith("a:order:") || data === "a:orders") return "orders";
  if (data.startsWith("a:ref:") || data === "a:referrals") return "referrals";
  if (data.startsWith("a:wallet:") || data === "a:wallets") return "wallet";
  if (data.startsWith("a:report:") || data === "a:stats") return "reports";
  if (data.startsWith("a:role:") || data.startsWith("a:admin:") || data.startsWith("a:admrole:") || data === "a:roles" || data === "a:admins") return "admins";
  return null;
}

function canSeeTopicAction(admin: TgAdmin, permissions: Set<string>, callbackData: string): boolean {
  if (callbackData === "a:admin:create" || callbackData === "a:role:create") return admin.is_owner === 1 && can(admin, permissions, "roles.manage");
  if (callbackData === "a:wallet:topups") return can(admin, permissions, "wallets.read") && can(admin, permissions, "payments.read");
  const required = callbackData === "a:users" ? "users.read"
    : callbackData === "a:products" ? "products.read"
    : callbackData === "a:product:create" ? "products.write"
    : callbackData === "a:orders" ? "orders.read"
    : callbackData === "a:referrals" ? "referrals.read"
    : callbackData === "a:payments" || callbackData === "a:payments:history" ? "payments.read"
    : callbackData === "a:wallet:summary" ? "wallets.read"
    : callbackData === "a:wallet:adjust" ? "wallets.adjust"
    : callbackData.startsWith("a:report:today") || callbackData.startsWith("a:report:week") || callbackData.startsWith("a:report:month") ? "dashboard.read"
    : callbackData === "a:report:sales" || callbackData === "a:report:payments" ? "payments.read"
    : callbackData === "a:report:orders" ? "orders.read"
    : callbackData === "a:report:wallet" || callbackData === "a:report:transactions" ? "wallets.read"
    : callbackData === "a:report:admins" || callbackData === "a:report:audit" ? "audit.read"
    : callbackData === "a:admins" || callbackData === "a:roles" ? "roles.manage" : "";
  return !required || can(admin, permissions, required);
}

async function adminTopicMenu(env: Env, admin: TgAdmin, permissions: Set<string>, chatId: string, threadId: number, topicKey: string): Promise<void> {
  const rows: Record<string, Array<Array<{ text: string; callback_data: string }>>> = {
    users: [[{ text: "آخرین کاربران", callback_data: "a:users" }]],
    products: [[{ text: "فهرست محصولات", callback_data: "a:products" }, { text: "افزودن محصول", callback_data: "a:product:create" }]],
    orders: [[{ text: "آخرین سفارش‌ها", callback_data: "a:orders" }]],
    referrals: [[{ text: "خلاصهٔ رفرال", callback_data: "a:referrals" }]],
    payments: [[{ text: "پرداخت‌های در انتظار", callback_data: "a:payments" }, { text: "سوابق پرداخت", callback_data: "a:payments:history" }]],
    support: [[{ text: "تیکت‌های باز", callback_data: "a:tickets" }]],
    wallet: [[{ text: "درخواست‌های شارژ", callback_data: "a:wallet:topups" }, { text: "خلاصهٔ کیف پول", callback_data: "a:wallet:summary" }], [{ text: "اصلاح موجودی با Ledger", callback_data: "a:wallet:adjust" }]],
    reports: [[{ text: "گزارش امروز", callback_data: "a:report:today" }, { text: "۷ روز", callback_data: "a:report:week" }, { text: "۳۰ روز", callback_data: "a:report:month" }],
      [{ text: "فروش", callback_data: "a:report:sales" }, { text: "سفارش‌ها", callback_data: "a:report:orders" }, { text: "پرداخت‌ها", callback_data: "a:report:payments" }],
      [{ text: "کیف پول", callback_data: "a:report:wallet" }, { text: "تراکنش‌ها", callback_data: "a:report:transactions" }],
      [{ text: "عملکرد مدیران", callback_data: "a:report:admins" }, { text: "رویدادهای اخیر", callback_data: "a:report:audit" }]],
    admins: [[{ text: "مدیران", callback_data: "a:admins" }, { text: "نقش‌ها", callback_data: "a:roles" }], [{ text: "افزودن مدیر", callback_data: "a:admin:create" }, { text: "ساخت نقش", callback_data: "a:role:create" }]],
  };
  const buttons = rows[topicKey]?.map((row) => row.filter((button) => canSeeTopicAction(admin, permissions, button.callback_data))).filter((row) => row.length);
  if (buttons?.length) await sendMessage(env, chatId, `عملیات Topic «${topicKey}»`, { threadId, keyboard: await keyboard(env, buttons) });
  else await sendMessage(env, chatId, "برای این Topic عملیاتی در دسترس نقش شما نیست.", { threadId });
}

async function notifyPaymentDecision(env: Env, paymentId: string, decision: "approve" | "reject", reason = ""): Promise<void> {
  const payment = await first<{ user_id: string; telegram_id: string; amount: number; currency_unit: string; payment_type: string }>(env.DB,
    "SELECT p.user_id,u.telegram_id,p.amount,p.currency_unit,p.payment_type FROM payments p JOIN users u ON u.id=p.user_id WHERE p.id=?", paymentId);
  if (!payment) return;
  const resultFa = decision === "approve" ? "تأیید شد" : "رد شد";
  let delivered = true;
  try {
    await sendUserNotification(env, payment.telegram_id,
      `پرداخت شما ${resultFa}.${decision === "reject" && reason ? `\nدلیل: ${reason}` : ""}\nمبلغ: ${payment.amount} ${payment.currency_unit}`);
  } catch { delivered = false; }
  await env.DB.prepare("INSERT INTO notifications(id,user_id,event_key,payload_json,status,sent_at) VALUES(?,?,?,?,?,?)")
    .bind(newId("ntf_"), payment.user_id, `payment.${decision}`,
      JSON.stringify({ payment_id: paymentId, payment_type: payment.payment_type, amount: payment.amount }),
      delivered ? "sent" : "failed", delivered ? new Date().toISOString() : null).run();
}

async function permissionNamesFromInput(env: Env, input: string): Promise<string[]> {
  const names = [...new Set(input.split(/[,،]/).map((part) => part.trim()).filter(Boolean))];
  if (names.length > 100) throw new ApiError(400, "INVALID_PERMISSIONS", "حداکثر ۱۰۰ مجوز می‌توانید انتخاب کنید.");
  if (!names.length) return [];
  const known = await all<{ name: string }>(env.DB,
    `SELECT name FROM permissions WHERE name IN (${names.map(() => "?").join(",")})`, ...names);
  if (known.length !== names.length) {
    const valid = await all<{ name: string }>(env.DB, "SELECT name FROM permissions ORDER BY name");
    throw new ApiError(400, "INVALID_PERMISSION", `نام مجوز نامعتبر است. مجوزهای معتبر: ${valid.map((item) => item.name).join("، ")}`);
  }
  return names;
}

async function roleNamesFromInput(env: Env, input: string): Promise<string[]> {
  const names = [...new Set(input.split(/[,،]/).map((part) => part.trim()).filter(Boolean))];
  if (names.some((name) => name === "super_admin")) throw new ApiError(403, "SUPER_ADMIN_PROTECTED", "نقش مدیرکل را نمی‌توان به حساب تازه اختصاص داد.");
  if (!names.length) return [];
  const known = await all<{ name: string }>(env.DB,
    `SELECT name FROM roles WHERE name IN (${names.map(() => "?").join(",")})`, ...names);
  if (known.length !== names.length) {
    const valid = await all<{ name: string }>(env.DB, "SELECT name FROM roles WHERE name<>'super_admin' ORDER BY name");
    throw new ApiError(400, "INVALID_ROLE", `نام نقش نامعتبر است. نقش‌های قابل تخصیص: ${valid.map((item) => item.name).join("، ")}`);
  }
  return names;
}

async function adminTopicData(env: Env, admin: TgAdmin, permissions: Set<string>, chatId: string, threadId: number, data: string): Promise<boolean> {
  if (data === "a:users") {
    if (!can(admin, permissions, "users.read")) { await sendMessage(env, chatId, "مجوز مشاهدهٔ کاربران را ندارید.", { threadId }); return true; }
    const users = await all<{ id: string; telegram_id: string; username: string | null; first_name: string; status: string }>(env.DB, "SELECT id,telegram_id,username,first_name,status FROM users ORDER BY created_at DESC LIMIT 10");
    const userActions = can(admin, permissions, "users.write") ? users.slice(0, 8).map((u) => [{ text: `${u.status === "active" ? "مسدودکردن" : "فعال‌کردن"} ${u.telegram_id}`, callback_data: `a:user:${u.id}:${u.status === "active" ? "blocked" : "active"}` }]) : [];
    await sendMessage(env, chatId, users.length ? users.map((u) => `${u.first_name || "کاربر"}${u.username ? ` (@${u.username})` : ""} — ${u.telegram_id} — ${u.status}`).join("\n") : "کاربری ثبت نشده است.", { threadId, keyboard: userActions.length ? await keyboard(env, userActions) : undefined });
    return true;
  }
  const userStatus = data.match(/^a:user:([^:]+):(active|blocked)$/);
  if (userStatus) {
    if (!can(admin, permissions, "users.write")) { await sendMessage(env, chatId, "مجوز تغییر وضعیت کاربر را ندارید.", { threadId }); return true; }
    const userId = userStatus[1]!, desired = userStatus[2]!;
    const result = await env.DB.prepare("UPDATE users SET status=?,updated_at=? WHERE id=? AND status<>?").bind(desired, new Date().toISOString(), userId, desired).run();
    if ((result.meta?.changes ?? 0) === 0) { const exists = await first<{ status: string }>(env.DB, "SELECT status FROM users WHERE id=?", userId); await sendMessage(env, chatId, exists ? `وضعیت کاربر از قبل «${exists.status}» است.` : "کاربر پیدا نشد.", { threadId }); return true; }
    await writeAudit(env, { actorType: "admin", actorId: admin.id, eventType: desired === "blocked" ? "user.block" : "user.unblock", targetType: "user", targetId: userId });
    await sendMessage(env, chatId, `وضعیت کاربر به «${desired === "blocked" ? "مسدود" : "فعال"}» تغییر کرد.`, { threadId }); return true;
  }
  if (data === "a:products") {
    if (!can(admin, permissions, "products.read")) { await sendMessage(env, chatId, "مجوز مشاهدهٔ محصولات را ندارید.", { threadId }); return true; }
    const products = await all<{ id: string; name: string; price_amount: number; currency_unit: string; active: number }>(env.DB, "SELECT id,name,price_amount,currency_unit,active FROM products ORDER BY created_at DESC LIMIT 10");
    const productActions = can(admin, permissions, "products.write") ? products.slice(0, 8).map((p) => [{ text: `${p.active === 1 ? "غیرفعال‌کردن" : "فعال‌کردن"} ${p.name.slice(0, 28)}`, callback_data: `a:product:toggle:${p.id}:${p.active === 1 ? "0" : "1"}` }]) : [];
    await sendMessage(env, chatId, products.length ? products.map((p) => `${p.name} — ${p.price_amount} ${p.currency_unit} — ${p.active === 1 ? "فعال" : "غیرفعال"}`).join("\n") : "محصولی ثبت نشده است.", { threadId, keyboard: productActions.length ? await keyboard(env, productActions) : undefined });
    return true;
  }
  const productToggle = data.match(/^a:product:toggle:([^:]+):(0|1)$/);
  if (productToggle) {
    if (!can(admin, permissions, "products.write")) { await sendMessage(env, chatId, "مجوز تغییر وضعیت محصول را ندارید.", { threadId }); return true; }
    const productId = productToggle[1]!, active = productToggle[2] === "1";
    const product = await first<{ active: number; name: string }>(env.DB, "SELECT active,name FROM products WHERE id=?", productId);
    if (!product) { await sendMessage(env, chatId, "محصول پیدا نشد.", { threadId }); return true; }
    if (product.active === (active ? 1 : 0)) { await sendMessage(env, chatId, "وضعیت محصول قبلاً تغییر کرده است؛ فهرست را تازه‌سازی کنید.", { threadId }); return true; }
    await setProductActive(env, admin.id, productId, active); await sendMessage(env, chatId, `محصول «${product.name}» ${active ? "فعال" : "غیرفعال"} شد.`, { threadId }); return true;
  }
  if (data === "a:orders") {
    if (!can(admin, permissions, "orders.read")) { await sendMessage(env, chatId, "مجوز مشاهدهٔ سفارش‌ها را ندارید.", { threadId }); return true; }
    const orders = await all<{ id: string; config_name: string; product_name_snapshot: string; status: string; price_amount_snapshot: number; currency_unit_snapshot: string; telegram_id: string }>(env.DB, "SELECT o.id,o.config_name,o.product_name_snapshot,o.status,o.price_amount_snapshot,o.currency_unit_snapshot,u.telegram_id FROM orders o JOIN users u ON u.id=o.user_id ORDER BY o.created_at DESC LIMIT 10");
    const orderActions = can(admin, permissions, "orders.write") ? orders.filter((o) => o.status === "pending_payment").slice(0, 8).map((o) => [{ text: `لغو ${o.id}`, callback_data: `a:order:cancel:${o.id}` }]) : [];
    await sendMessage(env, chatId, orders.length ? orders.map((o) => `${o.id} — ${o.product_name_snapshot} — ${o.config_name} — ${o.status} — ${o.price_amount_snapshot} ${o.currency_unit_snapshot} — ${o.telegram_id}`).join("\n") : "سفارشی ثبت نشده است.", { threadId, keyboard: orderActions.length ? await keyboard(env, orderActions) : undefined });
    return true;
  }
  const cancelOrder = data.match(/^a:order:cancel:([^:]+)$/);
  if (cancelOrder) {
    if (!can(admin, permissions, "orders.write")) { await sendMessage(env, chatId, "مجوز لغو سفارش را ندارید.", { threadId }); return true; }
    const orderId = cancelOrder[1]!;
    const result = await env.DB.prepare("UPDATE orders SET status='cancelled',updated_at=? WHERE id=? AND status='pending_payment'").bind(new Date().toISOString(), orderId).run();
    if ((result.meta?.changes ?? 0) === 0) { const current = await first<{ status: string }>(env.DB, "SELECT status FROM orders WHERE id=?", orderId); await sendMessage(env, chatId, current ? `این سفارش قابل لغو نیست؛ وضعیت فعلی: ${current.status}.` : "سفارش پیدا نشد.", { threadId }); return true; }
    await env.DB.prepare("UPDATE payments SET status='cancelled' WHERE order_id=? AND status='awaiting_receipt'").bind(orderId).run();
    await writeAudit(env, { actorType: "admin", actorId: admin.id, eventType: "order.cancel", targetType: "order", targetId: orderId }); await sendMessage(env, chatId, `سفارش ${orderId} لغو شد.`, { threadId }); return true;
  }
  if (data === "a:referrals") {
    if (!can(admin, permissions, "referrals.read")) { await sendMessage(env, chatId, "مجوز مشاهدهٔ رفرال را ندارید.", { threadId }); return true; }
    const summary = await first<{ invitees: number; buyers: number; rewards: number; credited: number }>(env.DB, "SELECT COUNT(r.id) AS invitees,COALESCE(SUM(CASE WHEN EXISTS (SELECT 1 FROM orders o WHERE o.user_id=r.invitee_user_id AND o.status='paid_ready') THEN 1 ELSE 0 END),0) AS buyers,(SELECT COUNT(*) FROM referral_rewards) AS rewards,(SELECT COUNT(*) FROM referral_rewards WHERE status='credited') AS credited FROM referrals r");
    await sendMessage(env, chatId, `خلاصهٔ رفرال\nدعوت‌ها: ${summary?.invitees ?? 0}\nدعوت‌شده با خرید موفق: ${summary?.buyers ?? 0}\nپاداش‌های ثبت‌شده: ${summary?.rewards ?? 0}\nپاداش‌های واریزشده: ${summary?.credited ?? 0}`, { threadId }); return true;
  }
  if (data === "a:payments:history") {
    if (!can(admin, permissions, "payments.read")) { await sendMessage(env, chatId, "مجوز مشاهدهٔ پرداخت‌ها را ندارید.", { threadId }); return true; }
    const rows = await all<{ id: string; amount: number; currency_unit: string; payment_type: string; status: string; reject_reason: string | null; created_at: string }>(env.DB,
      "SELECT id,amount,currency_unit,payment_type,status,reject_reason,created_at FROM payments WHERE status IN ('approved','rejected') ORDER BY reviewed_at DESC LIMIT 10");
    await sendMessage(env, chatId, rows.length ? `سابقهٔ پرداخت‌ها\n${rows.map((item) => `${item.id} — ${item.payment_type === "wallet_topup" ? "شارژ کیف پول" : "سفارش"} — ${item.amount} ${item.currency_unit} — ${item.status === "approved" ? "تأییدشده" : `ردشده${item.reject_reason ? `: ${item.reject_reason}` : ""}`} — ${item.created_at}`).join("\n")}` : "سابقهٔ پرداختی ثبت نشده است.", { threadId }); return true;
  }
  if (data === "a:payments") {
    if (!can(admin, permissions, "payments.read")) { await sendMessage(env, chatId, "مجوز مشاهدهٔ پرداخت‌ها را ندارید.", { threadId }); return true; }
    const payments = await all<{ id: string; amount: number; currency_unit: string; payment_type: string; status: string; telegram_id: string; has_receipt: number }>(env.DB,
      `SELECT p.id,p.amount,p.currency_unit,p.payment_type,p.status,u.telegram_id,
        EXISTS(SELECT 1 FROM payment_receipts r WHERE r.payment_id=p.id) AS has_receipt
       FROM payments p JOIN users u ON u.id=p.user_id WHERE p.status='pending_review' ORDER BY p.created_at LIMIT 8`);
    const rows = payments.map((payment) => [
      ...(can(admin, permissions, "payments.review") ? [{ text: `تأیید ${payment.amount} ${payment.currency_unit}`, callback_data: `a:pay:approve:${payment.id}` }, { text: "رد", callback_data: `a:pay:reject:${payment.id}` }] : []),
      ...(payment.has_receipt ? [{ text: "رسید خصوصی", callback_data: `a:pay:receipt:${payment.id}` }] : []),
    ]).filter((row) => row.length > 0);
    await sendMessage(env, chatId, payments.length ? "پرداخت‌های منتظر بررسی:" : "پرداخت در انتظاری وجود ندارد.",
      { threadId, keyboard: rows.length ? await keyboard(env, rows) : undefined }); return true;
  }
  if (data.startsWith("a:pay:receipt:")) {
    if (!can(admin, permissions, "payments.read")) { await sendMessage(env, chatId, "مجوز مشاهدهٔ رسید را ندارید.", { threadId }); return true; }
    const paymentId = data.slice("a:pay:receipt:".length);
    try {
      await sendAdminReceiptPrivate(env, String(admin.telegram_user_id), paymentId);
      await sendMessage(env, chatId, "رسید در گفتگوی خصوصی ربات برای شما ارسال شد؛ فایل در گروه منتشر نمی‌شود.", { threadId });
    } catch {
      await sendMessage(env, chatId, "ارسال خصوصی رسید انجام نشد. گفتگوی خصوصی ربات را با /start فعال کنید و دوباره از همین دکمه استفاده کنید.", { threadId });
    }
    return true;
  }
  const walletTopupAction = data.match(/^a:wallet:topup:(approve|reject):([^:]+)$/);
  if (walletTopupAction) {
    if (!can(admin, permissions, "payments.review")) { await sendMessage(env, chatId, "مجوز بررسی پرداخت را ندارید.", { threadId }); return true; }
    const paymentId = walletTopupAction[2]!;
    const payment = await first<{ payment_type: string; status: string }>(env.DB, "SELECT payment_type,status FROM payments WHERE id=?", paymentId);
    if (payment?.payment_type !== "wallet_topup") { await sendMessage(env, chatId, "درخواست شارژ پیدا نشد.", { threadId }); return true; }
    if (payment.status !== "pending_review") { await sendMessage(env, chatId, "این درخواست قبلاً بررسی شده است؛ تغییری اعمال نشد.", { threadId }); return true; }
    if (walletTopupAction[1] === "approve") {
      try { await reviewPayment(env, admin.id, paymentId, "approve"); }
      catch (error) {
        if (error instanceof ApiError && error.code === "PAYMENT_ALREADY_REVIEWED") { await sendMessage(env, chatId, "این درخواست هم‌زمان بررسی شده است؛ تغییری اعمال نشد.", { threadId }); return true; }
        throw error;
      }
      await notifyPaymentDecision(env, paymentId, "approve");
      await sendMessage(env, chatId, `شارژ کیف پول ${paymentId} تأیید شد و Ledger به‌روز شد.`, { threadId });
    } else {
      await saveAdminFlow(env, String(admin.telegram_user_id), chatId, threadId, "wallet_topup_reject", "reason", { paymentId });
      await sendMessage(env, chatId, "دلیل رد درخواست شارژ را بنویسید؛ برای لغو /cancel.", { threadId });
    }
    return true;
  }
  if (data === "a:wallet:summary") {
    if (!can(admin, permissions, "wallets.read")) { await sendMessage(env, chatId, "مجوز مشاهدهٔ کیف پول را ندارید.", { threadId }); return true; }
    const balances = await all<{ currency_unit: string; total: number; wallets: number }>(env.DB,
      "SELECT currency_unit,SUM(balance) AS total,COUNT(*) AS wallets FROM wallets GROUP BY currency_unit ORDER BY currency_unit");
    const pending = await first<{ total: number }>(env.DB, "SELECT COUNT(*) AS total FROM payments WHERE payment_type='wallet_topup' AND status='pending_review'");
    await sendMessage(env, chatId, `خلاصهٔ کیف پول\n${balances.length ? balances.map((item) => `${item.total} ${item.currency_unit || "(بدون واحد)"} در ${item.wallets} کیف پول`).join("\n") : "کیف پولی ثبت نشده است."}\nدرخواست‌های شارژِ منتظر بررسی: ${pending?.total ?? 0}`, { threadId }); return true;
  }
  if (data === "a:wallet:topups") {
    if (!can(admin, permissions, "wallets.read") || !can(admin, permissions, "payments.read")) { await sendMessage(env, chatId, "برای مشاهدهٔ درخواست شارژ به مجوزهای مالی کیف پول و پرداخت نیاز دارید.", { threadId }); return true; }
    const topups = await all<{ id: string; amount: number; currency_unit: string; telegram_id: string; has_receipt: number }>(env.DB,
      `SELECT p.id,p.amount,p.currency_unit,u.telegram_id,EXISTS(SELECT 1 FROM payment_receipts r WHERE r.payment_id=p.id) AS has_receipt
         FROM payments p JOIN users u ON u.id=p.user_id
        WHERE p.payment_type='wallet_topup' AND p.status='pending_review' ORDER BY p.created_at LIMIT 8`);
    const rows = topups.map((item) => can(admin, permissions, "payments.review") ? [{ text: `${item.amount} ${item.currency_unit} · ${item.telegram_id}`, callback_data: `a:wallet:topup:approve:${item.id}` },
      { text: "رد", callback_data: `a:wallet:topup:reject:${item.id}` }] : [] ).filter((row) => row.length > 0);
    await sendMessage(env, chatId, topups.length ? "شارژهای منتظر بررسی:" : "درخواست شارژ منتظر بررسی نیست.", { threadId, keyboard: topups.length ? await keyboard(env, rows) : undefined }); return true;
  }
  if (data === "a:wallet:adjust") {
    if (!can(admin, permissions, "wallets.adjust")) { await sendMessage(env, chatId, "مجوز اصلاح کیف پول را ندارید.", { threadId }); return true; }
    await saveAdminFlow(env, String(admin.telegram_user_id), chatId, threadId, "wallet_adjust", "telegram_id", { idempotencyKey: crypto.randomUUID().replaceAll("-", "") });
    await sendMessage(env, chatId, "فرم اصلاح کیف پول — شناسهٔ عددی تلگرام کاربر را وارد کنید. این عملیات فقط از مسیر Ledger ثبت می‌شود؛ برای لغو /cancel.", { threadId }); return true;
  }
  if (data === "a:wallet:direction:credit" || data === "a:wallet:direction:debit") {
    if (!can(admin, permissions, "wallets.adjust")) { await sendMessage(env, chatId, "مجوز اصلاح کیف پول را ندارید.", { threadId }); return true; }
    const flow = await getAdminFlow(env, String(admin.telegram_user_id), chatId);
    if (!flow || flow.row.flow_key !== "wallet_adjust" || flow.row.step_key !== "direction" || flow.row.message_thread_id !== threadId) { await sendMessage(env, chatId, "فرم اصلاح منقضی شده؛ دوباره آغاز کنید.", { threadId }); return true; }
    const direction = data.endsWith("credit") ? "credit" : "debit";
    await saveAdminFlow(env, String(admin.telegram_user_id), chatId, threadId, "wallet_adjust", "amount", { ...flow.state, direction });
    await sendMessage(env, chatId, `مبلغ ${direction === "credit" ? "افزایش" : "کاهش"} را به‌صورت عدد صحیح مثبت وارد کنید:`, { threadId }); return true;
  }
  if (data === "a:wallet:confirm" || data === "a:wallet:cancel") {
    const flow = await getAdminFlow(env, String(admin.telegram_user_id), chatId);
    if (!flow || flow.row.flow_key !== "wallet_adjust" || flow.row.step_key !== "confirm" || flow.row.message_thread_id !== threadId) { await sendMessage(env, chatId, "فرم اصلاح منقضی شده؛ هیچ تغییری انجام نشد.", { threadId }); return true; }
    if (data === "a:wallet:cancel") { await clearAdminFlow(env, String(admin.telegram_user_id), chatId); await sendMessage(env, chatId, "اصلاح لغو شد.", { threadId }); return true; }
    const current = await adminPermissions(env, admin.id);
    if (!can(admin, current, "wallets.adjust")) { await clearAdminFlow(env, String(admin.telegram_user_id), chatId); await sendMessage(env, chatId, "مجوز تغییر کرده است؛ اصلاح لغو شد.", { threadId }); return true; }
    const userId = String(flow.state.userId), direction = String(flow.state.direction) as "credit" | "debit";
    try {
      await adjustWallet(env, admin.id, userId, direction, flow.state.amount, flow.state.reason, String(flow.state.idempotencyKey));
    } catch (error) {
      await sendMessage(env, chatId, error instanceof ApiError ? error.message : "اصلاح کیف پول ثبت نشد؛ وضعیت را بررسی کنید.", { threadId }); return true;
    }
    await clearAdminFlow(env, String(admin.telegram_user_id), chatId);
    const wallet = await first<{ balance: number; currency_unit: string; telegram_id: string }>(env.DB,
      "SELECT w.balance,w.currency_unit,u.telegram_id FROM wallets w JOIN users u ON u.id=w.user_id WHERE w.user_id=?", userId);
    let delivered = true;
    try { if (wallet) await sendUserNotification(env, wallet.telegram_id, `کیف پول شما ${direction === "credit" ? "به میزان" : "به میزان"} ${flow.state.amount} ${wallet.currency_unit} ${direction === "credit" ? "افزایش" : "کاهش"} یافت. موجودی فعلی: ${wallet.balance} ${wallet.currency_unit}.`); }
    catch { delivered = false; }
    await env.DB.prepare("INSERT INTO notifications(id,user_id,event_key,payload_json,status,sent_at) VALUES(?,?,'wallet.adjustment',?,?,?)")
      .bind(newId("ntf_"), userId, JSON.stringify({ amount: flow.state.amount, direction }), delivered ? "sent" : "failed", delivered ? new Date().toISOString() : null).run();
    await sendMessage(env, chatId, `اصلاح کیف پول ثبت شد. موجودی جدید: ${wallet?.balance ?? "—"} ${wallet?.currency_unit ?? ""}. Ledger و Audit ثبت شدند.`, { threadId }); return true;
  }
  if (data === "a:report:today" || data === "a:report:week" || data === "a:report:month") {
    if (!can(admin, permissions, "dashboard.read")) { await sendMessage(env, chatId, "مجوز مشاهدهٔ گزارش را ندارید.", { threadId }); return true; }
    const dayStart = new Date(); dayStart.setUTCHours(0, 0, 0, 0);
    const since = data === "a:report:today" ? dayStart.toISOString() : new Date(Date.now() - (data === "a:report:week" ? 7 : 30) * 86_400_000).toISOString();
    const counts = await first<{ users: number; orders: number; open_tickets: number; pending_payments: number }>(env.DB,
      `SELECT (SELECT COUNT(*) FROM users WHERE created_at>=?) AS users,
        (SELECT COUNT(*) FROM orders WHERE created_at>=?) AS orders,
        (SELECT COUNT(*) FROM support_tickets WHERE status IN ('open','claimed')) AS open_tickets,
        (SELECT COUNT(*) FROM payments WHERE status='pending_review') AS pending_payments`, since, since);
    const lines = [`گزارش ${data === "a:report:today" ? "امروز" : data === "a:report:week" ? "۷ روز اخیر" : "۳۰ روز اخیر"}`,
      `کاربران جدید: ${counts?.users ?? 0}`, `سفارش‌های ثبت‌شده: ${counts?.orders ?? 0}`, `تیکت‌های باز/درحال‌رسیدگی: ${counts?.open_tickets ?? 0}`];
    if (can(admin, permissions, "payments.read")) {
      const sales = await all<{ currency_unit: string; amount: number; count: number }>(env.DB,
        "SELECT currency_unit,SUM(amount) AS amount,COUNT(*) AS count FROM payments WHERE status='approved' AND payment_type='order' AND reviewed_at>=? GROUP BY currency_unit ORDER BY currency_unit", since);
      lines.push(`پرداخت‌های منتظر بررسی: ${counts?.pending_payments ?? 0}`, `فروش تأییدشده: ${sales.length ? sales.map((item) => `${item.amount} ${item.currency_unit || "(بدون واحد)"} (${item.count} پرداخت)`).join("؛ ") : "۰"}`);
    } else lines.push("جزئیات مالی برای نقش شما نمایش داده نمی‌شود.");
    await sendMessage(env, chatId, lines.join("\n"), { threadId }); return true;
  }
  if (data === "a:report:sales") {
    if (!can(admin, permissions, "payments.read")) { await sendMessage(env, chatId, "مجوز مشاهدهٔ گزارش فروش را ندارید.", { threadId }); return true; }
    const since = new Date(Date.now() - 30 * 86_400_000).toISOString();
    const rows = await all<{ currency_unit: string; amount: number; count: number }>(env.DB,
      "SELECT currency_unit,SUM(amount) AS amount,COUNT(*) AS count FROM payments WHERE payment_type='order' AND status='approved' AND reviewed_at>=? GROUP BY currency_unit ORDER BY currency_unit", since);
    await sendMessage(env, chatId, `فروش تأییدشده در ۳۰ روز اخیر\n${rows.length ? rows.map((row) => `${row.amount} ${row.currency_unit || "(بدون واحد)"} در ${row.count} پرداخت`).join("\n") : "فروشی ثبت نشده است."}`, { threadId }); return true;
  }
  if (data === "a:report:orders") {
    if (!can(admin, permissions, "orders.read")) { await sendMessage(env, chatId, "مجوز مشاهدهٔ گزارش سفارش‌ها را ندارید.", { threadId }); return true; }
    const since = new Date(Date.now() - 30 * 86_400_000).toISOString();
    const rows = await all<{ status: string; total: number; amount: number }>(env.DB,
      "SELECT status,COUNT(*) AS total,COALESCE(SUM(price_amount_snapshot),0) AS amount FROM orders WHERE created_at>=? GROUP BY status ORDER BY status", since);
    await sendMessage(env, chatId, `گزارش سفارش‌ها در ۳۰ روز اخیر\n${rows.length ? rows.map((row) => `${row.status}: ${row.total} سفارش، ${row.amount} مبلغ اسمی`).join("\n") : "سفارشی ثبت نشده است."}`, { threadId }); return true;
  }
  if (data === "a:report:payments") {
    if (!can(admin, permissions, "payments.read")) { await sendMessage(env, chatId, "مجوز مشاهدهٔ گزارش پرداخت‌ها را ندارید.", { threadId }); return true; }
    const since = new Date(Date.now() - 30 * 86_400_000).toISOString();
    const rows = await all<{ payment_type: string; status: string; currency_unit: string; total: number; amount: number }>(env.DB,
      "SELECT payment_type,status,currency_unit,COUNT(*) AS total,SUM(amount) AS amount FROM payments WHERE created_at>=? GROUP BY payment_type,status,currency_unit ORDER BY payment_type,status,currency_unit", since);
    const label = (type: string) => type === "wallet_topup" ? "شارژ کیف پول" : "پرداخت سفارش";
    await sendMessage(env, chatId, `گزارش پرداخت‌ها در ۳۰ روز اخیر\n${rows.length ? rows.map((row) => `${label(row.payment_type)} · ${row.status}: ${row.total} مورد، ${row.amount} ${row.currency_unit || "(بدون واحد)"}`).join("\n") : "پرداختی ثبت نشده است."}`, { threadId }); return true;
  }
  if (data === "a:report:wallet") {
    if (!can(admin, permissions, "wallets.read")) { await sendMessage(env, chatId, "مجوز مشاهدهٔ گزارش کیف پول را ندارید.", { threadId }); return true; }
    const totals = await all<{ currency_unit: string; balance: number; wallet_count: number; credits: number; debits: number }>(env.DB,
      `SELECT w.currency_unit,SUM(w.balance) AS balance,COUNT(*) AS wallet_count,
        (SELECT COALESCE(SUM(amount_delta),0) FROM wallet_transactions t WHERE t.amount_delta>0 AND t.user_id IN (SELECT user_id FROM wallets WHERE currency_unit=w.currency_unit)) AS credits,
        (SELECT COALESCE(SUM(-amount_delta),0) FROM wallet_transactions t WHERE t.amount_delta<0 AND t.user_id IN (SELECT user_id FROM wallets WHERE currency_unit=w.currency_unit)) AS debits
       FROM wallets w GROUP BY w.currency_unit ORDER BY w.currency_unit`);
    await sendMessage(env, chatId, totals.length ? `گزارش کیف پول و Ledger (تجمیعی)\n${totals.map((item) => `${item.currency_unit || "(بدون واحد)"}: موجودی ${item.balance} در ${item.wallet_count} کیف پول؛ جمع افزایش‌ها ${item.credits}، کاهش‌ها ${item.debits}`).join("\n")}` : "کیف پولی ثبت نشده است.", { threadId }); return true;
  }
  if (data === "a:report:transactions") {
    if (!can(admin, permissions, "wallets.read")) { await sendMessage(env, chatId, "مجوز مشاهدهٔ گزارش تراکنش‌ها را ندارید.", { threadId }); return true; }
    const since = new Date(Date.now() - 30 * 86_400_000).toISOString();
    const rows = await all<{ transaction_type: string; total: number; net: number }>(env.DB,
      "SELECT transaction_type,COUNT(*) AS total,SUM(amount_delta) AS net FROM wallet_transactions WHERE created_at>=? GROUP BY transaction_type ORDER BY transaction_type", since);
    await sendMessage(env, chatId, `تراکنش‌های کیف پول در ۳۰ روز اخیر\n${rows.length ? rows.map((row) => `${row.transaction_type}: ${row.total} تراکنش، خالص ${row.net}`).join("\n") : "تراکنشی ثبت نشده است."}`, { threadId }); return true;
  }
  if (data === "a:report:admins") {
    if (!can(admin, permissions, "audit.read")) { await sendMessage(env, chatId, "مجوز مشاهدهٔ عملکرد مدیران را ندارید.", { threadId }); return true; }
    const since = new Date(Date.now() - 30 * 86_400_000).toISOString();
    const rows = await all<{ display_name: string; actions: number; successes: number; denied: number }>(env.DB,
      `SELECT COALESCE(a.display_name,al.actor_id,'مدیر حذف‌شده') AS display_name,COUNT(*) AS actions,
        SUM(CASE WHEN al.result='success' THEN 1 ELSE 0 END) AS successes,
        SUM(CASE WHEN al.result='denied' THEN 1 ELSE 0 END) AS denied
       FROM audit_logs al LEFT JOIN admins a ON a.id=al.actor_id
       WHERE al.actor_type='admin' AND al.created_at>=? GROUP BY al.actor_id,a.display_name ORDER BY actions DESC LIMIT 8`, since);
    await sendMessage(env, chatId, `فعالیت مدیران در ۳۰ روز اخیر\n${rows.length ? rows.map((row) => `${row.display_name}: ${row.actions} رویداد، ${row.successes} موفق، ${row.denied} ردشده`).join("\n") : "رویداد مدیریتی ثبت نشده است."}`, { threadId }); return true;
  }
  if (data === "a:report:audit") {
    if (!can(admin, permissions, "audit.read")) { await sendMessage(env, chatId, "مجوز مشاهدهٔ گزارش رویدادها را ندارید.", { threadId }); return true; }
    const rows = await all<{ event_type: string; actor_type: string; actor_id: string | null; target_type: string | null; target_id: string | null; result: string; created_at: string }>(env.DB,
      "SELECT event_type,actor_type,actor_id,target_type,target_id,result,created_at FROM audit_logs ORDER BY created_at DESC LIMIT 10");
    await sendMessage(env, chatId, rows.length ? `آخرین رویدادها\n${rows.map((item) => `${item.created_at} — ${item.event_type} — ${item.actor_type}:${item.actor_id ?? "—"} → ${item.target_type ?? "—"}:${item.target_id ?? "—"} — ${item.result}`).join("\n")}` : "رویدادی ثبت نشده است.", { threadId }); return true;
  }
  if (data === "a:roles") {
    if (!can(admin, permissions, "roles.manage")) { await sendMessage(env, chatId, "مجوز مشاهدهٔ نقش‌ها را ندارید.", { threadId }); return true; }
    const roles = await all<{ id: string; name: string; title_fa: string; is_system: number; permission_names: string | null }>(env.DB,
      "SELECT r.id,r.name,r.title_fa,r.is_system,GROUP_CONCAT(p.name,'، ') AS permission_names FROM roles r LEFT JOIN role_permissions rp ON rp.role_id=r.id LEFT JOIN permissions p ON p.id=rp.permission_id GROUP BY r.id ORDER BY r.is_system DESC,r.title_fa LIMIT 12");
    const rows = roles.map((role) => `${role.title_fa} (${role.name})${role.is_system ? " · سیستمی" : ""}\nمجوزها: ${role.permission_names || "بدون مجوز"}`);
    const buttons = roles.filter((role) => role.is_system !== 1 && admin.is_owner === 1).flatMap((role) => [
      [{ text: `ویرایش ${role.title_fa.slice(0, 20)}`, callback_data: `a:role:edit:${role.id}` }],
      [{ text: `حذف ${role.title_fa.slice(0, 20)}`, callback_data: `a:role:delete:${role.id}` }],
    ]);
    await sendMessage(env, chatId, rows.length ? `نقش‌ها (نمایش حداکثر ۱۲ مورد)\n${rows.join("\n\n")}` : "نقشی ثبت نشده است.", { threadId, keyboard: buttons.length ? await keyboard(env, buttons) : undefined }); return true;
  }
  if (data === "a:admins") {
    if (!can(admin, permissions, "roles.manage")) { await sendMessage(env, chatId, "مجوز مشاهدهٔ مدیران را ندارید.", { threadId }); return true; }
    const admins = await all<{ id: string; login_name: string; display_name: string; telegram_user_id: string | null; active: number; is_owner: number; role_names: string | null }>(env.DB,
      "SELECT a.id,a.login_name,a.display_name,a.telegram_user_id,a.active,a.is_owner,GROUP_CONCAT(r.name,'، ') AS role_names FROM admins a LEFT JOIN admin_roles ar ON ar.admin_id=a.id LEFT JOIN roles r ON r.id=ar.role_id GROUP BY a.id ORDER BY a.is_owner DESC,a.created_at DESC LIMIT 8");
    const buttons: Array<Array<{ text: string; callback_data: string }>> = [];
    for (const item of admins) {
      if (item.is_owner !== 1 && admin.is_owner === 1) {
        buttons.push([{ text: `${item.active ? "غیرفعال‌کردن" : "فعال‌کردن"} ${item.display_name.slice(0, 20)}`, callback_data: `a:admin:toggle:${item.id}:${item.active ? "0" : "1"}` },
          { text: "نقش‌ها", callback_data: `a:admin:roles:${item.id}` }]);
      }
    }
    await sendMessage(env, chatId, admins.length ? `مدیران (نمایش حداکثر ۸ مورد)\n${admins.map((item) => `${item.display_name} — ${item.login_name} — Telegram ${item.telegram_user_id ?? "ثبت‌نشده"} — ${item.active ? "فعال" : "غیرفعال"}${item.is_owner ? " — مالک" : ""}\nنقش‌ها: ${item.role_names || "بدون نقش"}`).join("\n\n")}` : "مدیری ثبت نشده است.",
      { threadId, keyboard: admin.is_owner === 1 ? await keyboard(env, [[{ text: "افزودن مدیر", callback_data: "a:admin:create" }], ...buttons]) : undefined }); return true;
  }
  if (data === "a:role:create") {
    if (admin.is_owner !== 1 || !can(admin, permissions, "roles.manage")) { await sendMessage(env, chatId, "ساخت نقش فقط برای مدیرکل مجاز است.", { threadId }); return true; }
    if (admin.is_owner !== 1) { await sendMessage(env, chatId, "ساخت یا تغییر نقش فقط برای مدیرکل مجاز است.", { threadId }); return true; }
    await saveAdminFlow(env, String(admin.telegram_user_id), chatId, threadId, "role_create", "name", { idempotencyKey: crypto.randomUUID().replaceAll("-", "") });
    await sendMessage(env, chatId, "نام فنی نقش را به انگلیسی وارد کنید (حروف/عدد/_/-). برای لغو /cancel.", { threadId }); return true;
  }
  const roleEdit = data.match(/^a:role:edit:([^:]+)$/);
  if (roleEdit) {
    if (admin.is_owner !== 1 || !can(admin, permissions, "roles.manage")) { await sendMessage(env, chatId, "ویرایش نقش فقط برای مدیرکل مجاز است.", { threadId }); return true; }
    const role = await first<{ id: string; name: string; is_system: number }>(env.DB, "SELECT id,name,is_system FROM roles WHERE id=?", roleEdit[1]!);
    if (!role || role.is_system === 1) { await sendMessage(env, chatId, "فقط نقش سفارشی قابل ویرایش است.", { threadId }); return true; }
    await saveAdminFlow(env, String(admin.telegram_user_id), chatId, threadId, "role_edit", "permissions", { roleId: role.id });
    const valid = await all<{ name: string }>(env.DB, "SELECT name FROM permissions ORDER BY name");
    await sendMessage(env, chatId, `مجوزهای نقش «${role.name}» را با ویرگول وارد کنید. برای حذف همه، «بدون» بنویسید.\nمجوزهای معتبر: ${valid.map((item) => item.name).join("، ")}`, { threadId }); return true;
  }
  const roleDelete = data.match(/^a:role:delete:([^:]+)$/);
  if (roleDelete) {
    if (admin.is_owner !== 1 || !can(admin, permissions, "roles.manage")) { await sendMessage(env, chatId, "حذف نقش فقط برای مدیرکل مجاز است.", { threadId }); return true; }
    const role = await first<{ title_fa: string; is_system: number }>(env.DB, "SELECT title_fa,is_system FROM roles WHERE id=?", roleDelete[1]!);
    if (!role || role.is_system === 1) { await sendMessage(env, chatId, "نقش پیدا نشد یا سیستمی است.", { threadId }); return true; }
    await sendMessage(env, chatId, `حذف نقش «${role.title_fa}» را تأیید می‌کنید؟ اگر نقشی به مدیر تخصیص یافته باشد حذف انجام نمی‌شود.`,
      { threadId, keyboard: await keyboard(env, [[{ text: "تأیید حذف", callback_data: `a:role:delete-confirm:${roleDelete[1]}` }, { text: "انصراف", callback_data: "a:roles" }]]) }); return true;
  }
  const roleDeleteConfirm = data.match(/^a:role:delete-confirm:([^:]+)$/);
  if (roleDeleteConfirm) {
    if (admin.is_owner !== 1 || !can(admin, permissions, "roles.manage")) { await sendMessage(env, chatId, "حذف نقش فقط برای مدیرکل مجاز است.", { threadId }); return true; }
    await deleteTopicRole(env, admin.id, roleDeleteConfirm[1]!);
    await sendMessage(env, chatId, "نقش سفارشی حذف شد و Audit ثبت شد.", { threadId }); return true;
  }
  if (data === "a:admin:create") {
    if (admin.is_owner !== 1 || !can(admin, permissions, "roles.manage")) { await sendMessage(env, chatId, "ساخت مدیر فقط برای مدیرکل مجاز است.", { threadId }); return true; }
    await saveAdminFlow(env, String(admin.telegram_user_id), chatId, threadId, "admin_create", "login_name", { idempotencyKey: crypto.randomUUID().replaceAll("-", "") });
    await sendMessage(env, chatId, "نام ورود مدیر جدید را (۳ تا ۶۴ نویسه، لاتین/عدد/._-) وارد کنید. گذرواژه در گروه پرسیده یا نمایش داده نمی‌شود. برای لغو /cancel.", { threadId }); return true;
  }
  const adminToggle = data.match(/^a:admin:toggle:([^:]+):(0|1)$/);
  if (adminToggle) {
    if (admin.is_owner !== 1 || !can(admin, permissions, "roles.manage")) { await sendMessage(env, chatId, "مدیریت وضعیت مدیران فقط برای مدیرکل مجاز است.", { threadId }); return true; }
    const changed = await setTopicAdminActive(env, admin.id, adminToggle[1]!, adminToggle[2] === "1");
    await sendMessage(env, chatId, changed ? `وضعیت مدیر ${adminToggle[2] === "1" ? "فعال" : "غیرفعال"} شد و Audit ثبت شد.` : "وضعیت مدیر از قبل همین است؛ تغییری انجام نشد.", { threadId }); return true;
  }
  const adminRoles = data.match(/^a:admin:roles:([^:]+)$/);
  if (adminRoles) {
    if (admin.is_owner !== 1 || !can(admin, permissions, "roles.manage")) { await sendMessage(env, chatId, "تخصیص نقش فقط برای مدیرکل مجاز است.", { threadId }); return true; }
    const target = await first<{ id: string; display_name: string; is_owner: number }>(env.DB, "SELECT id,display_name,is_owner FROM admins WHERE id=?", adminRoles[1]!);
    if (!target || target.is_owner === 1) { await sendMessage(env, chatId, "این حساب پیدا نشد یا مالک اصلی است.", { threadId }); return true; }
    await saveAdminFlow(env, String(admin.telegram_user_id), chatId, threadId, "admin_role_assign", "selection", { adminId: target.id });
    const roles = await all<{ id: string; name: string; title_fa: string }>(env.DB, "SELECT id,name,title_fa FROM roles WHERE name<>'super_admin' ORDER BY title_fa LIMIT 15");
    const assigned = await all<{ role_id: string }>(env.DB, "SELECT role_id FROM admin_roles WHERE admin_id=?", target.id);
    const assignedIds = new Set(assigned.map((item) => item.role_id));
    const rows = roles.map((role) => [{ text: `${assignedIds.has(role.id) ? "✓" : "＋"} ${role.title_fa}`, callback_data: `a:admrole:${role.id}:${assignedIds.has(role.id) ? "0" : "1"}` }]);
    await sendMessage(env, chatId, `نقش‌های «${target.display_name}» را با دکمه‌ها روشن/خاموش کنید.`, { threadId, keyboard: await keyboard(env, rows) }); return true;
  }
  const adminRoleToggle = data.match(/^a:admrole:([^:]+):(0|1)$/);
  if (adminRoleToggle) {
    if (admin.is_owner !== 1 || !can(admin, permissions, "roles.manage")) { await sendMessage(env, chatId, "تخصیص نقش فقط برای مدیرکل مجاز است.", { threadId }); return true; }
    const flow = await getAdminFlow(env, String(admin.telegram_user_id), chatId);
    if (!flow || flow.row.flow_key !== "admin_role_assign" || flow.row.message_thread_id !== threadId) { await sendMessage(env, chatId, "فرم تخصیص نقش منقضی شده است؛ دوباره فهرست مدیران را باز کنید.", { threadId }); return true; }
    const changed = await setTopicAdminRole(env, admin.id, String(flow.state.adminId), adminRoleToggle[1]!, adminRoleToggle[2] === "1");
    await sendMessage(env, chatId, changed ? "نقش مدیر به‌روزرسانی شد و Audit ثبت شد." : "این نقش از قبل همین وضعیت را داشت؛ تغییری انجام نشد.", { threadId }); return true;
  }
  if (data === "a:wallet:topups" || data === "a:wallet:summary") return true;
  return false;
}

async function processAdminForm(env: Env, admin: TgAdmin, chatId: string, threadId: number | null, body: string, telegramUserId: string): Promise<void> {
  const flow = await getAdminFlow(env, telegramUserId, chatId);
  if (!flow) return;
  if (flow.row.message_thread_id !== threadId) return;
  if (body === "/cancel") { await clearAdminFlow(env, telegramUserId, chatId); await sendMessage(env, chatId, "فرم لغو شد.", { threadId: threadId ?? undefined }); return; }
  const currentPermissions = await adminPermissions(env, admin.id);
  const requiredPermission = flow.row.flow_key === "product_create" ? "products.write"
    : flow.row.flow_key === "ticket_reply" ? "support.reply"
    : flow.row.flow_key === "payment_reject" || flow.row.flow_key === "wallet_topup_reject" ? "payments.review"
    : flow.row.flow_key === "wallet_adjust" ? "wallets.adjust"
    : flow.row.flow_key === "ticket_transfer_note" ? "support.transfer"
    : flow.row.flow_key === "ticket_transfer_select" ? "support.transfer"
    : flow.row.flow_key === "role_create" || flow.row.flow_key === "role_edit" || flow.row.flow_key === "admin_create" || flow.row.flow_key === "admin_role_assign" ? "roles.manage" : "";
  const ownerOnlyFlow = ["role_create", "role_edit", "admin_create", "admin_role_assign"].includes(flow.row.flow_key);
  if (!requiredPermission || !can(admin, currentPermissions, requiredPermission) || (ownerOnlyFlow && admin.is_owner !== 1)) {
    await clearAdminFlow(env, telegramUserId, chatId);
    await sendMessage(env, chatId, "مجوز این فرم تغییر کرده است؛ عملیات لغو شد.", { threadId: threadId ?? undefined });
    return;
  }
  if (flow.row.flow_key === "admin_role_assign") {
    await sendMessage(env, chatId, "برای تغییر نقش از دکمه‌های همین Topic استفاده کنید؛ برای خروج /cancel.", { threadId: threadId ?? undefined }); return;
  }
  if (flow.row.flow_key === "ticket_transfer_select") {
    await sendMessage(env, chatId, "برای انتقال، مدیر مقصد را از دکمه‌های همین Topic انتخاب کنید؛ برای خروج /cancel.", { threadId: threadId ?? undefined }); return;
  }
  if (flow.row.flow_key === "role_create") {
    const state = flow.state;
    if (flow.row.step_key === "name") {
      if (!/^[A-Za-z][A-Za-z0-9_-]{1,63}$/.test(body)) { await sendMessage(env, chatId, "نام فنی نقش معتبر نیست؛ با حرف انگلیسی آغاز شود و فقط حروف، عدد، _ یا - داشته باشد.", { threadId: threadId ?? undefined }); return; }
      await saveAdminFlow(env, telegramUserId, chatId, threadId, "role_create", "title", { ...state, name: body });
      await sendMessage(env, chatId, "عنوان فارسی نقش را وارد کنید:", { threadId: threadId ?? undefined }); return;
    }
    if (flow.row.step_key === "title") {
      if (body.length < 2 || body.length > 120) { await sendMessage(env, chatId, "عنوان نقش باید ۲ تا ۱۲۰ نویسه باشد.", { threadId: threadId ?? undefined }); return; }
      await saveAdminFlow(env, telegramUserId, chatId, threadId, "role_create", "permissions", { ...state, title_fa: body });
      const valid = await all<{ name: string }>(env.DB, "SELECT name FROM permissions ORDER BY name");
      await sendMessage(env, chatId, `مجوزها را با ویرگول وارد کنید؛ برای نقش بدون مجوز «بدون» بنویسید.\n${valid.map((item) => item.name).join("، ")}`, { threadId: threadId ?? undefined }); return;
    }
    if (flow.row.step_key === "permissions") {
      try {
        const permissionNames = await permissionNamesFromInput(env, body === "بدون" ? "" : body);
        const created = await createTopicRole(env, admin.id, String(state.name), String(state.title_fa), permissionNames, String(state.idempotencyKey));
        await clearAdminFlow(env, telegramUserId, chatId);
        await sendMessage(env, chatId, `نقش ${created.reused ? "از قبل ثبت‌شده" : "ساخته"} شد. شناسه: ${created.id}. Audit ثبت شد.`, { threadId: threadId ?? undefined });
      } catch (error) {
        const message = error instanceof ApiError ? error.message : "ساخت نقش انجام نشد؛ فهرست نقش‌ها را تازه‌سازی کنید.";
        await sendMessage(env, chatId, message, { threadId: threadId ?? undefined });
      }
      return;
    }
  }
  if (flow.row.flow_key === "role_edit" && flow.row.step_key === "permissions") {
    try {
      const names = await permissionNamesFromInput(env, body === "بدون" ? "" : body);
      const changed = await updateTopicRolePermissions(env, admin.id, String(flow.state.roleId), names);
      await clearAdminFlow(env, telegramUserId, chatId);
      await sendMessage(env, chatId, changed ? "مجوزهای نقش به‌روزرسانی و Audit ثبت شد." : "این نقش همین مجوزها را دارد؛ تغییری انجام نشد.", { threadId: threadId ?? undefined });
    } catch (error) {
      await sendMessage(env, chatId, error instanceof ApiError ? error.message : "ویرایش نقش انجام نشد.", { threadId: threadId ?? undefined });
    }
    return;
  }
  if (flow.row.flow_key === "admin_create") {
    const state = flow.state;
    if (flow.row.step_key === "login_name") {
      if (!/^[A-Za-z0-9_.-]{3,64}$/.test(body)) { await sendMessage(env, chatId, "نام ورود معتبر نیست؛ ۳ تا ۶۴ نویسهٔ لاتین، عدد، نقطه، خط تیره یا زیرخط وارد کنید.", { threadId: threadId ?? undefined }); return; }
      await saveAdminFlow(env, telegramUserId, chatId, threadId, "admin_create", "display_name", { ...state, login_name: body });
      await sendMessage(env, chatId, "نام نمایشی مدیر را وارد کنید:", { threadId: threadId ?? undefined }); return;
    }
    if (flow.row.step_key === "display_name") {
      if (body.length < 1 || body.length > 100) { await sendMessage(env, chatId, "نام نمایشی باید ۱ تا ۱۰۰ نویسه باشد.", { threadId: threadId ?? undefined }); return; }
      await saveAdminFlow(env, telegramUserId, chatId, threadId, "admin_create", "telegram_id", { ...state, display_name: body });
      await sendMessage(env, chatId, "شناسهٔ عددی تلگرام مدیر را وارد کنید. بات باید در گروه مدیران او را administrator بداند.", { threadId: threadId ?? undefined }); return;
    }
    if (flow.row.step_key === "telegram_id") {
      if (!/^\d{5,24}$/.test(body)) { await sendMessage(env, chatId, "شناسهٔ عددی تلگرام معتبر نیست.", { threadId: threadId ?? undefined }); return; }
      await saveAdminFlow(env, telegramUserId, chatId, threadId, "admin_create", "roles", { ...state, telegram_user_id: body });
      const roles = await all<{ name: string; title_fa: string }>(env.DB, "SELECT name,title_fa FROM roles WHERE name<>'super_admin' ORDER BY title_fa");
      await sendMessage(env, chatId, `نام فنی نقش‌ها را با ویرگول وارد کنید؛ برای بدون نقش «بدون» بنویسید.\n${roles.map((item) => `${item.name} (${item.title_fa})`).join("، ")}`, { threadId: threadId ?? undefined }); return;
    }
    if (flow.row.step_key === "roles") {
      try {
        const roleNames = await roleNamesFromInput(env, body === "بدون" ? "" : body);
        const created = await createTopicAdmin(env, admin.id, String(state.login_name), String(state.display_name), String(state.telegram_user_id), roleNames, String(state.idempotencyKey));
        await clearAdminFlow(env, telegramUserId, chatId);
        await sendMessage(env, chatId, `حساب مدیریتی ${created.reused ? "از قبل ثبت‌شده" : "ساخته شد"}. شناسه: ${created.id}. گذرواژه در گروه ارسال یا نمایش داده نشد؛ برای ورود وب، مدیرکل باید گذرواژه را از پنل وب تنظیم کند.`, { threadId: threadId ?? undefined });
      } catch (error) {
        await sendMessage(env, chatId, error instanceof ApiError ? error.message : "ساخت حساب مدیر انجام نشد.", { threadId: threadId ?? undefined });
      }
      return;
    }
  }
  if (flow.row.flow_key === "product_create") {
    const state = flow.state;
    if (flow.row.step_key === "name") {
      if (body.length < 2 || body.length > 120) { await sendMessage(env, chatId, "نام محصول باید ۲ تا ۱۲۰ نویسه باشد.", { threadId: threadId ?? undefined }); return; }
      await saveAdminFlow(env, telegramUserId, chatId, threadId, "product_create", "volume", { ...state, name: body });
      await sendMessage(env, chatId, "حجم محصول را به گیگابایت وارد کنید:", { threadId: threadId ?? undefined }); return;
    }
    if (flow.row.step_key === "volume") {
      const volume = Number(body);
      if (!Number.isSafeInteger(volume) || volume < 1 || volume > 100_000) { await sendMessage(env, chatId, "حجم باید عدد صحیح مثبت باشد.", { threadId: threadId ?? undefined }); return; }
      await saveAdminFlow(env, telegramUserId, chatId, threadId, "product_create", "days", { ...state, volume_gb: volume });
      await sendMessage(env, chatId, "مدت اعتبار را به روز وارد کنید:", { threadId: threadId ?? undefined }); return;
    }
    if (flow.row.step_key === "days") {
      const days = Number(body);
      if (!Number.isSafeInteger(days) || days < 1 || days > 36_500) { await sendMessage(env, chatId, "مدت باید عدد صحیح مثبت باشد.", { threadId: threadId ?? undefined }); return; }
      await saveAdminFlow(env, telegramUserId, chatId, threadId, "product_create", "price", { ...state, validity_days: days });
      await sendMessage(env, chatId, "قیمت را به‌صورت عدد صحیح و با واحد پول تنظیم‌شده وارد کنید:", { threadId: threadId ?? undefined }); return;
    }
    if (flow.row.step_key === "price") {
      const price = Number(body.replaceAll(",", "").replaceAll("٬", ""));
      if (!Number.isSafeInteger(price) || price < 1) { await sendMessage(env, chatId, "قیمت باید عدد صحیح مثبت باشد.", { threadId: threadId ?? undefined }); return; }
      const settings = await readSettings(env, false);
      const id = await saveProduct(env, admin.id, { name: state.name, volume_gb: state.volume_gb, validity_days: state.validity_days, price_amount: price, currency_unit: settings.currency_unit ?? "", active: true });
      await clearAdminFlow(env, telegramUserId, chatId);
      await sendMessage(env, chatId, `محصول ساخته شد. شناسه: ${id}`, { threadId: threadId ?? undefined });
      return;
    }
  }
  if (flow.row.flow_key === "wallet_adjust") {
    if (flow.row.step_key === "telegram_id") {
      const telegramId = body.replace(/[۰-۹]/g, (digit) => String("۰۱۲۳۴۵۶۷۸۹".indexOf(digit))).replace(/[٠-٩]/g, (digit) => String("٠١٢٣٤٥٦٧٨٩".indexOf(digit)));
      if (!/^\d{5,24}$/.test(telegramId)) { await sendMessage(env, chatId, "شناسهٔ عددی تلگرام معتبر نیست.", { threadId: threadId ?? undefined }); return; }
      const user = await first<{ id: string; first_name: string; balance: number; currency_unit: string }>(env.DB,
        "SELECT u.id,u.first_name,w.balance,w.currency_unit FROM users u JOIN wallets w ON w.user_id=u.id WHERE u.telegram_id=?", telegramId);
      if (!user) { await sendMessage(env, chatId, "کاربر یا کیف پول او پیدا نشد؛ شناسه را بررسی کنید.", { threadId: threadId ?? undefined }); return; }
      await saveAdminFlow(env, telegramUserId, chatId, threadId, "wallet_adjust", "direction", { ...flow.state, userId: user.id, telegramId, displayName: user.first_name, balance: user.balance, currencyUnit: user.currency_unit });
      await sendMessage(env, chatId, `کاربر: ${user.first_name || "—"} · ${telegramId}\nموجودی فعلی: ${user.balance} ${user.currency_unit}\nافزایش یا کاهش را انتخاب کنید:`,
        { threadId: threadId ?? undefined, keyboard: await keyboard(env, [[{ text: "افزایش اعتبار", callback_data: "a:wallet:direction:credit" }, { text: "کاهش اعتبار", callback_data: "a:wallet:direction:debit" }]]) }); return;
    }
    if (flow.row.step_key === "amount") {
      const normalized = body.replace(/[۰-۹]/g, (digit) => String("۰۱۲۳۴۵۶۷۸۹".indexOf(digit))).replace(/[٠-٩]/g, (digit) => String("٠١٢٣٤٥٦٧٨٩".indexOf(digit))).replace(/[٬,\s]/g, "");
      const amount = Number(normalized);
      if (!Number.isSafeInteger(amount) || amount < 1) { await sendMessage(env, chatId, "مبلغ باید عدد صحیح مثبت و در محدودهٔ مجاز باشد.", { threadId: threadId ?? undefined }); return; }
      await saveAdminFlow(env, telegramUserId, chatId, threadId, "wallet_adjust", "reason", { ...flow.state, amount });
      await sendMessage(env, chatId, "دلیل اصلاح را با دست‌کم ۵ نویسه وارد کنید:", { threadId: threadId ?? undefined }); return;
    }
    if (flow.row.step_key === "reason") {
      if (body.trim().length < 5 || body.length > 500) { await sendMessage(env, chatId, "دلیل باید ۵ تا ۵۰۰ نویسه باشد.", { threadId: threadId ?? undefined }); return; }
      const direction = String(flow.state.direction) === "credit" ? "افزایش" : "کاهش";
      await saveAdminFlow(env, telegramUserId, chatId, threadId, "wallet_adjust", "confirm", { ...flow.state, reason: body.trim() });
      await sendMessage(env, chatId, `تأیید اصلاح کیف پول\nکاربر: ${String(flow.state.displayName || "—")} · ${String(flow.state.telegramId)}\n${direction}: ${String(flow.state.amount)} ${String(flow.state.currencyUnit || "")}\nدلیل: ${body.trim()}\n\nتأیید می‌کنید؟`,
        { threadId: threadId ?? undefined, keyboard: await keyboard(env, [[{ text: "تأیید اصلاح", callback_data: "a:wallet:confirm" }, { text: "لغو", callback_data: "a:wallet:cancel" }]]) }); return;
    }
  }
  if (flow.row.flow_key === "ticket_transfer_note" && flow.row.step_key === "note") {
    if (body.trim().length > 300) { await sendMessage(env, chatId, "توضیح انتقال حداکثر ۳۰۰ نویسه است.", { threadId: threadId ?? undefined }); return; }
    const note = body.trim() === "بدون" ? "" : body.trim();
    await saveAdminFlow(env, telegramUserId, chatId, threadId, "ticket_transfer_note", "confirm", { ...flow.state, note });
    await sendMessage(env, chatId, `انتقال تیکت ${String(flow.state.ticketId)} به «${String(flow.state.targetName)}» را تأیید می‌کنید؟`,
      { threadId: threadId ?? undefined, keyboard: await keyboard(env, [[{ text: "تأیید انتقال", callback_data: "a:transfer:confirm" }, { text: "لغو", callback_data: "a:transfer:cancel" }]]) }); return;
  }
  if (flow.row.flow_key === "ticket_reply") {
    const ticketId = String(flow.state.ticketId);
    const result = await replyToTicket(env, admin.id, ticketId, body);
    await sendUserNotification(env, result.userTelegramId, `پاسخ پشتیبانی:\n${body}`);
    await clearAdminFlow(env, telegramUserId, chatId);
    await sendMessage(env, chatId, "پاسخ به کاربر ارسال شد.", { threadId: threadId ?? undefined }); return;
  }
  if (flow.row.flow_key === "payment_reject" || flow.row.flow_key === "wallet_topup_reject") {
    if (body.trim().length < 3 || body.length > 500) { await sendMessage(env, chatId, "دلیل رد باید ۳ تا ۵۰۰ نویسه باشد.", { threadId: threadId ?? undefined }); return; }
    const paymentId = String(flow.state.paymentId);
    try { await reviewPayment(env, admin.id, paymentId, "reject", body.trim()); }
    catch (error) {
      await clearAdminFlow(env, telegramUserId, chatId);
      if (error instanceof ApiError && error.code === "PAYMENT_ALREADY_REVIEWED") {
        await sendMessage(env, chatId, "این پرداخت هم‌زمان بررسی شده است؛ تغییری اعمال نشد.", { threadId: threadId ?? undefined }); return;
      }
      throw error;
    }
    await notifyPaymentDecision(env, paymentId, "reject", body.trim());
    await clearAdminFlow(env, telegramUserId, chatId);
    await sendMessage(env, chatId, `${flow.row.flow_key === "wallet_topup_reject" ? "درخواست شارژ" : "پرداخت"} ${paymentId} رد شد؛ دلیل ثبت و نتیجه برای کاربر ارسال شد.`, { threadId: threadId ?? undefined }); return;
  }
}

async function handleAdminCallback(env: Env, callback: TelegramCallbackQuery): Promise<void> {
  const message = callback.message;
  if (!message) return;
  const chatId = String(message.chat.id);
  const threadId = message.message_thread_id;
  if (message.chat.type === "supergroup" && threadId === undefined) {
    await sendMessage(env, chatId, "عملیات مدیریتی گروه فقط از Topic مربوط قابل اجراست.");
    return;
  }
  const actor = await ensureAdminContext(env, callback.from.id, chatId, threadId);
  if (!actor) { await sendMessage(env, chatId, "این عملیات فقط برای مدیر مجاز است.", { threadId }); return; }
  const { admin, permissions } = actor;
  const data = callback.data ?? "";
  if (message.chat.type === "supergroup" && threadId !== undefined) {
    const topic = await first<{ topic_key: string }>(env.DB,
      "SELECT topic_key FROM telegram_topics WHERE chat_id=? AND message_thread_id=? AND is_active=1", chatId, threadId);
    const requiredTopic = requiredAdminTopic(data);
    if (!topic || (requiredTopic && topic.topic_key !== requiredTopic)) {
      await sendMessage(env, chatId, "این عملیات فقط از Topic مربوط به خودش قابل اجراست.", { threadId });
      return;
    }
  }
  if (data === "a:menu") {
    if (message.chat.type === "supergroup" && threadId !== undefined) {
      const currentTopic = await first<{ topic_key: string }>(env.DB, "SELECT topic_key FROM telegram_topics WHERE chat_id=? AND message_thread_id=? AND is_active=1", chatId, threadId);
      if (currentTopic) { await adminTopicMenu(env, admin, permissions, chatId, threadId, currentTopic.topic_key); return; }
    }
    await adminMenu(env, admin, permissions, chatId, threadId); return;
  }
  if (data === "a:topic:menu" && message.chat.type === "supergroup" && threadId !== undefined) {
    const currentTopic = await first<{ topic_key: string }>(env.DB, "SELECT topic_key FROM telegram_topics WHERE chat_id=? AND message_thread_id=? AND is_active=1", chatId, threadId);
    if (currentTopic) await adminTopicMenu(env, admin, permissions, chatId, threadId, currentTopic.topic_key);
    return;
  }
  if (message.chat.type === "supergroup" && threadId !== undefined && requiredAdminTopic(data)) {
    const handled = await adminTopicData(env, admin, permissions, chatId, threadId, data);
    if (handled) return;
  }
  if (data === "a:stats") {
    if (!can(admin, permissions, "dashboard.read")) { await sendMessage(env, chatId, "مجوز مشاهدهٔ آمار را ندارید.", { threadId }); return; }
    const counts = await first<{ users: number; orders: number; pending: number }>(env.DB,
      "SELECT (SELECT COUNT(*) FROM users) AS users,(SELECT COUNT(*) FROM orders) AS orders,(SELECT COUNT(*) FROM payments WHERE status='pending_review') AS pending");
    await sendMessage(env, chatId, `خلاصهٔ سامانه\nکاربران: ${counts?.users ?? 0}\nسفارش‌ها: ${counts?.orders ?? 0}\nپرداخت‌های در انتظار: ${counts?.pending ?? 0}`, { threadId }); return;
  }
  if (data === "a:payments") {
    if (!can(admin, permissions, "payments.read")) { await sendMessage(env, chatId, "مجوز مشاهدهٔ پرداخت‌ها را ندارید.", { threadId }); return; }
    const payments = await all<{ id: string; amount: number; currency_unit: string; user_id: string }>(env.DB,
      "SELECT id,amount,currency_unit,user_id FROM payments WHERE status='pending_review' ORDER BY created_at LIMIT 10");
    await sendMessage(env, chatId, payments.length ? payments.map((p) => `${p.id} — ${p.amount} ${p.currency_unit} — کاربر ${p.user_id}`).join("\n") : "پرداخت در انتظاری وجود ندارد.", { threadId }); return;
  }
  if (data === "a:tickets") {
    if (!can(admin, permissions, "support.read")) { await sendMessage(env, chatId, "مجوز مشاهدهٔ پشتیبانی را ندارید.", { threadId }); return; }
    const tickets = await all<{ id: string; public_code: string; subject: string; status: string; assigned_admin_id: string | null; assigned_admin: string | null }>(env.DB,
      `SELECT t.id,t.public_code,t.subject,t.status,t.assigned_admin_id,a.display_name AS assigned_admin FROM support_tickets t
       LEFT JOIN admins a ON a.id=t.assigned_admin_id WHERE t.status IN ('open','claimed') ORDER BY t.updated_at DESC LIMIT 8`);
    const rows: Array<Array<{ text: string; callback_data: string }>> = [];
    for (const item of tickets) {
      const actions: Array<{ text: string; callback_data: string }> = [];
      if (item.status === "open" && can(admin, permissions, "support.claim")) actions.push({ text: `قبول ${item.public_code}`, callback_data: `a:ticket:claim:${item.id}` });
      if (item.status === "claimed" && item.assigned_admin_id === admin.id && can(admin, permissions, "support.reply")) actions.push({ text: `پاسخ ${item.public_code}`, callback_data: `a:ticket:reply:${item.id}` });
      if (item.status === "claimed" && can(admin, permissions, "support.transfer")) actions.push({ text: `انتقال ${item.public_code}`, callback_data: `a:ticket:transfer:${item.id}` });
      if (item.status === "claimed" && (item.assigned_admin_id === admin.id || admin.is_owner === 1) && can(admin, permissions, "support.close")) actions.push({ text: `بستن ${item.public_code}`, callback_data: `a:ticket:close:${item.id}` });
      if (actions.length) rows.push(actions);
    }
    const summary = tickets.map((item) => `${item.public_code} — ${item.subject} — ${item.status === "open" ? "باز" : `مسئول: ${item.assigned_admin ?? "—"}`}`).join("\n");
    await sendMessage(env, chatId, tickets.length ? `تیکت‌های باز و درحال‌رسیدگی (حداکثر ۸ مورد):\n${summary}` : "تیکت بازی وجود ندارد.", { threadId, keyboard: rows.length ? await keyboard(env, rows) : undefined }); return;
  }
  if (data === "a:group:help") {
    if (!can(admin, permissions, "telegram_topics.manage")) { await sendMessage(env, chatId, "مجوز مشاهدهٔ راهنمای مدیریت گروه را ندارید.", { threadId }); return; }
    await sendMessage(env, chatId, "برای ثبت گروه مدیریتی، از پنل وب بخش وضعیت سرویس‌ها، شناسهٔ گروه Supergroup را وارد کنید. بات باید ادمین با مجوز مدیریت Topicها باشد.", { threadId }); return;
  }
  if (data === "a:product:create") {
    if (!can(admin, permissions, "products.write")) { await sendMessage(env, chatId, "مجوز مدیریت محصول را ندارید.", { threadId }); return; }
    await saveAdminFlow(env, String(callback.from.id), chatId, threadId ?? null, "product_create", "name", {});
    await sendMessage(env, chatId, "فرم ساخت محصول — نام محصول را وارد کنید. در هر مرحله برای لغو /cancel بفرستید.", { threadId }); return;
  }
  const pay = data.match(/^a:pay:(approve|reject):([^:]+)$/);
  if (pay) {
    if (!can(admin, permissions, "payments.review")) { await sendMessage(env, chatId, "مجوز بررسی پرداخت را ندارید.", { threadId }); return; }
    const paymentId = pay[2]!;
    const payment = await first<{ status: string }>(env.DB, "SELECT status FROM payments WHERE id=?", paymentId);
    if (!payment) { await sendMessage(env, chatId, "پرداخت پیدا نشد.", { threadId }); return; }
    if (payment.status !== "pending_review") { await sendMessage(env, chatId, "این پرداخت قبلاً بررسی شده است؛ تغییری اعمال نشد.", { threadId }); return; }
    if (pay[1] === "approve") {
      try { await reviewPayment(env, admin.id, paymentId, "approve"); }
      catch (error) {
        if (error instanceof ApiError && error.code === "PAYMENT_ALREADY_REVIEWED") { await sendMessage(env, chatId, "این پرداخت هم‌زمان بررسی شده است؛ تغییری اعمال نشد.", { threadId }); return; }
        throw error;
      }
      await notifyPaymentDecision(env, paymentId, "approve");
      await sendMessage(env, chatId, `پرداخت ${paymentId} تأیید شد. سفارش، در صورت وجود، آمادهٔ اتصال به سرویس مستقل است.`, { threadId });
    } else {
      await saveAdminFlow(env, String(callback.from.id), chatId, threadId ?? null, "payment_reject", "reason", { paymentId });
      await sendMessage(env, chatId, `برای رد پرداخت ${paymentId} دلیل را به‌صورت پیام بفرستید؛ برای انصراف /cancel.`, { threadId });
    }
    return;
  }
  const transferTarget = data.match(/^a:transfer:target:(\d{1,2})$/);
  if (transferTarget) {
    if (!can(admin, permissions, "support.transfer")) { await sendMessage(env, chatId, "مجوز انتقال مسئولیت را ندارید.", { threadId }); return; }
    const flow = await getAdminFlow(env, String(callback.from.id), chatId);
    const index = Number(transferTarget[1]);
    const targets = Array.isArray(flow?.state.targets) ? flow!.state.targets as unknown[] : [];
    const targetId = typeof targets[index] === "string" ? targets[index] as string : "";
    if (!flow || flow.row.flow_key !== "ticket_transfer_select" || flow.row.message_thread_id !== threadId || !targetId) {
      await sendMessage(env, chatId, "فرم انتقال منقضی شده؛ فهرست تیکت‌ها را دوباره باز کنید.", { threadId }); return;
    }
    const target = await first<{ id: string; display_name: string; telegram_user_id: string | null }>(env.DB,
      `SELECT a.id,a.display_name,a.telegram_user_id FROM admins a WHERE a.id=? AND a.active=1 AND
       (a.is_owner=1 OR EXISTS (SELECT 1 FROM admin_roles ar JOIN role_permissions rp ON rp.role_id=ar.role_id
        JOIN permissions p ON p.id=rp.permission_id WHERE ar.admin_id=a.id AND p.name='support.reply'))`, targetId);
    if (!target || !target.telegram_user_id || !Number.isSafeInteger(Number(target.telegram_user_id)) || !(await isTelegramAdmin(env, chatId, Number(target.telegram_user_id)))) {
      await clearAdminFlow(env, String(callback.from.id), chatId); await sendMessage(env, chatId, "مدیر مقصد دیگر مجوز پاسخ‌گویی یا دسترسی مدیریتی گروه را ندارد؛ انتقال لغو شد.", { threadId }); return;
    }
    await saveAdminFlow(env, String(callback.from.id), chatId, threadId ?? null, "ticket_transfer_note", "note", { ticketId: flow.state.ticketId, targetAdminId: target.id, targetName: target.display_name });
    await sendMessage(env, chatId, `توضیح انتقال به «${target.display_name}» را وارد کنید؛ برای توضیح خالی «بدون» بنویسید. برای لغو /cancel.`, { threadId }); return;
  }
  if (data === "a:transfer:confirm" || data === "a:transfer:cancel") {
    if (!can(admin, permissions, "support.transfer")) { await sendMessage(env, chatId, "مجوز انتقال مسئولیت را ندارید.", { threadId }); return; }
    const flow = await getAdminFlow(env, String(callback.from.id), chatId);
    if (!flow || flow.row.flow_key !== "ticket_transfer_note" || flow.row.step_key !== "confirm" || flow.row.message_thread_id !== threadId) {
      await sendMessage(env, chatId, "فرم انتقال منقضی شده است؛ تغییری انجام نشد.", { threadId }); return;
    }
    if (data === "a:transfer:cancel") { await clearAdminFlow(env, String(callback.from.id), chatId); await sendMessage(env, chatId, "انتقال لغو شد.", { threadId }); return; }
    const current = await adminPermissions(env, admin.id);
    if (!can(admin, current, "support.transfer")) { await clearAdminFlow(env, String(callback.from.id), chatId); await sendMessage(env, chatId, "مجوز تغییر کرده است؛ انتقال لغو شد.", { threadId }); return; }
    try {
      const target = await first<{ telegram_user_id: string | null }>(env.DB, "SELECT telegram_user_id FROM admins WHERE id=? AND active=1", String(flow.state.targetAdminId));
      if (!target?.telegram_user_id || !Number.isSafeInteger(Number(target.telegram_user_id)) || !(await isTelegramAdmin(env, chatId, Number(target.telegram_user_id)))) {
        throw new ApiError(409, "TRANSFER_TARGET_NOT_IN_GROUP", "مدیر مقصد دیگر دسترسی مدیریتی گروه را ندارد.");
      }
      await transferTicket(env, admin.id, String(flow.state.ticketId), String(flow.state.targetAdminId), String(flow.state.note ?? ""));
      await clearAdminFlow(env, String(callback.from.id), chatId);
      await sendMessage(env, chatId, `مسئولیت تیکت به «${String(flow.state.targetName)}» منتقل شد؛ تاریخچه و Audit ثبت شدند.`, { threadId });
    } catch (error) {
      await sendMessage(env, chatId, error instanceof ApiError ? error.message : "انتقال تیکت انجام نشد.", { threadId });
    }
    return;
  }
  const ticket = data.match(/^a:ticket:(claim|reply|close|transfer):([^:]+)$/);
  if (ticket) {
    const ticketId = ticket[2]!;
    if (ticket[1] === "transfer") {
      if (!can(admin, permissions, "support.transfer")) { await sendMessage(env, chatId, "مجوز انتقال مسئولیت را ندارید.", { threadId }); return; }
      const current = await first<{ assigned_admin_id: string | null; status: string }>(env.DB, "SELECT assigned_admin_id,status FROM support_tickets WHERE id=?", ticketId);
      if (!current || current.status !== "claimed" || !current.assigned_admin_id) { await sendMessage(env, chatId, "فقط تیکت پذیرفته‌شده قابل انتقال است.", { threadId }); return; }
      const targets = await all<{ id: string; display_name: string }>(env.DB,
        `SELECT DISTINCT a.id,a.display_name FROM admins a WHERE a.active=1 AND a.id<>? AND
         (a.is_owner=1 OR EXISTS (SELECT 1 FROM admin_roles ar JOIN role_permissions rp ON rp.role_id=ar.role_id
          JOIN permissions p ON p.id=rp.permission_id WHERE ar.admin_id=a.id AND p.name='support.reply'))
         ORDER BY a.display_name LIMIT 30`, current.assigned_admin_id);
      if (!targets.length) { await sendMessage(env, chatId, "مدیر فعال دیگری با مجوز پاسخ‌گویی پیدا نشد.", { threadId }); return; }
      await saveAdminFlow(env, String(callback.from.id), chatId, threadId ?? null, "ticket_transfer_select", "target", { ticketId, targets: targets.map((target) => target.id) });
      const rows = targets.map((target, index) => [{ text: target.display_name.slice(0, 50), callback_data: `a:transfer:target:${index}` }]);
      await sendMessage(env, chatId, `مدیر مقصد برای تیکت ${ticketId} را انتخاب کنید:`, { threadId, keyboard: await keyboard(env, rows) }); return;
    }
    if (ticket[1] === "claim") {
      if (!can(admin, permissions, "support.claim")) { await sendMessage(env, chatId, "مجوز پذیرش تیکت را ندارید.", { threadId }); return; }
      await claimTicket(env, admin.id, ticketId);
      await sendMessage(env, chatId, "درخواست به شما تخصیص یافت. برای پاسخ، دکمهٔ پاسخ را بزنید.", { threadId,
        keyboard: await keyboard(env, [[{ text: "پاسخ به کاربر", callback_data: `a:ticket:reply:${ticketId}` }, { text: "بستن درخواست", callback_data: `a:ticket:close:${ticketId}` }]]) }); return;
    }
    if (ticket[1] === "reply") {
      if (!can(admin, permissions, "support.reply")) { await sendMessage(env, chatId, "مجوز پاسخ به تیکت را ندارید.", { threadId }); return; }
      const current = await first<{ assigned_admin_id: string | null }>(env.DB, "SELECT assigned_admin_id FROM support_tickets WHERE id=?", ticketId);
      if (current?.assigned_admin_id !== admin.id) { await sendMessage(env, chatId, "فقط ادمین مسئول می‌تواند پاسخ دهد.", { threadId }); return; }
      await saveAdminFlow(env, String(callback.from.id), chatId, threadId ?? null, "ticket_reply", "message", { ticketId });
      await sendMessage(env, chatId, "پاسخ خود را بفرستید؛ برای لغو /cancel.", { threadId }); return;
    }
    if (!can(admin, permissions, "support.close")) { await sendMessage(env, chatId, "مجوز بستن تیکت را ندارید.", { threadId }); return; }
    const current = await first<{ assigned_admin_id: string | null }>(env.DB, "SELECT assigned_admin_id FROM support_tickets WHERE id=?", ticketId);
    if (current?.assigned_admin_id !== admin.id && admin.is_owner !== 1) { await sendMessage(env, chatId, "فقط ادمین مسئول یا مدیرکل می‌تواند درخواست را ببندد.", { threadId }); return; }
    await setTicketClosed(env, admin.id, ticketId, true);
    await sendMessage(env, chatId, "درخواست بسته شد.", { threadId }); return;
  }
  await sendMessage(env, chatId, "عملیات شناخته‌شده نیست یا مجوز آن را ندارید.", { threadId });
}

async function handleAdminMessage(env: Env, message: TelegramMessage): Promise<void> {
  const person = message.from;
  if (!person) return;
  const chatId = String(message.chat.id);
  const threadId = message.message_thread_id ?? null;
  const context = await ensureAdminContext(env, person.id, chatId, threadId ?? undefined);
  if (!context) return;
  const { admin } = context;
  const body = text(message.text, 2500);
  if (message.chat.type === "supergroup" && body === "/register_group") {
    if (admin.is_owner !== 1) { await sendMessage(env, chatId, "فقط مدیرکل می‌تواند گروه را ثبت کند.", { threadId: threadId ?? undefined }); return; }
    const result = await setupAdminGroup(env, admin.id, chatId);
    await sendMessage(env, chatId, `گروه ثبت شد؛ ${result.topics} Topic آماده است.`, { threadId: threadId ?? undefined }); return;
  }
  const flow = await getAdminFlow(env, String(person.id), chatId);
  if (flow) { await processAdminForm(env, admin, chatId, threadId, body, String(person.id)); return; }
  if (message.chat.type === "private" && (body === "/admin" || body === "/start")) { await adminMenu(env, admin, context.permissions, chatId); return; }
  if (message.chat.type === "supergroup" && body && threadId !== null) {
    const row = await first<{ topic_key: string }>(env.DB,
      "SELECT topic_key FROM telegram_topics WHERE chat_id=? AND message_thread_id=? AND is_active=1", chatId, threadId);
    if (row?.topic_key === "support" && context.permissions.has("support.reply")) {
      await sendMessage(env, chatId, "برای ارسال پاسخ به یک تیکت، از دکمهٔ «پاسخ به کاربر» در پیام همان تیکت استفاده کنید.", { threadId });
    }
  }
}

async function answerCallback(env: Env, callbackId: string, textMessage?: string): Promise<void> {
  try { await telegramCall(env, "answerCallbackQuery", { callback_query_id: callbackId, ...(textMessage ? { text: textMessage } : {}) }); }
  catch { /* callback acknowledgement failure must not reveal secrets or block handler */ }
}

export async function processTelegramUpdate(env: Env, update: TelegramUpdate): Promise<void> {
  if (update.callback_query) {
    await answerCallback(env, update.callback_query.id);
    if (update.callback_query.data?.startsWith("a:")) await handleAdminCallback(env, update.callback_query);
    else await handleUserCallback(env, update.callback_query);
    return;
  }
  const message = update.message;
  if (!message?.from || message.from.is_bot) return;
  if (message.chat.type === "private") {
    if (message.text?.startsWith("/start")) {
      const args = message.text.trim().split(/\s+/, 2);
      const admin = await getAdmin(env, message.from.id);
      if (admin) { await adminMenu(env, admin, await adminPermissions(env, admin.id), String(message.chat.id)); return; }
      await userHome(env, message.from, String(message.chat.id), args[1]);
      return;
    }
    const user = await ensureTelegramUser(env, message.from);
    const admin = await getAdmin(env, message.from.id);
    if (admin && message.text?.startsWith("/admin")) { await adminMenu(env, admin, await adminPermissions(env, admin.id), message.chat.id); return; }
    await handleUserText(env, message, user.id);
    return;
  }
  if (message.chat.type === "supergroup") await handleAdminMessage(env, message);
}
