import { env } from "cloudflare:test";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import type { Env } from "../src/types";
import { sha256Hex } from "../src/security/crypto";
import { ensureTelegramUser } from "../src/services/commerce";
import { passwordHash } from "../src/security/auth";
import initialMigration from "../migrations/0001_initial.sql?raw";
import ultraMigration from "../migrations/0006_ultra_control_plane.sql?raw";
import ultraSettingsMigration from "../migrations/0007_ultra_shared_settings.sql?raw";
import panelMigration from "../migrations/0009_panel_api_tokens.sql?raw";
import salesMigration from "../migrations/0010_panel_token_sales.sql?raw";

const bindings = env as unknown as Env;
const base = "https://ezpacket.test";
const ownerLogin = "panel_owner";
const ownerPassword = "TEST_ONLY_PanelOwnerPass_7c1f!";
const panelKey = "ezpb_" + "A".repeat(43);
let ownerCookie = "";
let ownerCsrf = "";
let instanceRowId = "";
let userId = "";
const encryptionBytes = new Uint8Array(32).fill(7);
const ultraCalls: Array<{ body: Record<string, unknown>; url: string }> = [];
const telegramCalls: Array<{ body: Record<string, unknown>; url: string }> = [];
const ultraResults = new Map<string, Record<string, unknown>>();
const droppedUltraKeys = new Set<string>();
let dropUltraOnce = false;
let telegramMode: "success" | "reject" | "timeout-after-send" = "success";
let telegramDropped = false;

function resetOutbound(): void {
  ultraCalls.length = 0;
  telegramCalls.length = 0;
  ultraResults.clear();
  droppedUltraKeys.clear();
  dropUltraOnce = false;
  telegramMode = "success";
  telegramDropped = false;
}

function request(path: string, init: RequestInit = {}): Promise<Response> {
  return worker.fetch(new Request(`${base}${path}`, init), bindings);
}
function ownerRequest(path: string, method = "GET", body?: unknown): Promise<Response> {
  const headers = new Headers({ cookie: ownerCookie });
  if (method !== "GET") { headers.set("content-type", "application/json"); headers.set("x-csrf-token", ownerCsrf); }
  return request(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
}
function partnerRequest(path: string, method = "GET", body?: unknown, key = panelKey): Promise<Response> {
  const headers = new Headers({ authorization: `Bearer ${key}` });
  if (method !== "GET") headers.set("content-type", "application/json");
  return request(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
}
async function applyMigration(source: string): Promise<void> {
  for (const statement of source.split(";").map((part) => part.trim()).filter(Boolean)) {
    await bindings.DB.prepare(statement).run();
  }
}

beforeAll(async () => {
  await applyMigration(initialMigration.replace("PRAGMA foreign_keys = ON;", ""));
  await applyMigration(ultraMigration);
  await applyMigration(ultraSettingsMigration);
  await applyMigration(panelMigration);
  await applyMigration(salesMigration);
  bindings.ULTRA_API_TOKEN_ENCRYPTION_KEY = btoa(String.fromCharCode(...encryptionBytes));
  bindings.BOT_TOKEN = "test-bot-token";
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
    if (url.endsWith("/api/ultra/v1/users")) {
      ultraCalls.push({ body, url });
      const key = String(body.idempotency_key || "");
      let result = ultraResults.get(key);
      if (!result) {
        result = { user_id: `ultra-${String(body.username)}`, username: body.username, subscription_id: `sub-${String(body.username)}`, subscription_url: `/link/config_${String(body.username)}` };
        ultraResults.set(key, result);
      }
      if (dropUltraOnce && key && !droppedUltraKeys.has(key)) {
        droppedUltraKeys.add(key);
        throw new Error("simulated lost Ultra response after create");
      }
      return new Response(JSON.stringify(result), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (url.includes("api.telegram.org") && url.endsWith("/sendMessage")) {
      telegramCalls.push({ body, url });
      if (telegramMode === "timeout-after-send" && !telegramDropped) {
        telegramDropped = true;
        throw new Error("simulated lost Telegram response after send");
      }
      if (telegramMode === "reject") return new Response(JSON.stringify({ ok: false, error_code: 403, description: "blocked" }), { status: 403, headers: { "content-type": "application/json" } });
      return new Response(JSON.stringify({ ok: true, result: { message_id: telegramCalls.length, chat: { id: Number(body.chat_id), type: "private" }, text: body.text } }), { status: 200, headers: { "content-type": "application/json" } });
    }
    throw new Error(`Unexpected outbound URL: ${url}`);
  });
  const bootstrap = await request("/api/auth/bootstrap", {
    method: "POST",
    headers: { "content-type": "application/json", "x-bootstrap-token": "test-only-bootstrap-token-change-me" },
    body: JSON.stringify({ login_name: ownerLogin, display_name: "مالک تست", telegram_user_id: "987650099", password: ownerPassword }),
  });
  expect(bootstrap.status).toBe(201);
  const owner = await bindings.DB.prepare("SELECT id FROM admins WHERE login_name=?").bind(ownerLogin).first<{ id: string }>();
  if (!owner) throw new Error("مالک آزمون ساخته نشد");
  const login = await request("/api/auth/login", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ login_name: ownerLogin, password: ownerPassword }),
  });
  expect(login.status).toBe(200);
  ownerCsrf = (await login.json() as { csrf_token: string }).csrf_token;
  const session = (login.headers.get("set-cookie") || "").match(/ez_session=([^;,]+)/)?.[1];
  if (!session) throw new Error("نشست مالک ساخته نشد");
  ownerCookie = `ez_session=${session}; ez_csrf=${ownerCsrf}`;

  instanceRowId = "ultra_row_test";
  const ultraToken = "ezpck_" + "C".repeat(43);
  const tokenKey = await crypto.subtle.importKey("raw", encryptionBytes, "AES-GCM", false, ["encrypt"]);
  const tokenIv = new Uint8Array(12).fill(8);
  const tokenCiphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv: tokenIv, additionalData: new TextEncoder().encode(`ezpacket:ultra-token:v1:${instanceRowId}`) }, tokenKey, new TextEncoder().encode(ultraToken));
  await bindings.DB.prepare(`INSERT INTO ultra_instances(id,instance_id,name,origin,token_ciphertext,token_iv,token_digest,token_created_at,status,created_at,updated_at,panel_key_hash)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).bind(instanceRowId, "uzi_test_panel_00000001", "پنل تست", "https://ultra.example",
    btoa(String.fromCharCode(...new Uint8Array(tokenCiphertext))), btoa(String.fromCharCode(...tokenIv)), await sha256Hex(ultraToken), "2026-12-31T00:00:00.000Z", "active", "2026-12-31T00:00:00.000Z", "2026-12-31T00:00:00.000Z", await sha256Hex(panelKey)).run();
  await bindings.DB.prepare("UPDATE ultra_instances SET settings_json=? WHERE id=?").bind(JSON.stringify({ inbound_ids: ["sale-inbound"] }), instanceRowId).run();
  const user = await ensureTelegramUser(bindings, { id: 987654333, first_name: "خریدار", username: "buyer" });
  userId = user.id;
});

afterAll(() => vi.unstubAllGlobals());

async function createConfiguredToken(name: string): Promise<string> {
  const labels = await (await partnerRequest("/api/panel/v1/labels")).json() as { labels: Array<{ id: string }> };
  const created = await partnerRequest("/api/panel/v1/tokens", "POST", { label_id: labels.labels[0]!.id, name });
  expect(created.status).toBe(201);
  const id = (await created.json() as { token_meta: { id: string } }).token_meta.id;
  const applied = await ownerRequest(`/api/admin/api-tokens/${id}/apply`, "POST", {});
  expect(applied.status).toBe(200);
  return id;
}

describe("panel API tokens (Beta)", () => {
  it("requires a valid panel key on partner routes", async () => {
    const denied = await partnerRequest("/api/panel/v1/labels", "GET", undefined, "ezpb_" + "B".repeat(43));
    expect(denied.status).toBe(401);
    const allowed = await partnerRequest("/api/panel/v1/labels");
    expect(allowed.status).toBe(200);
  });

  it("lets the owner define admin labels and the default config profile", async () => {
    const label = await ownerRequest("/api/admin/api-tokens/labels", "POST", { name: "مدیر علی" });
    expect(label.status).toBe(201);
    const profile = await ownerRequest("/api/admin/api-tokens/profile", "PUT", { settings: { protocol: "vless", server: "Beta-1", traffic_limit_gb: 30, expire_days: 30, concurrent_connections: 2, speed_limit_mbps: 50 } });
    expect(profile.status).toBe(200);
    expect((await profile.json() as { version: number }).version).toBe(1);
    const partnerProfile = await partnerRequest("/api/panel/v1/profile");
    expect((await partnerProfile.json() as { settings: Record<string, unknown> }).settings).toMatchObject({ traffic_limit_gb: 30, expire_days: 30 });
  });

  it("creates tokens from Ultra and stores only the digest", async () => {
    const labels = await (await partnerRequest("/api/panel/v1/labels")).json() as { labels: Array<{ id: string; name: string }> };
    const label = labels.labels.find((item) => item.name === "مدیر علی");
    expect(label).toBeTruthy();
    const created = await partnerRequest("/api/panel/v1/tokens", "POST", { label_id: label!.id, name: "api-1" });
    expect(created.status).toBe(201);
    const body = await created.json() as { token: string; token_meta: { id: string; status: string; label_name: string } };
    expect(body.token).toMatch(/^ezpt_[A-Za-z0-9_-]{40,}$/);
    expect(body.token_meta).toMatchObject({ status: "created", label_name: "مدیر علی" });
    const stored = await bindings.DB.prepare("SELECT token_digest FROM panel_api_tokens WHERE id=?").bind(body.token_meta.id).first<{ token_digest: string }>();
    expect(stored?.token_digest).toBe(await sha256Hex(body.token));
    const configured = await partnerRequest(`/api/panel/v1/tokens/${body.token_meta.id}/configure`, "POST", {});
    expect(configured.status).toBe(200);
    const configuredBody = await configured.json() as { token: { status: string; config: Record<string, unknown> } };
    expect(configuredBody.token.status).toBe("configured");
    expect(configuredBody.token.config).toMatchObject({ traffic_limit_gb: 30, speed_limit_mbps: 50 });
  });

  it("auto-configures all created tokens, sells to one user, and counts them", async () => {
    resetOutbound();
    const labels = await (await partnerRequest("/api/panel/v1/labels")).json() as { labels: Array<{ id: string; name: string }> };
    const second = await partnerRequest("/api/panel/v1/tokens", "POST", { label_id: labels.labels[0]!.id, name: "api-2" });
    expect(second.status).toBe(201);
    const auto = await ownerRequest("/api/admin/api-tokens/auto-setup", "POST", {});
    expect(auto.status).toBe(200);
    expect((await auto.json() as { applied: number }).applied).toBeGreaterThanOrEqual(1);

    const listed = await (await ownerRequest("/api/admin/api-tokens")).json() as { tokens: Array<{ id: string; name: string; status: string }> };
    const target = listed.tokens.find((token) => token.name === "api-2");
    expect(target?.status).toBe("configured");
    const sell = await ownerRequest(`/api/admin/api-tokens/${target!.id}/sell`, "POST", { user_id: userId });
    expect(sell.status).toBe(200);
    const saleBody = await sell.json() as { sale: { provision_status: string; delivery_status: string; ultra_user_id: string } };
    expect(saleBody.sale).toMatchObject({ provision_status: "provisioned", delivery_status: "sent" });
    expect(ultraCalls).toHaveLength(1);
    expect(ultraCalls[0]!.body.idempotency_key).toBe(target!.id);
    expect(String(ultraCalls[0]!.body.username)).toMatch(/^beta_/);
    expect(telegramCalls).toHaveLength(1);
    expect(telegramCalls[0]!.body.chat_id).toBe("987654333");
    const deliveredLink = String(telegramCalls[0]!.body.text).split("\n")[1];
    expect(deliveredLink).toMatch(/^https:\/\/ultra\.example\/link\//);
    expect(JSON.stringify(saleBody)).not.toContain(deliveredLink);
    const storedSale = await bindings.DB.prepare("SELECT provision_status,delivery_status,subscription_ciphertext FROM panel_api_token_sales WHERE token_id=?").bind(target!.id)
      .first<{ provision_status: string; delivery_status: string; subscription_ciphertext: string }>();
    expect(storedSale).toMatchObject({ provision_status: "provisioned", delivery_status: "sent" });
    expect(storedSale?.subscription_ciphertext).not.toContain(deliveredLink);
    const ownerList = await ownerRequest("/api/admin/api-tokens");
    expect(await ownerList.text()).not.toContain(deliveredLink);
    const again = await ownerRequest(`/api/admin/api-tokens/${target!.id}/sell`, "POST", { user_id: userId });
    expect(again.status).toBe(409);
    expect(ultraCalls).toHaveLength(1);
    expect(telegramCalls).toHaveLength(1);
    const summary = await (await ownerRequest("/api/admin/api-tokens/summary")).json() as { total: number; counts: Record<string, number>; by_instance: Array<{ id: string; count: number }> };
    expect(summary.total).toBeGreaterThanOrEqual(2);
    expect(summary.counts.sold).toBe(1);
    expect(summary.by_instance.find((row) => row.id === instanceRowId)?.count).toBeGreaterThanOrEqual(2);
  });

  it("keeps the API Token section owner-only", async () => {
    await bindings.DB.prepare("INSERT INTO admins(id,login_name,display_name,password_hash,active,is_owner) VALUES(?,?,?,?,1,0)")
      .bind("adm_plain_test", "plain_admin", "مدیر ساده", await passwordHash("plain_admin_password_123")).run();
    const login = await request("/api/auth/login", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ login_name: "plain_admin", password: "plain_admin_password_123" }),
    });
    expect(login.status).toBe(200);
    const session = (login.headers.get("set-cookie") || "").match(/ez_session=([^;,]+)/)?.[1];
    expect(session).toBeTruthy();
    const forbidden = await request("/api/admin/api-tokens/summary", { headers: { cookie: `ez_session=${session}` } });
    expect(forbidden.status).toBe(403);
  });

  it("does not sell when the selected buyer has no Telegram destination or the bot is not configured", async () => {
    const missingDestination = (await ensureTelegramUser(bindings, { id: 987654336, first_name: "خریدار بدون تلگرام" })).id;
    await bindings.DB.prepare("UPDATE users SET telegram_id='' WHERE id=?").bind(missingDestination).run();
    const noDestinationToken = await createConfiguredToken("api-no-telegram");
    resetOutbound();
    const noDestination = await ownerRequest(`/api/admin/api-tokens/${noDestinationToken}/sell`, "POST", { user_id: missingDestination });
    expect(noDestination.status).toBe(409);
    expect((await noDestination.json() as { error: { code: string } }).error.code).toBe("BUYER_TELEGRAM_REQUIRED");
    expect(ultraCalls).toHaveLength(0);
    await bindings.DB.prepare("UPDATE users SET telegram_id='987654336' WHERE id=?").bind(missingDestination).run();

    const botMissingToken = await createConfiguredToken("api-no-bot");
    const originalBotToken = bindings.BOT_TOKEN;
    bindings.BOT_TOKEN = undefined;
    const noBot = await ownerRequest(`/api/admin/api-tokens/${botMissingToken}/sell`, "POST", { user_id: userId });
    bindings.BOT_TOKEN = originalBotToken;
    expect(noBot.status).toBe(503);
    expect((await bindings.DB.prepare("SELECT status FROM panel_api_tokens WHERE id=?").bind(botMissingToken).first<{ status: string }>())?.status).toBe("configured");
    expect(ultraCalls).toHaveLength(0);
  });

  it("recovers an uncertain Ultra create using the same idempotency key", async () => {
    resetOutbound();
    dropUltraOnce = true;
    const tokenId = await createConfiguredToken("api-ultra-timeout");
    const first = await ownerRequest(`/api/admin/api-tokens/${tokenId}/sell`, "POST", { user_id: userId });
    expect(first.status).toBe(502);
    expect((await bindings.DB.prepare("SELECT provision_status FROM panel_api_token_sales WHERE token_id=?").bind(tokenId).first<{ provision_status: string }>())?.provision_status).toBe("uncertain");
    expect(telegramCalls).toHaveLength(0);

    const retry = await ownerRequest(`/api/admin/api-tokens/${tokenId}/retry-provision`, "POST", {});
    expect(retry.status).toBe(200);
    expect(ultraCalls).toHaveLength(2);
    expect(ultraCalls[0]!.body.idempotency_key).toBe(tokenId);
    expect(ultraCalls[1]!.body.idempotency_key).toBe(tokenId);
    expect(telegramCalls).toHaveLength(1);
    expect((await bindings.DB.prepare("SELECT provision_status,delivery_status FROM panel_api_token_sales WHERE token_id=?").bind(tokenId).first<{ provision_status: string; delivery_status: string }>())?.delivery_status).toBe("sent");
  });

  it("does not resend an ambiguous Telegram delivery and allows retry after a definite rejection", async () => {
    resetOutbound();
    telegramMode = "timeout-after-send";
    const uncertainToken = await createConfiguredToken("api-telegram-uncertain");
    const uncertainSale = await ownerRequest(`/api/admin/api-tokens/${uncertainToken}/sell`, "POST", { user_id: userId });
    expect(uncertainSale.status).toBe(200);
    expect((await bindings.DB.prepare("SELECT delivery_status FROM panel_api_token_sales WHERE token_id=?").bind(uncertainToken).first<{ delivery_status: string }>())?.delivery_status).toBe("uncertain");
    const blockedRetry = await ownerRequest(`/api/admin/api-tokens/${uncertainToken}/retry-delivery`, "POST", {});
    expect(blockedRetry.status).toBe(409);
    expect(telegramCalls).toHaveLength(1);

    resetOutbound();
    telegramMode = "reject";
    const failedToken = await createConfiguredToken("api-telegram-rejected");
    const failedSale = await ownerRequest(`/api/admin/api-tokens/${failedToken}/sell`, "POST", { user_id: userId });
    expect(failedSale.status).toBe(200);
    expect((await bindings.DB.prepare("SELECT delivery_status FROM panel_api_token_sales WHERE token_id=?").bind(failedToken).first<{ delivery_status: string }>())?.delivery_status).toBe("failed");
    telegramMode = "success";
    const deliveryRetry = await ownerRequest(`/api/admin/api-tokens/${failedToken}/retry-delivery`, "POST", {});
    expect(deliveryRetry.status).toBe(200);
    expect((await bindings.DB.prepare("SELECT delivery_status FROM panel_api_token_sales WHERE token_id=?").bind(failedToken).first<{ delivery_status: string }>())?.delivery_status).toBe("sent");
    expect(telegramCalls).toHaveLength(2);
    expect(telegramCalls[0]!.body.text).toBe(telegramCalls[1]!.body.text);
  });

  it("backfills a legacy sold token and resumes its safe provisioning flow", async () => {
    resetOutbound();
    const tokenId = await createConfiguredToken("api-legacy-sold");
    const stamp = "2026-12-30T12:00:00.000Z";
    await bindings.DB.prepare("UPDATE panel_api_tokens SET status='sold',sold_to_user_id=?,sold_at=?,updated_at=? WHERE id=?")
      .bind(userId, stamp, stamp, tokenId).run();
    await applyMigration(salesMigration);
    const backfilled = await bindings.DB.prepare("SELECT provision_status,delivery_status FROM panel_api_token_sales WHERE token_id=?")
      .bind(tokenId).first<{ provision_status: string; delivery_status: string }>();
    expect(backfilled).toEqual({ provision_status: "pending", delivery_status: "not_sent" });

    const originalBotToken = bindings.BOT_TOKEN;
    bindings.BOT_TOKEN = undefined;
    const blocked = await ownerRequest(`/api/admin/api-tokens/${tokenId}/retry-provision`, "POST", {});
    bindings.BOT_TOKEN = originalBotToken;
    expect(blocked.status).toBe(503);
    expect(ultraCalls).toHaveLength(0);
    const resumed = await ownerRequest(`/api/admin/api-tokens/${tokenId}/retry-provision`, "POST", {});
    expect(resumed.status).toBe(200);
    expect((await resumed.json() as { sale: { provision_status: string; delivery_status: string } }).sale)
      .toMatchObject({ provision_status: "provisioned", delivery_status: "sent" });
    expect(ultraCalls).toHaveLength(1);
    expect(telegramCalls).toHaveLength(1);
  });

  it("allows only one concurrent sale of a configured token", async () => {
    resetOutbound();
    const labels = await (await partnerRequest("/api/panel/v1/labels")).json() as { labels: Array<{ id: string }> };
    const created = await partnerRequest("/api/panel/v1/tokens", "POST", { label_id: labels.labels[0]!.id, name: "api-concurrent-sale" });
    expect(created.status).toBe(201);
    const token = (await created.json() as { token_meta: { id: string } }).token_meta;
    await ownerRequest(`/api/admin/api-tokens/${token.id}/apply`, "POST", {});
    const buyerA = (await ensureTelegramUser(bindings, { id: 987654334, first_name: "خریدار اول" })).id;
    const buyerB = (await ensureTelegramUser(bindings, { id: 987654335, first_name: "خریدار دوم" })).id;
    const responses = await Promise.all([
      ownerRequest(`/api/admin/api-tokens/${token.id}/sell`, "POST", { user_id: buyerA }),
      ownerRequest(`/api/admin/api-tokens/${token.id}/sell`, "POST", { user_id: buyerB }),
    ]);
    expect(responses.map((response) => response.status).sort()).toEqual([200, 409]);
    const stored = await bindings.DB.prepare("SELECT status,sold_to_user_id FROM panel_api_tokens WHERE id=?").bind(token.id).first<{ status: string; sold_to_user_id: string }>();
    expect(stored?.status).toBe("sold");
    expect([buyerA, buyerB]).toContain(stored?.sold_to_user_id);
    expect(ultraCalls).toHaveLength(1);
    expect(telegramCalls).toHaveLength(1);
  });
});
