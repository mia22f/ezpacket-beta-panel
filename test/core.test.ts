import { env } from "cloudflare:test";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import type { Env } from "../src/types";
import { ensureTelegramUser, createOrder, createWalletTopup, reviewPayment } from "../src/services/commerce";
import { claimTicket, createTicket } from "../src/services/support";
import { adjustWallet } from "../src/services/wallet";
import { setupAdminGroup, sendAdminReceiptPrivate, sendAdminTopicMessage } from "../src/telegram/api";
import { createSession, passwordHash } from "../src/security/auth";
import { verifyPassword } from "../src/security/crypto";
import initialMigration from "../migrations/0001_initial.sql?raw";
import userConversationsMigration from "../migrations/0002_user_conversations.sql?raw";
import orderConfigMigration from "../migrations/0003_order_config_assignments.sql?raw";
import storeMigration from "../migrations/0004_store_submissions.sql?raw";
import provisioningMigration from "../migrations/0005_store_provisioning.sql?raw";
import createClaimsMigration from "../migrations/0008_store_provisioning_create_claims.sql?raw";
import { applySubmission, getPayoutProfile, runSubmissionProbe, submitCredential } from "../src/services/store";

const bindings = env as unknown as Env;
const base = "https://ezpacket.test";
const ownerLogin = "test_owner";
const ownerPassword = "TEST_ONLY_OwnerFixture_8f2d!";
let ownerId = "";
let ownerTelegramId = "987650001";
let ownerCookie = "";
let ownerCsrf = "";
let productId = "";
let userId = "";

function request(path: string, init: RequestInit = {}, targetEnv: Env = bindings): Promise<Response> {
  return worker.fetch(new Request(`${base}${path}`, init), targetEnv);
}
function postTelegramUpdate(targetEnv: Env, update: unknown): Promise<Response> {
  return request("/telegram/webhook", {
    method: "POST",
    headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": "local-webhook-secret" },
    body: JSON.stringify(update),
  }, targetEnv);
}
function authHeaders(method = "GET", withCsrf = true): Headers {
  const headers = new Headers({ cookie: ownerCookie });
  if (method !== "GET" && withCsrf) headers.set("x-csrf-token", ownerCsrf);
  return headers;
}
function jsonRequest(path: string, method: string, body: unknown, withCsrf = true, cookie = ownerCookie, csrf = ownerCsrf, targetEnv: Env = bindings) {
  const headers = new Headers({ cookie, "content-type": "application/json" });
  if (method !== "GET" && withCsrf) headers.set("x-csrf-token", csrf);
  return request(path, { method, headers, body: method === "GET" || method === "HEAD" ? undefined : JSON.stringify(body) }, targetEnv);
}
function telegramFetchMock() {
  let threadId = 500;
  const calls: Array<{ method: string; payload: Record<string, unknown> }> = [];
  const mock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const method = String(input).split("/").pop() || "";
    const payload = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
    calls.push({ method, payload });
    let result: unknown;
    if (method === "getChat") result = { id: Number(payload.chat_id), type: "supergroup", title: "گروه آزمون", is_forum: true };
    else if (method === "getMe") result = { id: 778899, is_bot: true, username: "ezpacket_test_bot" };
    else if (method === "getChatMember") result = { status: "administrator", can_manage_topics: true };
    else if (method === "createForumTopic") result = { message_thread_id: threadId++, name: payload.name };
    else if (method === "sendMessage") result = { message_id: calls.length, date: Math.floor(Date.now() / 1000), chat: { id: Number(payload.chat_id), type: "supergroup" }, message_thread_id: payload.message_thread_id };
    else if (method === "answerCallbackQuery") result = true;
    else result = true;
    return new Response(JSON.stringify({ ok: true, result }), { status: 200, headers: { "content-type": "application/json" } });
  });
  vi.stubGlobal("fetch", mock);
  return { mock, calls };
}

beforeAll(async () => {
  for (const statement of initialMigration.replace("PRAGMA foreign_keys = ON;", "").split(";").map((part) => part.trim()).filter(Boolean)) {
    await bindings.DB.prepare(statement).run();
  }
  for (const statement of userConversationsMigration.split(";").map((part) => part.trim()).filter(Boolean)) {
    await bindings.DB.prepare(statement).run();
  }
  for (const statement of orderConfigMigration.split(";").map((part) => part.trim()).filter(Boolean)) {
    await bindings.DB.prepare(statement).run();
  }
  for (const statement of storeMigration.split(";").map((part) => part.trim()).filter(Boolean)) {
    await bindings.DB.prepare(statement).run();
  }
  for (const migration of [provisioningMigration, createClaimsMigration]) {
    for (const statement of migration.split(";").map((part) => part.trim()).filter(Boolean)) {
      await bindings.DB.prepare(statement).run();
    }
  }
  const setupStatus = await request("/api/auth/setup-status");
  expect(await setupStatus.json()).toEqual({ setup_required: true, setup_enabled: true });
  const initialBootstrap = () => request("/api/auth/bootstrap", {
    method: "POST",
    headers: { "content-type": "application/json", "x-bootstrap-token": "test-only-bootstrap-token-change-me" },
    body: JSON.stringify({ login_name: ownerLogin, display_name: "gg", telegram_user_id: ownerTelegramId, password: ownerPassword }),
  });
  const bootstrapResponses = await Promise.all([initialBootstrap(), initialBootstrap()]);
  expect(bootstrapResponses.map((response) => response.status).sort()).toEqual([201, 409]);
  const owner = await bindings.DB.prepare("SELECT id,display_name,telegram_user_id FROM admins WHERE login_name=?").bind(ownerLogin).first<{ id: string; display_name: string; telegram_user_id: string }>();
  if (!owner) throw new Error("مالک آزمون ساخته نشد");
  expect(owner).toMatchObject({ display_name: "gg", telegram_user_id: ownerTelegramId });
  ownerId = owner.id;

  const login = await request("/api/auth/login", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ login_name: ownerLogin, password: ownerPassword }),
  });
  expect(login.status).toBe(200);
  const loginBody = await login.json() as { csrf_token: string };
  ownerCsrf = loginBody.csrf_token;
  const cookies = login.headers.get("set-cookie") || "";
  const session = cookies.match(/ez_session=([^;,]+)/)?.[1];
  if (!session || !ownerCsrf) throw new Error("کوکی ورود یا CSRF در پاسخ وجود ندارد");
  ownerCookie = `ez_session=${session}; ez_csrf=${ownerCsrf}`;

  await bindings.DB.prepare("UPDATE system_settings SET value='\"تومان\"' WHERE key='currency_unit'").run();
  const user = await ensureTelegramUser(bindings, { id: 987654322, first_name: "کاربر", username: "test_user" });
  userId = user.id;
  const wallet = await bindings.DB.prepare("SELECT currency_unit FROM wallets WHERE user_id=?").bind(userId).first<{ currency_unit: string }>();
  expect(wallet?.currency_unit).toBe("تومان");

  const productResponse = await jsonRequest("/api/admin/products", "POST", {
    name: "بستهٔ آزمایشی", description: "محصول تست محلی", volume_gb: 20,
    validity_days: 30, price_amount: 75, currency_unit: "تومان", active: true,
  });
  expect(productResponse.status).toBe(201);
  productId = (await productResponse.json() as { id: string }).id;
});

afterAll(() => { vi.unstubAllGlobals(); });

describe("EZpacket_beta integration (local D1/Worker)", () => {
  it("allows only one remote create POST for simultaneous apply calls", async () => {
    const localEnv = { DB: bindings.DB, STORE_CREDENTIAL_ENCRYPTION_KEY: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=", STORE_API_BASE_URL: "https://store-mock.invalid", STORE_API_ALLOWED_HOSTS: "store-mock.invalid" } as Env;
    const submitted = await submitCredential(localEnv, ownerId, "TEST_ONLY_ConcurrentApplyCredential_81cd");
    await bindings.DB.prepare("UPDATE store_submissions SET status='approved' WHERE id=?").bind(submitted.id).run();
    const config = { inbound_ids: ["inbound-test"], username: "service_test", protocol: "vless", traffic_limit_gb: 0, expire_days: 0, concurrent_connections: 0, speed_limit_mbps: 0 };
    let createPosts = 0;
    const fetcher = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "GET") return new Response(JSON.stringify({ inbounds: [{ id: "inbound-test", name: "test", protocol: "vless", enabled: true }] }), { status: 200 });
      createPosts++;
      await new Promise((resolve) => setTimeout(resolve, 20));
      return new Response(JSON.stringify({ user_id: "remote-user-1", subscription_id: "remote-sub-1", subscription_url: "/link/TEST_only_token" }), { status: 200 });
    });
    const outcomes = await Promise.allSettled([
      applySubmission(localEnv, ownerId, submitted.id, config, fetcher),
      applySubmission(localEnv, ownerId, submitted.id, config, fetcher),
    ]);
    expect(createPosts).toBe(1);
    expect(outcomes.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(outcomes.filter((result) => result.status === "rejected")).toHaveLength(1);
    const rejected = outcomes.find((result) => result.status === "rejected") as PromiseRejectedResult;
    expect(rejected.reason).toMatchObject({ code: "STORE_CREATE_IN_PROGRESS" });
    const saved = await bindings.DB.prepare("SELECT user_id,status FROM store_provisioning WHERE submission_id=?").bind(submitted.id).first<{ user_id: string; status: string }>();
    expect(saved).toEqual({ user_id: "remote-user-1", status: "created" });
  });

  it("exposes one-time setup only before the first admin and rejects repeat bootstrap", async () => {
    const status = await request("/api/auth/setup-status");
    expect(await status.json()).toEqual({ setup_required: false, setup_enabled: false });
    const repeated = await request("/api/auth/bootstrap", {
      method: "POST",
      headers: { "content-type": "application/json", "x-bootstrap-token": "test-only-bootstrap-token-change-me" },
      body: JSON.stringify({ login_name: "second_owner_attempt", password: "TEST_ONLY_SecondOwner_4e7a!" }),
    });
    expect(repeated.status).toBe(409);
    expect(await repeated.json()).toMatchObject({ error: { code: "ALREADY_INITIALIZED" } });
  });

  it("accepts valid admin login and rejects an incorrect password", async () => {
    const failed = await request("/api/auth/login", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ login_name: ownerLogin, password: "TEST_ONLY_IncorrectOwner_4c9a!" }),
    });
    expect(failed.status).toBe(401);
    const success = await request("/api/auth/login", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ login_name: ownerLogin, password: ownerPassword }),
    });
    expect(success.status).toBe(200);
    expect((await success.json() as { admin: { display_name: string } }).admin.display_name).toBe("gg");
  });

  it("changes the current password, revokes other sessions, and keeps the current session usable", async () => {
    const beforeChange = await bindings.DB.prepare("SELECT password_hash FROM admins WHERE id=?").bind(ownerId).first<{ password_hash: string }>();
    const secondLogin = await request("/api/auth/login", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ login_name: ownerLogin, password: ownerPassword }),
    });
    const secondBody = await secondLogin.json() as { csrf_token: string };
    const secondToken = (secondLogin.headers.get("set-cookie") || "").match(/ez_session=([^;,]+)/)?.[1];
    expect(secondToken).toBeTruthy();
    const secondCookie = `ez_session=${secondToken}; ez_csrf=${secondBody.csrf_token}`;

    const wrongCurrent = await jsonRequest("/api/auth/password", "POST", {
      current_password: "TEST_ONLY_WrongCurrent_3b8f!", new_password: "TEST_ONLY_UpdatedOwner_6e12!", confirm_password: "TEST_ONLY_UpdatedOwner_6e12!",
    });
    expect(wrongCurrent.status).toBe(403);
    const updated = await jsonRequest("/api/auth/password", "POST", {
      current_password: ownerPassword, new_password: "TEST_ONLY_UpdatedOwner_6e12!", confirm_password: "TEST_ONLY_UpdatedOwner_6e12!",
    });
    expect(updated.status).toBe(200);
    expect((await updated.json() as { message: string }).message).toContain("نشست‌های دیگر");

    const stored = await bindings.DB.prepare("SELECT password_hash FROM admins WHERE id=?").bind(ownerId).first<{ password_hash: string }>();
    expect(stored?.password_hash).not.toBe(beforeChange?.password_hash);
    expect(await verifyPassword("TEST_ONLY_UpdatedOwner_6e12!", stored!.password_hash)).toBe(true);
    expect((await (await request("/api/auth/session", { headers: { cookie: ownerCookie } })).json() as { authenticated: boolean }).authenticated).toBe(true);
    expect((await (await request("/api/auth/session", { headers: { cookie: secondCookie } })).json() as { authenticated: boolean }).authenticated).toBe(false);

    const oldPasswordLogin = await request("/api/auth/login", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ login_name: ownerLogin, password: ownerPassword }),
    });
    expect(oldPasswordLogin.status).toBe(401);

    const restored = await jsonRequest("/api/auth/password", "POST", {
      current_password: "TEST_ONLY_UpdatedOwner_6e12!", new_password: ownerPassword, confirm_password: ownerPassword,
    });
    expect(restored.status).toBe(200);
  });

  it("uses versioned Cloudflare-compatible scrypt and safely handles legacy PBKDF2 hashes", async () => {
    const lowerLegacyHash = "pbkdf2-sha256$1000$00112233445566778899aabbccddeeff$d11fc29132df2b79d93dc50c1704ad50eda66a3e21b1e97afda0e186da6d7972";
    const supportedLegacyHash = "pbkdf2-sha256$100000$00112233445566778899aabbccddeeff$980a832beb734020f9b528cb4759530c2803e1f9c93aaf914e2162e2da74a168";
    const unsupportedLegacyHash = "pbkdf2-sha256$210000$00112233445566778899aabbccddeeff$67710f2bd3c08b3085d6d8264f610f3e1b02000ef62c8d2155d5cde47d4ef4aa";
    expect(await verifyPassword("CompatibilityTestPassword!2026", lowerLegacyHash)).toBe(true);
    expect(await verifyPassword("CompatibilityTestPassword!2026", supportedLegacyHash)).toBe(true);
    expect(await verifyPassword("NotTheCompatibilityPassword!2026", supportedLegacyHash)).toBe(false);
    const nativeDeriveBits = crypto.subtle.deriveBits.bind(crypto.subtle);
    const deriveBitsSpy = vi.spyOn(crypto.subtle, "deriveBits").mockImplementation(async (algorithm, baseKey, length) => {
      if (typeof algorithm !== "string" && algorithm.name === "PBKDF2" && "iterations" in algorithm && algorithm.iterations > 100_000) {
        throw new DOMException("Hosted Workers PBKDF2 iteration cap exceeded", "OperationError");
      }
      return nativeDeriveBits(algorithm, baseKey, length);
    });
    try {
      await expect(verifyPassword("CompatibilityTestPassword!2026", unsupportedLegacyHash)).resolves.toBe(false);
      expect(deriveBitsSpy).not.toHaveBeenCalled();
    } finally {
      deriveBitsSpy.mockRestore();
    }
    const newlyCreated = await passwordHash("CompatibilityTestPassword!2026");
    expect(newlyCreated).toMatch(/^scrypt-v1\$8192\$8\$10\$[0-9a-f]{32}\$[0-9a-f]{64}$/);
    expect(await verifyPassword("CompatibilityTestPassword!2026", newlyCreated)).toBe(true);
    expect(await verifyPassword("NotTheCompatibilityPassword!2026", newlyCreated)).toBe(false);
  });

  it("serves health and the Persian dashboard with security headers", async () => {
    const health = await request("/health");
    expect(health.status).toBe(200);
    expect((await health.json() as { services: { database: boolean } }).services.database).toBe(true);
    expect(health.headers.get("x-frame-options")).toBe("DENY");
    const dashboard = await request("/");
    expect(dashboard.status).toBe(200);
    const html = await dashboard.text();
    expect(html).toContain('lang="fa" dir="rtl"');
    expect(html).toContain('src="/app.js"');
    expect(html).toContain('id="setupDisplayName" name="display_name"');
    const dashboardScript = await request("/app.js");
    expect(dashboardScript.status).toBe(200);
    expect(await dashboardScript.text()).toContain("display_name: displayName");
    const catalog = await request("/catalog");
    expect(catalog.status).toBe(200);
    expect(await catalog.text()).toContain('src="/catalog.js"');
    const catalogScript = await request("/catalog.js");
    expect(catalogScript.status).toBe(200);
    expect(await catalogScript.text()).toContain("/api/public/products");
    const publicSettings = await request("/api/public/settings");
    expect(publicSettings.status).toBe(200);
    const products = await request("/api/public/products");
    expect(products.status).toBe(200);
    expect((await products.json() as { products: Array<{ id: string }> }).products.some((item) => item.id === productId)).toBe(true);
  });

  it("requires authentication and CSRF, then updates settings with the owner session", async () => {
    const anonymous = await request("/api/admin/products");
    expect(anonymous.status).toBe(401);
    const csrfMissing = await jsonRequest("/api/admin/settings", "PATCH", { system_name: "نباید ذخیره شود" }, false);
    expect(csrfMissing.status).toBe(403);
    const saved = await jsonRequest("/api/admin/settings", "PATCH", { system_name: "EZpacket_beta آزمایش", currency_unit: "تومان" });
    expect(saved.status).toBe(200);
    expect((await saved.json() as { settings: { system_name: string } }).settings.system_name).toBe("EZpacket_beta آزمایش");
  });

  it("limits a support-role admin by RBAC while allowing authorized support reads", async () => {
    const supportId = "adm_ezpacket_support_test";
    const hash = await passwordHash("TEST_ONLY_Support_7c11!");
    await bindings.DB.prepare("INSERT INTO admins(id,telegram_user_id,login_name,display_name,password_hash,active,is_owner) VALUES(?,?,?,?,?,1,0)")
      .bind(supportId, "987654322", "ezpacket_support_test", "پشتیبان آزمون", hash).run();
    await bindings.DB.prepare("INSERT INTO admin_roles(admin_id,role_id,assigned_by) VALUES(?,?,?)")
      .bind(supportId, "role-support-admin", ownerId).run();
    const login = await request("/api/auth/login", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ login_name: "ezpacket_support_test", password: "TEST_ONLY_Support_7c11!" }),
    });
    expect(login.status).toBe(200);
    const body = await login.json() as { csrf_token: string };
    const cookieText = login.headers.get("set-cookie") || "";
    const session = cookieText.match(/ez_session=([^;,]+)/)?.[1];
    expect(session).toBeTruthy();
    const cookie = `ez_session=${session}; ez_csrf=${body.csrf_token}`;
    const allowed = await request("/api/admin/support/tickets", { headers: { cookie } });
    expect(allowed.status).toBe(200);
    const denied = await request("/api/admin/settings", { headers: { cookie } });
    expect(denied.status).toBe(403);
    const { calls } = telegramFetchMock();
    const webhookEnv = { ...bindings, BOT_TOKEN: "local-test-token", TELEGRAM_WEBHOOK_SECRET: "local-webhook-secret" } as Env;
    const menuResponse = await postTelegramUpdate(webhookEnv, { update_id: 88010001, message: {
      message_id: 1, from: { id: 987654322, first_name: "پشتیبان", is_bot: false },
      chat: { id: 987654322, type: "private" }, text: "/start",
    } });
    expect(menuResponse.status).toBe(200);
    const menuCall = calls.find((call) => call.method === "sendMessage");
    const markup = menuCall?.payload.reply_markup as { inline_keyboard?: Array<Array<{ text: string }>> } | undefined;
    const labels = markup?.inline_keyboard?.flat().map((button) => button.text) ?? [];
    expect(labels).toContain("داشبورد");
    expect(labels).toContain("تیکت‌های باز");
    expect(labels).not.toContain("پرداخت‌های در انتظار");
    expect(labels).not.toContain("افزودن محصول");
    vi.unstubAllGlobals();
  });

  it("serves the new management views and keeps user and wallet actions audited", async () => {
    const script = await request("/app.js");
    expect(script.status).toBe(200);
    expect(await script.text()).toContain("loadWallets");

    const usersResponse = await request("/api/admin/users?q=test_user", { headers: authHeaders() });
    expect(usersResponse.status).toBe(200);
    expect((await usersResponse.json() as { users: Array<{ id: string }> }).users.some((user) => user.id === userId)).toBe(true);
    const walletResponse = await request("/api/admin/wallets", { headers: authHeaders() });
    expect(walletResponse.status).toBe(200);
    const referralsResponse = await request("/api/admin/referrals", { headers: authHeaders() });
    expect(referralsResponse.status).toBe(200);

    const blocked = await jsonRequest(`/api/admin/users/${encodeURIComponent(userId)}/status`, "PATCH", { status: "blocked" });
    expect(blocked.status).toBe(200);
    const active = await jsonRequest(`/api/admin/users/${encodeURIComponent(userId)}/status`, "PATCH", { status: "active" });
    expect(active.status).toBe(200);

    const credit = { direction: "credit", amount: 5, reason: "آزمون رابط", idempotency_key: "panel-credit-0001" };
    expect((await jsonRequest(`/api/admin/wallets/${encodeURIComponent(userId)}/adjust`, "POST", credit)).status).toBe(200);
    expect((await jsonRequest(`/api/admin/wallets/${encodeURIComponent(userId)}/adjust`, "POST", credit)).status).toBe(200);
    const debit = { direction: "debit", amount: 5, reason: "بازگردانی آزمون", idempotency_key: "panel-debit-0001" };
    expect((await jsonRequest(`/api/admin/wallets/${encodeURIComponent(userId)}/adjust`, "POST", debit)).status).toBe(200);
    const history = await request(`/api/admin/wallets/${encodeURIComponent(userId)}/transactions`, { headers: authHeaders() });
    expect((await history.json() as { transactions: unknown[] }).transactions).toHaveLength(2);
  });

  it("makes bank orders idempotent and credits a wallet top-up exactly once", async () => {
    const bank = await createOrder(bindings, { userId, productId, configName: "Ab1", paymentMethod: "bank_transfer", idempotencyKey: "bank-order-key-0001" });
    const bankAgain = await createOrder(bindings, { userId, productId, configName: "Ab1", paymentMethod: "bank_transfer", idempotencyKey: "bank-order-key-0001" });
    expect(bankAgain.reused).toBe(true);
    expect(bankAgain.orderId).toBe(bank.orderId);
    expect(await bindings.DB.prepare("SELECT COUNT(*) AS n FROM payments WHERE order_id=?").bind(bank.orderId).first<{ n: number }>().then((row) => row?.n)).toBe(1);

    await bindings.DB.prepare("UPDATE orders SET status='awaiting_review' WHERE id=?").bind(bank.orderId).run();
    await bindings.DB.prepare("UPDATE payments SET status='pending_review' WHERE id=?").bind(bank.paymentId).run();
    await reviewPayment(bindings, ownerId, bank.paymentId!, "approve", "", "test-bank-review-0001");
    const order = await bindings.DB.prepare("SELECT status FROM orders WHERE id=?").bind(bank.orderId).first<{ status: string }>();
    expect(order?.status).toBe("paid_ready");
    await expect(reviewPayment(bindings, ownerId, bank.paymentId!, "approve")).rejects.toMatchObject({ status: 409 });

    const topup = await createWalletTopup(bindings, userId, 125, "topup-key-0001");
    expect(topup.reused).toBe(false);
    const topupAgain = await createWalletTopup(bindings, userId, 125, "topup-key-0001");
    expect(topupAgain).toEqual({ paymentId: topup.paymentId, reused: true });
    const paymentBeforeReview = await bindings.DB.prepare("SELECT currency_unit,status FROM payments WHERE id=?").bind(topup.paymentId).first<{ currency_unit: string; status: string }>();
    expect(paymentBeforeReview).toEqual({ currency_unit: "تومان", status: "awaiting_receipt" });
    const topupId = topup.paymentId;
    await bindings.DB.prepare("UPDATE payments SET status='pending_review' WHERE id=?").bind(topupId).run();
    await reviewPayment(bindings, ownerId, topupId, "approve", "", "test-topup-review-0001");
    await expect(reviewPayment(bindings, ownerId, topupId, "approve")).rejects.toMatchObject({ status: 409 });
    const wallet = await bindings.DB.prepare("SELECT balance FROM wallets WHERE user_id=?").bind(userId).first<{ balance: number }>();
    expect(wallet?.balance).toBe(125);
    const ledger = await bindings.DB.prepare("SELECT COUNT(*) AS n FROM wallet_transactions WHERE payment_id=?").bind(topupId).first<{ n: number }>();
    expect(ledger?.n).toBe(1);
  });

  it("assigns existing UUIDs safely and delivers only to the buyer privately", async () => {
    const notPaid = await createOrder(bindings, { userId, productId, configName: "Ef3", paymentMethod: "bank_transfer", idempotencyKey: "manual-config-pending-01" });
    expect((await jsonRequest(`/api/admin/orders/${notPaid.orderId}/config`, "POST", { config_uuid: "123e4567-e89b-12d3-a456-426614174000" })).status).toBe(409);
    const paid = await createOrder(bindings, { userId, productId, configName: "Gh4", paymentMethod: "bank_transfer", idempotencyKey: "manual-config-paid-01" });
    await bindings.DB.prepare("UPDATE orders SET status='paid_ready' WHERE id=?").bind(paid.orderId).run();
    const otherPaid = await createOrder(bindings, { userId, productId, configName: "Ij5", paymentMethod: "bank_transfer", idempotencyKey: "manual-config-paid-02" });
    await bindings.DB.prepare("UPDATE orders SET status='paid_ready' WHERE id=?").bind(otherPaid.orderId).run();
    const path = `/api/admin/orders/${paid.orderId}/config`;
    expect((await jsonRequest(path, "POST", { config_uuid: "not-a-uuid" })).status).toBe(400);
    expect((await request(path, { method: "POST", headers: new Headers({ cookie: ownerCookie, "content-type": "application/json" }), body: JSON.stringify({ config_uuid: "123e4567-e89b-12d3-a456-426614174000" }) })).status).toBe(403);
    expect((await request(path, { method: "POST", headers: new Headers({ "content-type": "application/json" }), body: JSON.stringify({ config_uuid: "123e4567-e89b-12d3-a456-426614174000" }) })).status).toBe(401);

    const limitedId = "adm_manual_no_orders_write";
    await bindings.DB.prepare("INSERT INTO admins(id,login_name,display_name,password_hash,active,is_owner) VALUES(?,?,?,?,1,0)")
      .bind(limitedId, "manual_config_limited", "مدیر محدود", await passwordHash("TEST_ONLY_LimitedPass_932!")).run();
    const limitedRole = "role_manual_config_limited";
    await bindings.DB.prepare("INSERT INTO roles(id,name,title_fa) VALUES(?,?,?)").bind(limitedRole, "manual_config_limited", "مدیر محدود").run();
    await bindings.DB.prepare("INSERT INTO role_permissions(role_id,permission_id) SELECT ?,id FROM permissions WHERE name='orders.read'").bind(limitedRole).run();
    await bindings.DB.prepare("INSERT INTO admin_roles(admin_id,role_id) VALUES(?,?)").bind(limitedId, limitedRole).run();
    const limitedSession = await createSession(bindings, limitedId);
    const limitedCookie = `ez_session=${limitedSession.token}; ez_csrf=${limitedSession.csrf}`;
    expect((await request(path, { method: "GET", headers: new Headers({ cookie: limitedCookie }) })).status).toBe(403);

    const uuid = "123e4567-e89b-12d3-a456-426614174000";
    const { calls } = telegramFetchMock();
    const configuredEnv = { ...bindings, BOT_TOKEN: "local-test-token", EZPACKET_PANEL_BASE_URL: "https://panel.example" } as Env;
    const assigned = await jsonRequest(path, "POST", { config_uuid: uuid }, true, ownerCookie, ownerCsrf, configuredEnv);
    expect(assigned.status).toBe(200);
    expect(await assigned.json()).toMatchObject({ config_uuid: uuid, subscription_url: `https://panel.example/link/${uuid}`, delivery_status: "sent" });
    const firstSends = calls.filter((call) => call.method === "sendMessage");
    expect(firstSends).toHaveLength(1);
    expect(firstSends[0]?.payload.chat_id).toBe("987654322");
    expect(firstSends[0]?.payload.message_thread_id).toBeUndefined();
    expect(firstSends[0]?.payload.text).toContain(`/link/${uuid}`);
    expect((await jsonRequest(path, "POST", { config_uuid: uuid }, true, ownerCookie, ownerCsrf, configuredEnv)).status).toBe(200);
    expect(calls.filter((call) => call.method === "sendMessage")).toHaveLength(1);
    expect((await jsonRequest(`/api/admin/orders/${otherPaid.orderId}/config`, "POST", { config_uuid: uuid }, true, ownerCookie, ownerCsrf, configuredEnv)).status).toBe(409);
    expect((await jsonRequest(path, "POST", { config_uuid: "223e4567-e89b-12d3-a456-426614174000" }, true, ownerCookie, ownerCsrf, configuredEnv)).status).toBe(409);
    const publicList = await request("/api/admin/orders", { headers: authHeaders() });
    const publicText = await publicList.text();
    expect(publicText).not.toContain(uuid);
    const audit = await bindings.DB.prepare("SELECT details_json FROM audit_logs WHERE event_type='order.config.assign' AND target_id=?").bind(paid.orderId).first<{ details_json: string }>();
    expect(audit?.details_json).not.toContain(uuid);
    expect(audit?.details_json).toBe("{}");
    vi.unstubAllGlobals();
  });

  it("delivers and audits only once when the same config UUID is assigned concurrently", async () => {
    const paid = await createOrder(bindings, { userId, productId, configName: "Mn7", paymentMethod: "bank_transfer", idempotencyKey: "manual-config-race-01" });
    await bindings.DB.prepare("UPDATE orders SET status='paid_ready' WHERE id=?").bind(paid.orderId).run();
    const uuid = "423e4567-e89b-12d3-a456-426614174000";
    const { calls } = telegramFetchMock();
    const configuredEnv = { ...bindings, BOT_TOKEN: "local-test-token", EZPACKET_PANEL_BASE_URL: "https://panel.example" } as Env;
    const path = `/api/admin/orders/${paid.orderId}/config`;

    const responses = await Promise.all([
      jsonRequest(path, "POST", { config_uuid: uuid }, true, ownerCookie, ownerCsrf, configuredEnv),
      jsonRequest(path, "POST", { config_uuid: uuid }, true, ownerCookie, ownerCsrf, configuredEnv),
    ]);
    expect(responses.map((response) => response.status)).toEqual([200, 200]);
    expect(await Promise.all(responses.map((response) => response.json()))).toEqual([
      expect.objectContaining({ config_uuid: uuid }),
      expect.objectContaining({ config_uuid: uuid }),
    ]);
    expect(calls.filter((call) => call.method === "sendMessage")).toHaveLength(1);
    expect(calls.filter((call) => call.method === "sendMessage")[0]?.payload.chat_id).toBe("987654322");
    expect(await bindings.DB.prepare("SELECT COUNT(*) AS n FROM order_config_assignments WHERE order_id=?").bind(paid.orderId).first<{ n: number }>().then((row) => row?.n)).toBe(1);
    expect(await bindings.DB.prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE event_type='order.config.assign' AND target_id=?").bind(paid.orderId).first<{ n: number }>().then((row) => row?.n)).toBe(1);
    vi.unstubAllGlobals();
  });

  it("stores delivery failures, falls back without an HTTPS origin, and retries explicitly", async () => {
    const paid = await createOrder(bindings, { userId, productId, configName: "Kl6", paymentMethod: "bank_transfer", idempotencyKey: "manual-config-retry-01" });
    await bindings.DB.prepare("UPDATE orders SET status='paid_ready' WHERE id=?").bind(paid.orderId).run();
    const uuid = "323e4567-e89b-12d3-a456-426614174000";
    let sends = 0;
    const mock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      sends++;
      const payload = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
      return new Response(JSON.stringify(sends === 1 ? { ok: false, description: "mock failure" } : { ok: true, result: { message_id: 1, chat: { id: 987654322, type: "private" }, text: payload.text } }), { status: 200 });
    });
    vi.stubGlobal("fetch", mock);
    const brokenEnv = { ...bindings, BOT_TOKEN: "local-test-token", EZPACKET_PANEL_BASE_URL: "http://not-https.example/path" } as Env;
    const assigned = await jsonRequest(`/api/admin/orders/${paid.orderId}/config`, "POST", { config_uuid: uuid }, true, ownerCookie, ownerCsrf, brokenEnv);
    expect(await assigned.json()).toMatchObject({ config_uuid: uuid, subscription_url: null, url_configured: false, delivery_status: "failed" });
    expect(String((JSON.parse(String(mock.mock.calls[0]?.[1]?.body || "{}")) as Record<string, unknown>).text)).toBe(`توکن کانفیگ شما:\n${uuid}`);
    const retried = await jsonRequest(`/api/admin/orders/${paid.orderId}/config/retry`, "POST", {}, true, ownerCookie, ownerCsrf, brokenEnv);
    expect(await retried.json()).toMatchObject({ delivery_status: "sent", subscription_url: null, delivery_attempts: 2 });
    expect(sends).toBe(2);
    vi.unstubAllGlobals();
  });

  it("debites a wallet purchase once and keeps one audit record per idempotent adjustment", async () => {
    const purchase = await createOrder(bindings, { userId, productId, configName: "Cd2", paymentMethod: "wallet", idempotencyKey: "wallet-order-key-001" });
    const repeated = await createOrder(bindings, { userId, productId, configName: "Cd2", paymentMethod: "wallet", idempotencyKey: "wallet-order-key-001" });
    expect(purchase.status).toBe("paid_ready");
    expect(repeated.reused).toBe(true);
    let wallet = await bindings.DB.prepare("SELECT balance FROM wallets WHERE user_id=?").bind(userId).first<{ balance: number }>();
    expect(wallet?.balance).toBe(50);

    const auditsBefore = await bindings.DB.prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE event_type='wallet.adjustment' AND target_id=?").bind(userId).first<{ n: number }>();
    await adjustWallet(bindings, ownerId, userId, "credit", 20, "اصلاح آزمون", "adjust-key-0001", "test-adjust-0001");
    await adjustWallet(bindings, ownerId, userId, "credit", 20, "اصلاح آزمون", "adjust-key-0001", "test-adjust-0001");
    wallet = await bindings.DB.prepare("SELECT balance FROM wallets WHERE user_id=?").bind(userId).first<{ balance: number }>();
    expect(wallet?.balance).toBe(70);
    const audits = await bindings.DB.prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE event_type='wallet.adjustment' AND target_id=?").bind(userId).first<{ n: number }>();
    expect(audits?.n).toBe((auditsBefore?.n ?? 0) + 1);
  });

  it("verifies Telegram forum permissions and persists all nine topic mappings", async () => {
    const { mock, calls } = telegramFetchMock();
    const telegramEnv = { ...bindings, BOT_TOKEN: "local-test-token" } as Env;
    const setup = await setupAdminGroup(telegramEnv, ownerId, "-1001555444333");
    expect(setup.topics).toBe(9);
    expect(calls.filter((call) => call.method === "createForumTopic")).toHaveLength(9);
    const stored = await bindings.DB.prepare("SELECT COUNT(*) AS n FROM telegram_topics WHERE chat_id=? AND is_active=1")
      .bind(setup.chatId).first<{ n: number }>();
    expect(stored?.n).toBe(9);
    const secondSetup = await setupAdminGroup(telegramEnv, ownerId, "-1001555444333");
    expect(secondSetup.topics).toBe(9);
    expect(calls.filter((call) => call.method === "createForumTopic")).toHaveLength(9);
    const concurrentChatId = "-1001666555444";
    const concurrent = await Promise.allSettled([
      setupAdminGroup(telegramEnv, ownerId, concurrentChatId),
      setupAdminGroup(telegramEnv, ownerId, concurrentChatId),
    ]);
    expect(concurrent.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(concurrent.filter((result) => result.status === "rejected")).toHaveLength(1);
    const concurrentFailure = concurrent.find((result): result is PromiseRejectedResult => result.status === "rejected");
    expect(concurrentFailure?.reason).toMatchObject({ code: "TOPIC_SETUP_IN_PROGRESS" });
    expect(calls.filter((call) => call.method === "createForumTopic")).toHaveLength(18);
    expect(await bindings.DB.prepare("SELECT COUNT(*) AS n FROM telegram_topics WHERE chat_id=? AND is_active=1")
      .bind(concurrentChatId).first<{ n: number }>().then((row) => row?.n)).toBe(9);
    expect(await bindings.DB.prepare("SELECT COUNT(*) AS n FROM idempotency_keys WHERE scope='telegram-topic-setup' AND key=?")
      .bind(concurrentChatId).first<{ n: number }>().then((row) => row?.n)).toBe(0);
    await sendAdminTopicMessage(telegramEnv, "orders", "پیام آزمون Topic سفارش‌ها");
    const sent = calls.filter((call) => call.method === "sendMessage").at(-1);
    expect(sent?.payload.message_thread_id).toBeGreaterThan(0);
    expect(mock).toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it("rejects group callbacks without a Topic and deduplicates webhook updates", async () => {
    const { calls } = telegramFetchMock();
    const webhookEnv = { ...bindings, BOT_TOKEN: "local-test-token", TELEGRAM_WEBHOOK_SECRET: "local-webhook-secret" } as Env;
    const update = {
      update_id: 88000001,
      callback_query: {
        id: "callback-test-01",
        from: { id: Number(ownerTelegramId), first_name: "مدیر", is_bot: false },
        message: { message_id: 1, chat: { id: -1001777666555, type: "supergroup", title: "گروه آزمون" }, text: "" },
        data: "a:pay:approve:does-not-exist",
      },
    };
    const first = await request("/telegram/webhook", {
      method: "POST", headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": "local-webhook-secret" }, body: JSON.stringify(update),
    }, webhookEnv);
    expect(first.status).toBe(200);
    expect((await first.json() as { ok: boolean }).ok).toBe(true);
    expect(calls.some((call) => call.method === "sendMessage" && String(call.payload.text).includes("Topic مربوط"))).toBe(true);
    const second = await request("/telegram/webhook", {
      method: "POST", headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": "local-webhook-secret" }, body: JSON.stringify(update),
    }, webhookEnv);
    expect((await second.json() as { duplicate: boolean }).duplicate).toBe(true);
    const stored = await bindings.DB.prepare("SELECT status FROM telegram_updates WHERE update_id='88000001'").first<{ status: string }>();
    expect(stored?.status).toBe("processed");
    vi.unstubAllGlobals();
  });

  it("creates and updates roles/admin memberships while protecting owner and system roles", async () => {
    const roleResponse = await jsonRequest("/api/admin/roles", "POST", {
      name: "test_roles_manager", title_fa: "مدیر نقش‌های آزمون", description_fa: "نقش آزمون", permissions: ["roles.manage"],
    });
    expect(roleResponse.status).toBe(201);
    const roleId = (await roleResponse.json() as { id: string }).id;
    const createdAdmin = await jsonRequest("/api/admin/admins", "POST", {
      login_name: "ezpacket_role_manager_test", display_name: "مدیر نقش آزمون",
      password: "TEST_ONLY_RoleManager_2f91!", role_ids: [roleId],
    });
    expect(createdAdmin.status).toBe(201);
    const adminId = (await createdAdmin.json() as { id: string }).id;

    const listing = await request("/api/admin/roles", { headers: authHeaders() });
    const data = await listing.json() as { roles: Array<{ id: string; permissions: string[] }>; admins: Array<{ id: string; role_ids: string[]; active: boolean }> };
    expect(data.roles.find((role) => role.id === roleId)?.permissions).toEqual(["roles.manage"]);
    expect(data.admins.find((admin) => admin.id === adminId)).toMatchObject({ role_ids: [roleId], active: true });

    const managerLogin = await request("/api/auth/login", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ login_name: "ezpacket_role_manager_test", password: "TEST_ONLY_RoleManager_2f91!" }),
    });
    expect(managerLogin.status).toBe(200);
    const managerBody = await managerLogin.json() as { csrf_token: string };
    const managerSession = (managerLogin.headers.get("set-cookie") || "").match(/ez_session=([^;,]+)/)?.[1];
    expect(managerSession).toBeTruthy();
    const managerCookie = `ez_session=${managerSession}; ez_csrf=${managerBody.csrf_token}`;
    expect((await request("/api/admin/roles", { headers: { cookie: managerCookie } })).status).toBe(200);
    const deniedMutation = await jsonRequest("/api/admin/roles", "POST", {
      name: "should_be_denied", title_fa: "نباید ساخته شود", permissions: [],
    }, true, managerCookie, managerBody.csrf_token);
    expect(deniedMutation.status).toBe(403);

    const updatedRole = await jsonRequest(`/api/admin/roles/${encodeURIComponent(roleId)}`, "PATCH", { permissions: ["users.read", "products.read"] });
    expect(updatedRole.status).toBe(200);
    const refreshed = await request("/api/admin/roles", { headers: authHeaders() });
    const refreshedRoles = await refreshed.json() as { roles: Array<{ id: string; permissions: string[] }> };
    expect(refreshedRoles.roles.find((role) => role.id === roleId)?.permissions).toEqual(expect.arrayContaining(["users.read", "products.read"]));
    expect(refreshedRoles.roles.find((role) => role.id === roleId)?.permissions).toHaveLength(2);

    const ownerDisable = await jsonRequest(`/api/admin/admins/${encodeURIComponent(ownerId)}`, "PATCH", { active: false });
    expect(ownerDisable.status).toBe(403);
    const protectedRole = await jsonRequest("/api/admin/roles/role-support-admin", "PATCH", { permissions: [] });
    expect(protectedRole.status).toBe(409);
    const roleInUse = await request(`/api/admin/roles/${encodeURIComponent(roleId)}`, { method: "DELETE", headers: authHeaders("DELETE") });
    expect(roleInUse.status).toBe(409);
    const deactivateAdmin = await jsonRequest(`/api/admin/admins/${encodeURIComponent(adminId)}`, "PATCH", { active: false, role_ids: [] });
    expect(deactivateAdmin.status).toBe(200);
    const deletedRole = await request(`/api/admin/roles/${encodeURIComponent(roleId)}`, { method: "DELETE", headers: authHeaders("DELETE") });
    expect(deletedRole.status).toBe(200);
  });

  it("transfers claimed tickets and filters/paginates ticket and product lists", async () => {
    const supportOne = "adm_transfer_support_one";
    const supportTwo = "adm_transfer_support_two";
    const supportHash = await passwordHash("TransferSupportPassword!2026");
    for (const [id, loginName, telegramId] of [[supportOne, "transfer_support_one", "987654334"], [supportTwo, "transfer_support_two", "987654335"]]) {
      await bindings.DB.prepare("INSERT INTO admins(id,telegram_user_id,login_name,display_name,password_hash,active,is_owner) VALUES(?,?,?,?,?,1,0)")
        .bind(id, telegramId, loginName, loginName, supportHash).run();
      await bindings.DB.prepare("INSERT INTO admin_roles(admin_id,role_id,assigned_by) VALUES(?,?,?)")
        .bind(id, "role-support-admin", ownerId).run();
    }
    const firstTicket = await createTicket(bindings, userId, "other", "درخواست انتقال یک");
    const secondTicket = await createTicket(bindings, userId, "other", "درخواست انتقال دو");
    await claimTicket(bindings, supportOne, firstTicket.id);
    const transfer = await jsonRequest(`/api/admin/support/tickets/${encodeURIComponent(firstTicket.id)}/transfer`, "POST", {
      target_admin_id: supportTwo, note: "انتقال آزمون",
    });
    expect(transfer.status).toBe(200);
    const assigned = await bindings.DB.prepare("SELECT assigned_admin_id,status FROM support_tickets WHERE id=?")
      .bind(firstTicket.id).first<{ assigned_admin_id: string; status: string }>();
    expect(assigned).toEqual({ assigned_admin_id: supportTwo, status: "claimed" });
    const assignment = await bindings.DB.prepare("SELECT from_admin_id,to_admin_id,action,note FROM support_assignments WHERE ticket_id=? AND action='transferred'")
      .bind(firstTicket.id).first<{ from_admin_id: string; to_admin_id: string; action: string; note: string }>();
    expect(assignment).toMatchObject({ from_admin_id: supportOne, to_admin_id: supportTwo, action: "transferred", note: "انتقال آزمون" });

    const assignees = await request("/api/admin/support/assignees", { headers: authHeaders() });
    expect((await assignees.json() as { admins: Array<{ id: string }> }).admins.map((admin) => admin.id)).toEqual(expect.arrayContaining([supportOne, supportTwo]));
    const filteredTickets = await request(`/api/admin/support/tickets?status=claimed&q=${encodeURIComponent(firstTicket.publicCode)}`, { headers: authHeaders() });
    const filteredData = await filteredTickets.json() as { tickets: Array<{ id: string }>; total: number };
    expect(filteredData).toMatchObject({ total: 1 });
    expect(filteredData.tickets[0]?.id).toBe(firstTicket.id);
    const ticketPageTwo = await request(`/api/admin/support/tickets?q=${encodeURIComponent("سایر موارد")}&page=2&limit=1`, { headers: authHeaders() });
    expect(await ticketPageTwo.json()).toMatchObject({ total: 2, page: 2, limit: 1 });
    const ticketEmpty = await request(`/api/admin/support/tickets?q=${encodeURIComponent("no-match-test")}&page=99&limit=1`, { headers: authHeaders() });
    expect(await ticketEmpty.json()).toMatchObject({ tickets: [], total: 0, page: 99, limit: 1 });

    const inactiveProduct = await jsonRequest("/api/admin/products", "POST", {
      name: "فیلتر غیرفعال آزمون", description: "محصول فیلتر", volume_gb: 5, validity_days: 10,
      price_amount: 12, currency_unit: "تومان", active: true,
    });
    expect(inactiveProduct.status).toBe(201);
    const inactiveId = (await inactiveProduct.json() as { id: string }).id;
    expect((await jsonRequest(`/api/admin/products/${encodeURIComponent(inactiveId)}/active`, "PATCH", { active: false })).status).toBe(200);
    const inactiveList = await request("/api/admin/products?status=inactive&page=1&limit=1", { headers: authHeaders() });
    const inactiveData = await inactiveList.json() as { products: Array<{ id: string }>; total: number; page: number };
    expect(inactiveData).toMatchObject({ total: 1, page: 1 });
    expect(inactiveData.products[0]?.id).toBe(inactiveId);
    const pageBeyond = await request("/api/admin/products?status=active&page=2&limit=1", { headers: authHeaders() });
    expect(await pageBeyond.json()).toMatchObject({ products: [], total: 1, page: 2, limit: 1 });
    const productSearch = await request("/api/admin/products?q=فیلتر%20غیرفعال", { headers: authHeaders() });
    expect((await productSearch.json() as { products: Array<{ id: string }>; total: number }).products[0]?.id).toBe(inactiveId);
    expect(secondTicket.id).not.toBe(firstTicket.id);
  });

  it("runs an authorized user-management action from the registered Telegram Topic", async () => {
    const chatId = "-1001555444333";
    const topic = await bindings.DB.prepare("SELECT message_thread_id FROM telegram_topics WHERE chat_id=? AND topic_key='users' AND is_active=1")
      .bind(chatId).first<{ message_thread_id: number }>();
    expect(topic?.message_thread_id).toBeTruthy();
    await bindings.DB.prepare("UPDATE users SET status='active' WHERE id=?").bind(userId).run();
    const { calls } = telegramFetchMock();
    const webhookEnv = { ...bindings, BOT_TOKEN: "local-test-token", TELEGRAM_WEBHOOK_SECRET: "local-webhook-secret" } as Env;
    const update = {
      update_id: 88000002,
      callback_query: {
        id: "callback-topic-user-block",
        from: { id: Number(ownerTelegramId), first_name: "مدیر", is_bot: false },
        message: { message_id: 2, chat: { id: Number(chatId), type: "supergroup", title: "گروه آزمون" }, message_thread_id: topic!.message_thread_id, text: "" },
        data: `a:user:${userId}:blocked`,
      },
    };
    const response = await request("/telegram/webhook", {
      method: "POST", headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": "local-webhook-secret" }, body: JSON.stringify(update),
    }, webhookEnv);
    expect(response.status).toBe(200);
    expect((await bindings.DB.prepare("SELECT status FROM users WHERE id=?").bind(userId).first<{ status: string }>())?.status).toBe("blocked");
    expect(await bindings.DB.prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE event_type='user.block' AND target_id=?").bind(userId).first<{ n: number }>().then((row) => row?.n)).toBeGreaterThan(0);
    expect(calls.some((call) => call.method === "sendMessage" && String(call.payload.text).includes("مسدود"))).toBe(true);
    await bindings.DB.prepare("UPDATE users SET status='active' WHERE id=?").bind(userId).run();
    vi.unstubAllGlobals();
  });

  it("runs wallet adjustments, top-up decisions, financial reports, and private receipt delivery from Topics", async () => {
    const chatId = "-1001555444333";
    const topic = async (key: string) => bindings.DB.prepare("SELECT message_thread_id FROM telegram_topics WHERE chat_id=? AND topic_key=? AND is_active=1")
      .bind(chatId, key).first<{ message_thread_id: number }>();
    const walletTopic = await topic("wallet"), reportsTopic = await topic("reports"), paymentsTopic = await topic("payments");
    expect(walletTopic && reportsTopic && paymentsTopic).toBeTruthy();
    const target = await ensureTelegramUser(bindings, { id: 987654333, first_name: "کاربر کیف پول" });
    const { calls } = telegramFetchMock();
    const webhookEnv = { ...bindings, BOT_TOKEN: "local-test-token", TELEGRAM_WEBHOOK_SECRET: "local-webhook-secret" } as Env;
    let updateId = 88110000;
    const callback = async (data: string, threadId: number, actorTelegramId = ownerTelegramId) => {
      const response = await postTelegramUpdate(webhookEnv, { update_id: updateId++, callback_query: {
        id: `topic-callback-${updateId}`, from: { id: Number(actorTelegramId), first_name: "مدیر", is_bot: false },
        message: { message_id: updateId, chat: { id: Number(chatId), type: "supergroup", title: "گروه آزمون" }, message_thread_id: threadId, text: "" }, data,
      } });
      expect(response.status).toBe(200);
    };
    const message = async (body: string, threadId: number, actorTelegramId = ownerTelegramId) => {
      const response = await postTelegramUpdate(webhookEnv, { update_id: updateId++, message: {
        message_id: updateId, from: { id: Number(actorTelegramId), first_name: "مدیر", is_bot: false },
        chat: { id: Number(chatId), type: "supergroup", title: "گروه آزمون" }, message_thread_id: threadId, text: body,
      } });
      expect(response.status).toBe(200);
    };

    await callback("a:wallet:adjust", walletTopic!.message_thread_id);
    await message("987654333", walletTopic!.message_thread_id);
    await callback("a:wallet:direction:credit", walletTopic!.message_thread_id);
    await message("۲۵", walletTopic!.message_thread_id);
    await message("اصلاح آزمون در Topic", walletTopic!.message_thread_id);
    const pendingFlow = await bindings.DB.prepare("SELECT step_key FROM admin_conversations WHERE telegram_user_id=? AND chat_id=?")
      .bind(ownerTelegramId, chatId).first<{ step_key: string }>();
    expect(pendingFlow?.step_key).toBe("confirm");
    await callback("a:wallet:confirm", walletTopic!.message_thread_id);
    const adjusted = await bindings.DB.prepare("SELECT balance FROM wallets WHERE user_id=?").bind(target.id).first<{ balance: number }>();
    expect(adjusted?.balance).toBe(25);
    expect(await bindings.DB.prepare("SELECT COUNT(*) AS n FROM wallet_transactions WHERE user_id=? AND transaction_type='adjustment'")
      .bind(target.id).first<{ n: number }>().then((row) => row?.n)).toBe(1);
    const auditCount = await bindings.DB.prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE event_type='wallet.adjustment' AND target_id=?")
      .bind(target.id).first<{ n: number }>().then((row) => row?.n);
    expect(auditCount).toBe(1);
    await callback("a:wallet:confirm", walletTopic!.message_thread_id);
    expect(await bindings.DB.prepare("SELECT COUNT(*) AS n FROM wallet_transactions WHERE user_id=? AND transaction_type='adjustment'")
      .bind(target.id).first<{ n: number }>().then((row) => row?.n)).toBe(1);

    await callback("a:wallet:adjust", reportsTopic!.message_thread_id);
    expect(calls.some((call) => call.method === "sendMessage" && String(call.payload.text).includes("Topic مربوط"))).toBe(true);
    await callback("a:report:payments", reportsTopic!.message_thread_id);
    expect(calls.some((call) => call.method === "sendMessage" && String(call.payload.text).includes("گزارش پرداخت‌ها"))).toBe(true);
    await callback("a:payments:history", paymentsTopic!.message_thread_id);
    expect(calls.some((call) => call.method === "sendMessage" && String(call.payload.text).includes("سابقهٔ پرداخت"))).toBe(true);

    const approvedTopup = await createWalletTopup(bindings, target.id, 15, "topic-topup-approved-001");
    await bindings.DB.prepare("UPDATE payments SET status='pending_review' WHERE id=?").bind(approvedTopup.paymentId).run();
    await callback(`a:wallet:topup:approve:${approvedTopup.paymentId}`, walletTopic!.message_thread_id);
    expect(await bindings.DB.prepare("SELECT balance FROM wallets WHERE user_id=?").bind(target.id).first<{ balance: number }>().then((row) => row?.balance)).toBe(40);
    expect(await bindings.DB.prepare("SELECT COUNT(*) AS n FROM wallet_transactions WHERE payment_id=?").bind(approvedTopup.paymentId).first<{ n: number }>().then((row) => row?.n)).toBe(1);
    await callback(`a:wallet:topup:approve:${approvedTopup.paymentId}`, walletTopic!.message_thread_id);
    expect(await bindings.DB.prepare("SELECT balance FROM wallets WHERE user_id=?").bind(target.id).first<{ balance: number }>().then((row) => row?.balance)).toBe(40);
    expect(await bindings.DB.prepare("SELECT COUNT(*) AS n FROM wallet_transactions WHERE payment_id=?").bind(approvedTopup.paymentId).first<{ n: number }>().then((row) => row?.n)).toBe(1);
    expect(await bindings.DB.prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE event_type='payment.approve' AND target_id=?").bind(approvedTopup.paymentId).first<{ n: number }>().then((row) => row?.n)).toBe(1);

    const rejectedTopup = await createWalletTopup(bindings, target.id, 7, "topic-topup-rejected-001");
    await bindings.DB.prepare("UPDATE payments SET status='pending_review' WHERE id=?").bind(rejectedTopup.paymentId).run();
    await callback(`a:wallet:topup:reject:${rejectedTopup.paymentId}`, walletTopic!.message_thread_id);
    await message("رسید با مبلغ درخواست همخوانی ندارد", walletTopic!.message_thread_id);
    const rejected = await bindings.DB.prepare("SELECT status,reject_reason FROM payments WHERE id=?").bind(rejectedTopup.paymentId)
      .first<{ status: string; reject_reason: string }>();
    expect(rejected).toMatchObject({ status: "rejected", reject_reason: "رسید با مبلغ درخواست همخوانی ندارد" });
    expect(await bindings.DB.prepare("SELECT COUNT(*) AS n FROM notifications WHERE user_id=? AND event_key='payment.reject'")
      .bind(target.id).first<{ n: number }>().then((row) => row?.n)).toBe(1);
    await callback(`a:wallet:topup:reject:${rejectedTopup.paymentId}`, walletTopic!.message_thread_id);
    expect(await bindings.DB.prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE event_type='payment.reject' AND target_id=?").bind(rejectedTopup.paymentId).first<{ n: number }>().then((row) => row?.n)).toBe(1);
    expect(await bindings.DB.prepare("SELECT COUNT(*) AS n FROM notifications WHERE user_id=? AND event_key='payment.reject'")
      .bind(target.id).first<{ n: number }>().then((row) => row?.n)).toBe(1);

    const receiptPayment = await createWalletTopup(bindings, target.id, 4, "topic-topup-receipt-001");
    await bindings.DB.prepare("INSERT INTO payment_receipts(id,payment_id,storage_kind,telegram_file_id,content_type,size_bytes) VALUES(?,?,'telegram_file',?,'image/jpeg',32)")
      .bind("rcpt_topic_private", receiptPayment.paymentId, "telegram-file-private-test").run();
    await callback(`a:pay:receipt:${receiptPayment.paymentId}`, paymentsTopic!.message_thread_id);
    const privateReceiptCall = calls.find((call) => call.method === "sendPhoto" && String(call.payload.chat_id) === ownerTelegramId);
    expect(privateReceiptCall).toBeTruthy();
    expect(privateReceiptCall?.payload.chat_id).not.toBe(Number(chatId));
    await expect(sendAdminReceiptPrivate({ ...bindings, BOT_TOKEN: "" } as Env, ownerTelegramId, "missing-payment"))
      .rejects.toMatchObject({ status: 503 });
    vi.unstubAllGlobals();
  });

  it("creates roles and admins and protects owner-only Telegram management actions", async () => {
    const chatId = "-1001555444333";
    const topic = await bindings.DB.prepare("SELECT message_thread_id FROM telegram_topics WHERE chat_id=? AND topic_key='admins' AND is_active=1")
      .bind(chatId).first<{ message_thread_id: number }>();
    expect(topic?.message_thread_id).toBeTruthy();
    const { calls } = telegramFetchMock();
    const webhookEnv = { ...bindings, BOT_TOKEN: "local-test-token", TELEGRAM_WEBHOOK_SECRET: "local-webhook-secret" } as Env;
    let updateId = 88120000;
    const callback = async (data: string, actorTelegramId = ownerTelegramId) => {
      const response = await postTelegramUpdate(webhookEnv, { update_id: updateId++, callback_query: {
        id: `topic-callback-${updateId}`, from: { id: Number(actorTelegramId), first_name: "مدیر", is_bot: false },
        message: { message_id: updateId, chat: { id: Number(chatId), type: "supergroup", title: "گروه آزمون" }, message_thread_id: topic!.message_thread_id, text: "" }, data,
      } });
      expect(response.status).toBe(200);
    };
    const message = async (body: string, actorTelegramId = ownerTelegramId) => {
      const response = await postTelegramUpdate(webhookEnv, { update_id: updateId++, message: {
        message_id: updateId, from: { id: Number(actorTelegramId), first_name: "مدیر", is_bot: false },
        chat: { id: Number(chatId), type: "supergroup", title: "گروه آزمون" }, message_thread_id: topic!.message_thread_id, text: body,
      } });
      expect(response.status).toBe(200);
    };

    await callback("a:role:create");
    await message("topic_role_support");
    await message("پشتیبان Topic");
    await message("support.read,support.reply");
    const role = await bindings.DB.prepare("SELECT id FROM roles WHERE name='topic_role_support'").first<{ id: string }>();
    expect(role?.id).toBeTruthy();
    expect(await bindings.DB.prepare("SELECT COUNT(*) AS n FROM role_permissions WHERE role_id=?").bind(role!.id).first<{ n: number }>().then((row) => row?.n)).toBe(2);

    await callback("a:admin:create");
    await message("topic_support_manager");
    await message("مدیر پشتیبانی Topic");
    await message("987654336");
    await message("topic_role_support");
    const newAdmin = await bindings.DB.prepare("SELECT id,password_hash,active,is_owner FROM admins WHERE login_name='topic_support_manager'")
      .first<{ id: string; password_hash: string; active: number; is_owner: number }>();
    expect(newAdmin).toMatchObject({ active: 1, is_owner: 0 });
    expect(newAdmin?.password_hash).toBeTruthy();
    expect(newAdmin?.password_hash).not.toContain("topic_support_manager");
    expect(await bindings.DB.prepare("SELECT COUNT(*) AS n FROM admin_roles WHERE admin_id=? AND role_id=?")
      .bind(newAdmin!.id, role!.id).first<{ n: number }>().then((row) => row?.n)).toBe(1);

    await callback("a:admin:toggle:" + newAdmin!.id + ":0");
    expect(await bindings.DB.prepare("SELECT active FROM admins WHERE id=?").bind(newAdmin!.id).first<{ active: number }>().then((row) => row?.active)).toBe(0);
    await callback("a:admin:toggle:" + newAdmin!.id + ":1");
    expect(await bindings.DB.prepare("SELECT active FROM admins WHERE id=?").bind(newAdmin!.id).first<{ active: number }>().then((row) => row?.active)).toBe(1);

    await callback(`a:admin:roles:${newAdmin!.id}`);
    await callback(`a:admrole:${role!.id}:0`);
    expect(await bindings.DB.prepare("SELECT COUNT(*) AS n FROM admin_roles WHERE admin_id=? AND role_id=?")
      .bind(newAdmin!.id, role!.id).first<{ n: number }>().then((row) => row?.n)).toBe(0);
    await callback(`a:admrole:${role!.id}:1`);
    expect(await bindings.DB.prepare("SELECT COUNT(*) AS n FROM admin_roles WHERE admin_id=? AND role_id=?")
      .bind(newAdmin!.id, role!.id).first<{ n: number }>().then((row) => row?.n)).toBe(1);

    await callback(`a:role:edit:${role!.id}`);
    await message("users.read,orders.read");
    expect(await bindings.DB.prepare("SELECT COUNT(*) AS n FROM role_permissions rp JOIN permissions p ON p.id=rp.permission_id WHERE rp.role_id=? AND p.name IN ('users.read','orders.read')")
      .bind(role!.id).first<{ n: number }>().then((row) => row?.n)).toBe(2);

    await callback("a:admin:create", "987654336");
    expect(calls.some((call) => call.method === "sendMessage" && String(call.payload.text).includes("فقط برای مدیرکل"))).toBe(true);
    await callback("a:topic:menu", "987654336");
    expect(calls.some((call) => call.method === "sendMessage" && String(call.payload.text).includes("عملیاتی در دسترس نقش شما نیست"))).toBe(true);
    expect(await bindings.DB.prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE event_type IN ('role.create','role.update','admin.create','admin.activate','admin.deactivate','admin.role.assign','admin.role.remove')")
      .first<{ n: number }>().then((row) => row?.n)).toBeGreaterThanOrEqual(7);
    vi.unstubAllGlobals();
  });

  it("transfers a claimed ticket from the Support Topic only to an eligible group admin", async () => {
    const chatId = "-1001555444333";
    const topic = await bindings.DB.prepare("SELECT message_thread_id FROM telegram_topics WHERE chat_id=? AND topic_key='support' AND is_active=1")
      .bind(chatId).first<{ message_thread_id: number }>();
    expect(topic?.message_thread_id).toBeTruthy();
    const ticket = await createTicket(bindings, userId, "other", "درخواست انتقال از Topic");
    const supportOne = "adm_transfer_support_one", supportTwo = "adm_transfer_support_two";
    await claimTicket(bindings, supportOne, ticket.id);
    const { calls } = telegramFetchMock();
    const webhookEnv = { ...bindings, BOT_TOKEN: "local-test-token", TELEGRAM_WEBHOOK_SECRET: "local-webhook-secret" } as Env;
    let updateId = 88130000;
    const callback = async (data: string) => {
      const response = await postTelegramUpdate(webhookEnv, { update_id: updateId++, callback_query: {
        id: `topic-callback-${updateId}`, from: { id: 987654334, first_name: "پشتیبان", is_bot: false },
        message: { message_id: updateId, chat: { id: Number(chatId), type: "supergroup", title: "گروه آزمون" }, message_thread_id: topic!.message_thread_id, text: "" }, data,
      } });
      expect(response.status).toBe(200);
    };
    const message = async (body: string) => {
      const response = await postTelegramUpdate(webhookEnv, { update_id: updateId++, message: {
        message_id: updateId, from: { id: 987654334, first_name: "پشتیبان", is_bot: false },
        chat: { id: Number(chatId), type: "supergroup", title: "گروه آزمون" }, message_thread_id: topic!.message_thread_id, text: body,
      } });
      expect(response.status).toBe(200);
    };

    await callback(`a:ticket:transfer:${ticket.id}`);
    const flow = await bindings.DB.prepare("SELECT state_json FROM admin_conversations WHERE telegram_user_id='987654334' AND chat_id=?")
      .bind(chatId).first<{ state_json: string }>();
    expect(flow).toBeTruthy();
    const targets = JSON.parse(flow!.state_json) as { targets: string[] };
    const targetIndex = targets.targets.indexOf(supportTwo);
    expect(targetIndex).toBeGreaterThanOrEqual(0);
    await callback(`a:transfer:target:${targetIndex}`);
    await message("تحویل به شیفت بعدی");
    await callback("a:transfer:confirm");
    expect(await bindings.DB.prepare("SELECT assigned_admin_id,status FROM support_tickets WHERE id=?").bind(ticket.id)
      .first<{ assigned_admin_id: string; status: string }>()).toEqual({ assigned_admin_id: supportTwo, status: "claimed" });
    expect(await bindings.DB.prepare("SELECT COUNT(*) AS n FROM support_assignments WHERE ticket_id=? AND action='transferred' AND to_admin_id=?")
      .bind(ticket.id, supportTwo).first<{ n: number }>().then((row) => row?.n)).toBe(1);
    expect(await bindings.DB.prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE event_type='support.ticket.transfer' AND target_id=?")
      .bind(ticket.id).first<{ n: number }>().then((row) => row?.n)).toBe(1);
    await callback("a:transfer:confirm");
    expect(await bindings.DB.prepare("SELECT COUNT(*) AS n FROM support_assignments WHERE ticket_id=? AND action='transferred'")
      .bind(ticket.id).first<{ n: number }>().then((row) => row?.n)).toBe(1);
    expect(calls.some((call) => call.method === "sendMessage" && String(call.payload.text).includes("مسئولیت تیکت به"))).toBe(true);
    vi.unstubAllGlobals();
  });

  it("isolates store managers, encrypts credentials and payouts, enforces CSRF, history, duplicate and atomic monthly quota", async () => {
    const storeEnv = { ...bindings, STORE_CREDENTIAL_ENCRYPTION_KEY: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=", STORE_PAYOUT_ENCRYPTION_KEY: "AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=", STORE_API_BASE_URL: "https://store-mock.invalid", STORE_API_ALLOWED_HOSTS: "store-mock.invalid" } as Env;
    await expect(submitCredential(bindings, ownerId, "TEST_ONLY_MissingKeyCredential_001")).rejects.toMatchObject({ code: "STORE_ENCRYPTION_UNAVAILABLE" });
    const managerId = "adm_store_manager_fixture";
    const owner = await bindings.DB.prepare("SELECT password_hash FROM admins WHERE id=?").bind(ownerId).first<{ password_hash: string }>();
    await bindings.DB.prepare("INSERT INTO admins(id,login_name,display_name,password_hash,active,is_owner) VALUES(?,?,?,?,1,0)")
      .bind(managerId, "store_manager_fixture", "مدیر آزمون فروشگاه", owner!.password_hash).run();
    const managerSession = await createSession(storeEnv, managerId);
    const managerCookie = `ez_session=${managerSession.token}; ez_csrf=${managerSession.csrf}`;

    const secret = "TEST_ONLY_ManagerStoreBearer_001122334455";
    const managerCreate = await jsonRequest("/api/admin/store/submissions", "POST", { credential: secret }, true, managerCookie, managerSession.csrf, storeEnv);
    expect(managerCreate.status).toBe(201);
    const managerSubmission = await managerCreate.json() as { id: string };
    const persisted = await bindings.DB.prepare("SELECT credential_ciphertext,credential_iv,credential_fingerprint,status FROM store_submissions WHERE id=?")
      .bind(managerSubmission.id).first<{ credential_ciphertext: string; credential_iv: string; credential_fingerprint: string; status: string }>();
    expect(persisted?.credential_ciphertext).not.toContain(secret);
    expect(persisted?.credential_iv).toBeTruthy();
    expect(persisted?.status).toBe("pending");
    const selfList = await jsonRequest("/api/admin/store/submissions?admin_id=someone_else", "GET", {}, true, managerCookie, managerSession.csrf, storeEnv);
    const selfData = await selfList.json() as { submissions: Array<{ id: string }>; quota: Array<{ admin_id: string; approved_this_month: number }> };
    expect(selfData.submissions.map((item) => item.id)).toEqual([managerSubmission.id]);
    expect(selfData.quota.map((item) => item.admin_id)).toEqual([managerId]);
    expect(selfData.quota[0]?.approved_this_month).toBe(0);
    const ownProfile = await submitCredential(storeEnv, ownerId, "TEST_ONLY_OwnerStoreBearer_AABBCCDDEEFF");
    const managerCipher = await bindings.DB.prepare("SELECT credential_ciphertext,credential_iv FROM store_submissions WHERE id=?").bind(managerSubmission.id).first<{ credential_ciphertext: string; credential_iv: string }>();
    await bindings.DB.prepare("UPDATE store_submissions SET credential_ciphertext=?,credential_iv=? WHERE id=?").bind(managerCipher!.credential_ciphertext, managerCipher!.credential_iv, ownProfile.id).run();
    await expect(runSubmissionProbe(storeEnv, ownerId, ownProfile.id, vi.fn())).rejects.toMatchObject({ code: "STORE_ENCRYPTION_UNAVAILABLE" });
    const managerProbe = await jsonRequest(`/api/admin/store/submissions/${managerSubmission.id}/probe`, "POST", {}, true, managerCookie, managerSession.csrf, storeEnv);
    expect(managerProbe.status).toBe(403);
    const managerHistory = await jsonRequest(`/api/admin/store/submissions/${managerSubmission.id}/history`, "GET", {}, true, managerCookie, managerSession.csrf, storeEnv);
    expect((await managerHistory.json() as { history: Array<{ event_type: string }> }).history[0]?.event_type).toBe("submitted");
    expect((await jsonRequest("/api/admin/store/submissions", "GET", {}, true, "")).status).toBe(401);
    expect((await jsonRequest("/api/admin/store/submissions", "POST", { credential: "TEST_ONLY_NoCsrf_Credential_123456" }, false)).status).toBe(403);
    const duplicate = await jsonRequest("/api/admin/store/submissions", "POST", { credential: secret }, true, managerCookie, managerSession.csrf, storeEnv);
    expect(duplicate.status).toBe(409);

    const payoutSecret = "4242424242424242";
    const payoutSave = await jsonRequest("/api/admin/store/payout-profile", "POST", { first_name: "آزمون", last_name: "مدیر", card_number: payoutSecret }, true, managerCookie, managerSession.csrf, storeEnv);
    expect(payoutSave.status).toBe(200);
    expect(await payoutSave.text()).not.toContain(payoutSecret);
    const payoutStored = await bindings.DB.prepare("SELECT ciphertext FROM store_payout_profiles WHERE admin_id=?").bind(managerId).first<{ ciphertext: string }>();
    expect(payoutStored?.ciphertext).not.toContain(payoutSecret);
    const managerPayout = await jsonRequest(`/api/admin/store/payout-profile/${managerId}`, "GET", {}, true, managerCookie, managerSession.csrf, storeEnv);
    expect(managerPayout.status).toBe(403);
    const ownerPayout = await jsonRequest(`/api/admin/store/payout-profile/${managerId}`, "GET", {}, true, ownerCookie, ownerCsrf, storeEnv);
    expect(await ownerPayout.json()).toMatchObject({ profile: { card_number: payoutSecret } });
    const ownerPayoutSave = await jsonRequest("/api/admin/store/payout-profile", "POST", { first_name: "مالک", last_name: "آزمون", card_number: "1111222233334444" }, true, ownerCookie, ownerCsrf, storeEnv);
    expect(ownerPayoutSave.status).toBe(200);
    const managerPayoutCipher = await bindings.DB.prepare("SELECT ciphertext,iv FROM store_payout_profiles WHERE admin_id=?").bind(managerId).first<{ ciphertext: string; iv: string }>();
    await bindings.DB.prepare("UPDATE store_payout_profiles SET ciphertext=?,iv=? WHERE admin_id=?").bind(managerPayoutCipher!.ciphertext, managerPayoutCipher!.iv, ownerId).run();
    await expect(getPayoutProfile(storeEnv, ownerId)).rejects.toMatchObject({ code: "STORE_ENCRYPTION_UNAVAILABLE" });

    const mockSuccess = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => new Response(JSON.stringify(init?.method === "GET" ? { inbounds: [{ id: "test-in", name: "test inbound", protocol: "vless", enabled: true }] } : { ok: true }), { status: 200 }));
    const mockFailure = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => new Response(JSON.stringify(init?.method === "GET" ? { inbounds: [{ id: "test-in", name: "test inbound", protocol: "vless", enabled: true }] } : { ok: false }), { status: 200 }));
    const now = new Date().toISOString();
    const seedApproved = async (adminId: string, prefix: string, n: number) => {
      const statements: D1PreparedStatement[] = [];
      for (let index = 0; index < n; index++) statements.push(bindings.DB.prepare("INSERT INTO store_submissions(id,admin_id,credential_ciphertext,credential_iv,credential_fingerprint,status,probe_outcome,submitted_at,approved_at,updated_at) VALUES(?,?, 'fake-ciphertext','fake-iv',?,'approved','success',?,?,?)")
        .bind(`${prefix}_${index}`, adminId, `${prefix}_fingerprint_${index}`, now, now, now));
      await bindings.DB.batch(statements);
    };
    await seedApproved(ownerId, "store_cap_owner", 100);
    const capId = (await submitCredential(storeEnv, ownerId, "TEST_ONLY_QuotaOwnerCredential_001" )).id;
    let finishProbe!: () => void;
    const waitForProbe = new Promise<void>((resolve) => { finishProbe = resolve; });
    let probeStarted!: () => void;
    const started = new Promise<void>((resolve) => { probeStarted = resolve; });
    const heldFetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "GET") return new Response(JSON.stringify({ inbounds: [{ id: "test-in", name: "test inbound", protocol: "vless", enabled: true }] }), { status: 200 });
      probeStarted(); await waitForProbe; return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    const firstProbe = runSubmissionProbe(storeEnv, ownerId, capId, heldFetch);
    await started;
    expect(await runSubmissionProbe(storeEnv, ownerId, capId, heldFetch)).toMatchObject({ status: "pending", outcome: "in_progress" });
    finishProbe();
    await firstProbe;
    const capResult = await runSubmissionProbe(storeEnv, ownerId, capId, mockSuccess);
    expect(capResult).toMatchObject({ status: "pending", outcome: "failed" });
    expect(mockSuccess).toHaveBeenCalledTimes(2);
    const rejectedId = (await submitCredential(storeEnv, ownerId, "TEST_ONLY_RejectedOwnerCredential_002")).id;
    expect((await runSubmissionProbe(storeEnv, ownerId, rejectedId, mockFailure)).status).toBe("rejected");

    await seedApproved(managerId, "store_cap_manager", 99);
    const uncertainId = (await submitCredential(storeEnv, managerId, "TEST_ONLY_ManagerUncertainCredential_005")).id;
    const ambiguous = vi.fn(async () => new Response(JSON.stringify({ inbounds: null }), { status: 200 }));
    expect(await runSubmissionProbe(storeEnv, ownerId, uncertainId, ambiguous)).toMatchObject({ status: "pending", outcome: "uncertain" });
    expect(ambiguous).toHaveBeenCalledTimes(1);
    const uncertainAfterPostId = (await submitCredential(storeEnv, managerId, "TEST_ONLY_ManagerProbePostUncertain_006")).id;
    let probeRequests = 0;
    const uncertainAfterPost = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      probeRequests++;
      return init?.method === "GET"
        ? new Response(JSON.stringify({ inbounds: [{ id: "test-in", name: "test inbound", protocol: "vless", enabled: true }] }), { status: 200 })
        : new Response("not-json", { status: 200 });
    });
    expect(await runSubmissionProbe(storeEnv, ownerId, uncertainAfterPostId, uncertainAfterPost)).toMatchObject({ status: "pending", outcome: "uncertain" });
    expect(await runSubmissionProbe(storeEnv, ownerId, uncertainAfterPostId, uncertainAfterPost)).toMatchObject({ status: "pending", outcome: "uncertain" });
    expect(probeRequests).toBe(2);
    expect(await bindings.DB.prepare("SELECT COUNT(*) AS total FROM store_submissions WHERE admin_id=? AND status='approved' AND strftime('%Y-%m',approved_at)=strftime('%Y-%m','now')")
      .bind(managerId).first<{ total: number }>().then((row) => row?.total)).toBe(99);
    const pendingIds = ["TEST_ONLY_ManagerConcurrentCredential_003", "TEST_ONLY_ManagerConcurrentCredential_004"];
    const submissions = await Promise.all(pendingIds.map((credential) => submitCredential(storeEnv, managerId, credential)));
    const concurrent = await Promise.all(submissions.map((submission) => runSubmissionProbe(storeEnv, ownerId, submission.id, mockSuccess)));
    expect(concurrent.filter((result) => result.status === "approved")).toHaveLength(1);
    expect(await bindings.DB.prepare("SELECT COUNT(*) AS total FROM store_submissions WHERE admin_id=? AND status='approved' AND strftime('%Y-%m',approved_at)=strftime('%Y-%m','now')")
      .bind(managerId).first<{ total: number }>().then((row) => row?.total)).toBe(100);
  });
});
