import type { Env } from "../types";
import { all, first } from "../db";
import { ApiError, newId } from "../utils";

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const MAX_MONTHLY_APPROVALS = 100;
const LEASE_MS = 20_000;
const SUPPORTED_PROTOCOLS = new Set(["vless", "vmess", "trojan", "shadowsocks", "reality"]);

function keyBytes(value: string | undefined, keyName: string): Uint8Array {
  if (!value) throw new ApiError(503, "STORE_ENCRYPTION_UNAVAILABLE", `${keyName} تنظیم نشده است؛ ذخیره‌سازی امن غیرفعال است.`);
  let bytes: Uint8Array;
  try { bytes = Uint8Array.from(atob(value.replace(/-/g, "+").replace(/_/g, "/")), (char) => char.charCodeAt(0)); }
  catch { throw new ApiError(503, "STORE_ENCRYPTION_UNAVAILABLE", `${keyName} باید Base64 معتبر باشد.`); }
  if (bytes.length !== 32) throw new ApiError(503, "STORE_ENCRYPTION_UNAVAILABLE", `${keyName} باید دقیقاً ۳۲ بایت رمزگشایی شود.`);
  return bytes;
}

function aad(purpose: "store-credential" | "store-payout" | "store-subscription", recordId: string, adminId: string): Uint8Array {
  return encoder.encode(`ezpacket:${purpose}:v1:${recordId}:${adminId}`);
}
function source(bytes: Uint8Array): ArrayBuffer { return bytes.slice().buffer as ArrayBuffer; }
async function encrypt(value: string, key: string | undefined, keyName: string, context: Uint8Array): Promise<{ ciphertext: string; iv: string }> {
  const cryptoKey = await crypto.subtle.importKey("raw", keyBytes(key, keyName).buffer as ArrayBuffer, "AES-GCM", false, ["encrypt"]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv: source(iv), additionalData: source(context) }, cryptoKey, encoder.encode(value));
  return { ciphertext: btoa(String.fromCharCode(...new Uint8Array(ciphertext))), iv: btoa(String.fromCharCode(...iv)) };
}
async function decrypt(ciphertext: string, iv: string, key: string | undefined, keyName: string, context: Uint8Array): Promise<string> {
  try {
    const cryptoKey = await crypto.subtle.importKey("raw", keyBytes(key, keyName).buffer as ArrayBuffer, "AES-GCM", false, ["decrypt"]);
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: source(Uint8Array.from(atob(iv), (char) => char.charCodeAt(0))), additionalData: source(context) }, cryptoKey, source(Uint8Array.from(atob(ciphertext), (char) => char.charCodeAt(0))));
    return decoder.decode(plain);
  } catch { throw new ApiError(503, "STORE_ENCRYPTION_UNAVAILABLE", "رمزگشایی امن اطلاعات انجام نشد."); }
}

export async function credentialFingerprint(token: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(token));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
export type StoreProbeResult = { outcome: "success" | "failed" | "uncertain"; message: string; postAttempted?: boolean };
export type StoreFetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
type Inbound = { id: string; name: string; protocol: string; enabled: boolean };
type Row = Record<string, unknown>;

export type ProvisionConfig = { inbound_ids: string[]; username: string; protocol: string; traffic_limit_gb: number; expire_days: number; concurrent_connections: number; speed_limit_mbps: number };
type ProvisionResult = { id: string; status: "created" | "updated" | "failed" | "uncertain"; message: string };

function validInboundRows(body: unknown): Inbound[] {
  if (!body || typeof body !== "object" || !Array.isArray((body as { inbounds?: unknown }).inbounds)) throw new ApiError(502, "STORE_MALFORMED_RESPONSE", "پاسخ inboundهای سرویس مقصد معتبر نیست.");
  const rows = (body as { inbounds: unknown[] }).inbounds;
  if (rows.some((row) => !row || typeof row !== "object" || typeof (row as Inbound).id !== "string" || typeof (row as Inbound).name !== "string" || typeof (row as Inbound).protocol !== "string" || typeof (row as Inbound).enabled !== "boolean")) throw new ApiError(502, "STORE_MALFORMED_RESPONSE", "ساختار inboundهای سرویس مقصد معتبر نیست.");
  return rows as Inbound[];
}
function supported(row: Inbound): boolean { return row.enabled && SUPPORTED_PROTOCOLS.has(row.protocol.toLowerCase()); }
function provisionPayload(config: ProvisionConfig) {
  if (!config || typeof config !== "object" || typeof config.username !== "string" || typeof config.protocol !== "string") throw new ApiError(400, "INVALID_PROVISION_CONFIG", "تنظیمات سرویس معتبر نیست.");
  const username = config.username.trim();
  if (!/^[A-Za-z0-9_.-]{2,64}$/.test(username) || !SUPPORTED_PROTOCOLS.has(config.protocol.toLowerCase())) throw new ApiError(400, "INVALID_PROVISION_CONFIG", "نام کاربری یا پروتکل معتبر نیست.");
  if (!Array.isArray(config.inbound_ids) || config.inbound_ids.length < 1 || config.inbound_ids.length > 20 || config.inbound_ids.some((id) => typeof id !== "string" || !id || id.length > 128) || new Set(config.inbound_ids).size !== config.inbound_ids.length) throw new ApiError(400, "INVALID_INBOUNDS", "یک یا چند inbound معتبر را صریحاً انتخاب کنید.");
  for (const [value, max] of [[config.traffic_limit_gb, 1_000_000_000], [config.expire_days, 36500], [config.concurrent_connections, 100000], [config.speed_limit_mbps, 100000]] as const) if (!Number.isSafeInteger(value) || value < 0 || value > max) throw new ApiError(400, "INVALID_LIMITS", "یکی از محدودیت‌های سرویس معتبر نیست.");
  return { username, protocol: config.protocol.toLowerCase(), inbound_ids: config.inbound_ids, traffic_limit_gb: config.traffic_limit_gb, expire_days: config.expire_days, concurrent_connections: config.concurrent_connections, speed_limit_mbps: config.speed_limit_mbps };
}
async function storeRequest(env: Env, token: string, path: string, method: string, body?: unknown, fetcher: StoreFetch = fetch): Promise<{ response: Response; parsed?: Record<string, unknown> }> {
  const url = new URL(path, baseUrl(env));
  const init: RequestInit = { method, headers: { authorization: `Bearer ${token}`, accept: "application/json", ...(body ? { "content-type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(8_000), redirect: "error" };
  let response: Response;
  try { response = await fetcher(url, init); } catch { throw new ApiError(502, "STORE_OUTCOME_UNCERTAIN", "نتیجهٔ درخواست نامشخص است؛ پیش از اقدام دوباره وضعیت سرویس را دستی بررسی کنید."); }
  if (!response.ok) {
    const status = response.status;
    throw new ApiError(status === 401 ? 401 : status === 403 ? 403 : status === 404 ? 404 : status === 409 ? 409 : status === 400 ? 400 : status >= 500 ? 502 : 502, status >= 500 ? "STORE_OUTCOME_UNCERTAIN" : "STORE_REQUEST_FAILED", status >= 500 ? "پاسخ سرویس مقصد نامشخص است؛ درخواست ایجاد را تکرار نکنید و دستی بررسی کنید." : `سرویس مقصد درخواست را با وضعیت ${status} نپذیرفت.`);
  }
  try { const parsed: unknown = await response.json(); if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error(); return { response, parsed: parsed as Record<string, unknown> }; }
  catch { throw new ApiError(502, "STORE_MALFORMED_RESPONSE", "پاسخ سرویس مقصد قابل تشخیص نیست؛ نتیجه را دستی بررسی کنید."); }
}

async function submissionCredential(env: Env, id: string) {
  const row = await first<{ admin_id: string; status: string; credential_ciphertext: string; credential_iv: string }>(env.DB, "SELECT admin_id,status,credential_ciphertext,credential_iv FROM store_submissions WHERE id=?", id);
  if (!row) throw new ApiError(404, "STORE_SUBMISSION_NOT_FOUND", "درخواست پیدا نشد.");
  if (row.status !== "approved") throw new ApiError(409, "STORE_NOT_APPROVED", "فقط درخواست تأییدشده قابل اعمال است.");
  const credential = await decrypt(row.credential_ciphertext, row.credential_iv, env.STORE_CREDENTIAL_ENCRYPTION_KEY, "STORE_CREDENTIAL_ENCRYPTION_KEY", aad("store-credential", id, row.admin_id));
  return { ...row, credential };
}
export async function listSubmissionInbounds(env: Env, id: string, fetcher: StoreFetch = fetch) {
  const sub = await submissionCredential(env, id);
  const result = await storeRequest(env, sub.credential, "/api/store/v1/inbounds", "GET", undefined, fetcher);
  return { inbounds: validInboundRows(result.parsed).filter(supported).map(({ id: inboundId, name, protocol }) => ({ id: inboundId, name, protocol: protocol.toLowerCase(), enabled: true })) };
}
export async function applySubmission(env: Env, actorId: string, id: string, rawConfig: ProvisionConfig, fetcher: StoreFetch = fetch): Promise<ProvisionResult> {
  const config = provisionPayload(rawConfig);
  const sub = await submissionCredential(env, id);
  const available = validInboundRows((await storeRequest(env, sub.credential, "/api/store/v1/inbounds", "GET", undefined, fetcher)).parsed);
  if (config.inbound_ids.some((iid) => !available.some((row) => row.id === iid && supported(row)))) throw new ApiError(400, "INVALID_INBOUNDS", "هر inbound انتخاب‌شده باید برای همین اعتبارنامه فعال و پشتیبانی‌شده باشد.");
  if (config.inbound_ids.some((iid) => available.find((row) => row.id === iid)?.protocol.toLowerCase() !== config.protocol)) throw new ApiError(400, "INVALID_INBOUND_PROTOCOL", "پروتکل باید با پروتکل تمام inboundهای انتخاب‌شده یکسان باشد.");
  const prior = await first<{ user_id: string; subscription_id: string; status: string; settings_json: string }>(env.DB, "SELECT user_id,subscription_id,status,settings_json FROM store_provisioning WHERE submission_id=?", id);
  if (prior?.status === "uncertain" || (prior && prior.status !== "failed" && !prior.user_id)) throw new ApiError(409, "STORE_OUTCOME_UNCERTAIN", "وضعیت سرویس قبلی نامشخص است؛ مقصد را دستی تطبیق دهید و از ایجاد دوباره خودداری کنید.");
  const payload = { ...config, inbound_id: config.inbound_ids[0], ...(config.inbound_ids.length > 1 ? { inbound_ids: config.inbound_ids } : {}) };
  let userId: string; let subscriptionId: string; let status: "created" | "updated";
  if (!prior || (prior.status === "failed" && !prior.user_id)) {
    const now = new Date().toISOString();
    const claim = await env.DB.prepare("INSERT INTO store_provisioning_create_claims(submission_id,state,created_at,updated_at) VALUES(?,'in_progress',?,?) ON CONFLICT(submission_id) DO UPDATE SET state='in_progress',updated_at=excluded.updated_at WHERE store_provisioning_create_claims.state='retryable'").bind(id, now, now).run();
    if ((claim.meta?.changes ?? 0) !== 1) throw new ApiError(409, "STORE_CREATE_IN_PROGRESS", "ایجاد این سرویس در حال اجراست یا نتیجهٔ قبلی نیازمند تطبیق دستی است؛ ایجاد دیگری ارسال نشد.");
    let created: Record<string, unknown>;
    try { created = (await storeRequest(env, sub.credential, "/api/store/v1/users", "POST", payload, fetcher)).parsed!; }
    catch (error) {
      const uncertain = error instanceof ApiError && ["STORE_OUTCOME_UNCERTAIN", "STORE_MALFORMED_RESPONSE"].includes(error.code);
      await env.DB.prepare("UPDATE store_provisioning_create_claims SET state=?,updated_at=? WHERE submission_id=? AND state='in_progress'").bind(uncertain ? "uncertain" : "retryable", new Date().toISOString(), id).run();
      await recordProvision(env, id, actorId, uncertain ? "uncertain" : "failed", null, null, config, null, uncertain ? "نتیجهٔ ایجاد نامشخص است؛ بررسی دستی لازم است." : "ایجاد سرویس ناموفق بود.");
      throw error;
    }
    if (typeof created.user_id !== "string" || !created.user_id || typeof created.subscription_id !== "string" || !created.subscription_id || typeof created.subscription_url !== "string") { await env.DB.prepare("UPDATE store_provisioning_create_claims SET state='uncertain',updated_at=? WHERE submission_id=? AND state='in_progress'").bind(new Date().toISOString(), id).run(); await recordProvision(env, id, actorId, "uncertain", null, null, config, null, "پاسخ ایجاد ناقص است؛ بررسی دستی لازم است."); throw new ApiError(502, "STORE_MALFORMED_RESPONSE", "پاسخ ایجاد ناقص است؛ از ایجاد دوباره خودداری کنید و دستی بررسی کنید."); }
    let link: URL;
    try {
      const base = baseUrl(env); link = new URL(created.subscription_url, base);
      if (link.origin !== base.origin || !/^\/link\/[A-Za-z0-9_-]+$/.test(link.pathname) || link.search || link.hash) throw new Error("invalid link");
    } catch {
      await env.DB.prepare("UPDATE store_provisioning_create_claims SET state='uncertain',updated_at=? WHERE submission_id=? AND state='in_progress'").bind(new Date().toISOString(), id).run();
      await recordProvision(env, id, actorId, "uncertain", created.user_id, created.subscription_id, config, null, "کاربر مقصد ایجاد شد اما پیوند پاسخ معتبر نبود؛ پیش از اقدام دوباره بررسی دستی لازم است.");
      throw new ApiError(502, "STORE_MALFORMED_RESPONSE", "کاربر مقصد ایجاد شد اما پیوند معتبر نبود؛ از ایجاد دوباره خودداری کنید و دستی بررسی کنید.");
    }
    userId = created.user_id; subscriptionId = created.subscription_id; status = "created";
    const sealed = await encrypt(link.toString(), env.STORE_CREDENTIAL_ENCRYPTION_KEY, "STORE_CREDENTIAL_ENCRYPTION_KEY", aad("store-subscription", id, sub.admin_id));
    await upsertProvision(env, id, sub.admin_id, actorId, status, userId, subscriptionId, sealed, config, "سرویس ایجاد شد.", true);
  } else {
    const current = (await storeRequest(env, sub.credential, `/api/store/v1/users/${encodeURIComponent(prior.user_id)}`, "GET", undefined, fetcher)).parsed!;
    if (current.user_id !== prior.user_id || current.subscription_id !== prior.subscription_id) throw new ApiError(409, "STORE_IDENTITY_MISMATCH", "هویت سرویس مقصد با رکورد محلی تطبیق ندارد.");
    let patched: Record<string, unknown>;
    try { patched = (await storeRequest(env, sub.credential, `/api/store/v1/users/${encodeURIComponent(prior.user_id)}`, "PATCH", payload, fetcher)).parsed!; }
    catch (error) {
      if (error instanceof ApiError && ["STORE_OUTCOME_UNCERTAIN", "STORE_MALFORMED_RESPONSE"].includes(error.code)) await recordProvision(env, id, actorId, "uncertain", prior.user_id, prior.subscription_id, config, null, "نتیجهٔ ویرایش سرویس نامشخص است؛ بررسی دستی لازم است.");
      throw error;
    }
    if (patched.user_id !== prior.user_id) throw new ApiError(502, "STORE_MALFORMED_RESPONSE", "پاسخ ویرایش سرویس معتبر نیست.");
    userId = prior.user_id; subscriptionId = prior.subscription_id; status = "updated";
    await upsertProvision(env, id, sub.admin_id, actorId, status, userId, subscriptionId, null, config, "تنظیمات سرویس به‌روزرسانی شد.");
  }
  return { id, status, message: status === "created" ? "سرویس ایجاد شد." : "سرویس به‌روزرسانی شد." };
}
async function recordProvision(env: Env, id: string, actorId: string, status: string, userId: string | null, subscriptionId: string | null, config: ProvisionConfig, sealed: { ciphertext: string; iv: string } | null, note: string) {
  const row = await first<{ admin_id: string }>(env.DB, "SELECT admin_id FROM store_submissions WHERE id=?", id);
  if (row) await upsertProvision(env, id, row.admin_id, actorId, status, userId, subscriptionId, sealed, config, note);
}
async function upsertProvision(env: Env, id: string, adminId: string, actorId: string, status: string, userId: string | null, subscriptionId: string | null, sealed: { ciphertext: string; iv: string } | null, config: ProvisionConfig, note: string, completeCreate = false) {
  const now = new Date().toISOString(); const settings = JSON.stringify(config);
  const old = await first<{ status: string }>(env.DB, "SELECT status FROM store_provisioning WHERE submission_id=?", id);
  const statements = [
    env.DB.prepare("INSERT INTO store_provisioning(submission_id,admin_id,user_id,subscription_id,subscription_ciphertext,subscription_iv,settings_json,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(submission_id) DO UPDATE SET user_id=COALESCE(excluded.user_id,store_provisioning.user_id),subscription_id=COALESCE(excluded.subscription_id,store_provisioning.subscription_id),subscription_ciphertext=COALESCE(excluded.subscription_ciphertext,store_provisioning.subscription_ciphertext),subscription_iv=COALESCE(excluded.subscription_iv,store_provisioning.subscription_iv),settings_json=excluded.settings_json,status=excluded.status,updated_at=excluded.updated_at").bind(id, adminId, userId, subscriptionId, sealed?.ciphertext ?? null, sealed?.iv ?? null, settings, status, now, now),
    env.DB.prepare("INSERT INTO store_provisioning_history(id,submission_id,actor_admin_id,from_status,to_status,event_type,note,created_at) VALUES(?,?,?,?,?,?,?,?)").bind(newId("sph_"), id, actorId, old?.status ?? null, status, `service.${status}`, note, now),
  ];
  if (completeCreate) statements.push(env.DB.prepare("UPDATE store_provisioning_create_claims SET state='complete',updated_at=? WHERE submission_id=? AND state='in_progress'").bind(now, id));
  await env.DB.batch(statements);
}
export async function getProvisioningDetail(env: Env, id: string, adminId: string, owner: boolean) {
  const submission = await first<{ admin_id: string }>(env.DB, "SELECT admin_id FROM store_submissions WHERE id=?", id);
  if (!submission || (!owner && submission.admin_id !== adminId)) throw new ApiError(404, "STORE_SUBMISSION_NOT_FOUND", "درخواست پیدا نشد.");
  const row = await first<Row>(env.DB, "SELECT p.submission_id,p.admin_id,p.user_id,p.subscription_id,p.subscription_ciphertext,p.subscription_iv,p.settings_json,p.status,p.created_at,p.updated_at FROM store_provisioning p WHERE p.submission_id=?", id);
  if (!row) return { service: null, history: [] };
  const history = await all<Row>(env.DB, "SELECT id,from_status,to_status,event_type,note,created_at FROM store_provisioning_history WHERE submission_id=? ORDER BY created_at,id", id);
  return { service: { ...row, subscription_ciphertext: undefined, subscription_iv: undefined, settings: JSON.parse(String(row.settings_json)), subscription_url: row.subscription_ciphertext ? await decrypt(String(row.subscription_ciphertext), String(row.subscription_iv), env.STORE_CREDENTIAL_ENCRYPTION_KEY, "STORE_CREDENTIAL_ENCRYPTION_KEY", aad("store-subscription", id, String(row.admin_id))) : null }, history };
}

function baseUrl(env: Env): URL {
  if (!env.STORE_API_BASE_URL || !env.STORE_API_ALLOWED_HOSTS) throw new ApiError(503, "STORE_API_DISABLED", "اتصال آزمون فروشگاه غیرفعال است؛ URL و فهرست میزبان‌های مجاز لازم‌اند.");
  let url: URL;
  try { url = new URL(env.STORE_API_BASE_URL); } catch { throw new ApiError(503, "STORE_API_DISABLED", "نشانی سرویس فروشگاه معتبر نیست."); }
  const hosts = env.STORE_API_ALLOWED_HOSTS.split(",").map((host) => host.trim().toLowerCase()).filter(Boolean);
  const hostname = url.hostname.toLowerCase();
  const ipLiteral = /^\[|\]$/.test(hostname) || /^(?:\d{1,3}\.){3}\d{1,3}$/.test(hostname) || hostname.includes(":");
  const privateSuffix = [".localhost", ".local", ".internal", ".private", ".lan", ".home", ".home.arpa", ".corp", ".intranet"];
  const badAllowlist = hosts.some((host) => host !== host.toLowerCase() || host.includes("*") || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal") || host.endsWith(".private") || host.endsWith(".lan") || host.endsWith(".home") || host.endsWith(".home.arpa") || host.endsWith(".corp") || host.endsWith(".intranet") || /^(?:\d{1,3}\.){3}\d{1,3}$/.test(host) || host.startsWith("["));
  if (url.protocol !== "https:" || url.port !== "" || url.username || url.password || url.search || url.hash || ipLiteral || hostname === "localhost" || privateSuffix.some((suffix) => hostname.endsWith(suffix)) || hostname.split(".").length < 2 && hostname !== "store-mock.invalid" || badAllowlist || !hosts.includes(hostname)) {
    throw new ApiError(503, "STORE_API_DISABLED", "تنظیم URL یا میزبان مجاز سرویس فروشگاه معتبر نیست.");
  }
  return url;
}
export function storeProbeConfigured(env: Env): boolean {
  try { baseUrl(env); return true; } catch { return false; }
}
function failed(message: string): StoreProbeResult { return { outcome: "failed", message }; }
function uncertain(message: string, postAttempted = false): StoreProbeResult { return { outcome: "uncertain", message, ...(postAttempted ? { postAttempted: true } : {}) }; }

export async function probeCredential(env: Env, token: string, fetcher: StoreFetch = fetch): Promise<StoreProbeResult> {
  let base: URL;
  try { base = baseUrl(env); } catch (error) {
    if (error instanceof ApiError && error.code === "STORE_API_DISABLED") return uncertain(error.message);
    throw error;
  }
  let response: Response;
  try { response = await fetcher(new URL("/api/store/v1/inbounds", base), { method: "GET", headers: { authorization: `Bearer ${token}`, accept: "application/json" }, signal: AbortSignal.timeout(8_000), redirect: "error" }); }
  catch { return uncertain("نتیجهٔ خواندن inboundها نامشخص ماند؛ آزمون خودکار تکرار نمی‌شود."); }
  if (!response.ok) return response.status === 401 ? failed("اعتبارنامه پذیرفته نشد.") : response.status === 403 ? failed("scope inbounds:read لازم است.") : response.status >= 500 ? uncertain(`خواندن inboundها با وضعیت ${response.status} نامشخص ماند.`) : failed(`خواندن inboundها با وضعیت ${response.status} ناموفق بود.`);
  let payload: unknown;
  try { payload = await response.json(); } catch { return uncertain("پاسخ inboundها قابل تشخیص نبود."); }
  let selected: Inbound | undefined;
  try {
    const rows = validInboundRows(payload);
    if (new Set(rows.map((row) => row.id)).size !== rows.length) return uncertain("شناسهٔ inbound تکراری بود.");
    selected = rows.find(supported);
  } catch { return uncertain("ساختار inboundها معتبر نبود."); }
  if (!selected) return uncertain("inbound فعال و پشتیبانی‌شده‌ای برای آزمون users:probe وجود ندارد.");
  const username = `store_probe_${[...crypto.getRandomValues(new Uint8Array(12))].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
  let probeResponse: Response;
  try {
    probeResponse = await fetcher(new URL("/api/store/v1/users/probe", base), { method: "POST", headers: { authorization: `Bearer ${token}`, accept: "application/json", "content-type": "application/json" }, body: JSON.stringify({ username, inbound_id: selected.id, protocol: selected.protocol.toLowerCase(), traffic_limit_gb: 0, expire_days: 0, concurrent_connections: 0, speed_limit_mbps: 0 }), signal: AbortSignal.timeout(8_000), redirect: "error" });
  } catch { return uncertain("نتیجهٔ users:probe نامشخص است؛ آزمون خودکار تکرار نمی‌شود و بررسی دستی لازم است.", true); }
  if (!probeResponse.ok) return probeResponse.status === 401 ? failed("اعتبارنامه پذیرفته نشد.") : probeResponse.status === 403 ? failed("scope users:probe لازم است.") : probeResponse.status >= 500 ? uncertain(`users:probe با وضعیت ${probeResponse.status} نامشخص ماند؛ بررسی دستی لازم است.`, true) : failed(`users:probe با وضعیت ${probeResponse.status} ناموفق بود.`);
  try {
    const result: unknown = await probeResponse.json();
    if (result && typeof result === "object" && !Array.isArray(result)) {
      if ((result as { ok?: unknown }).ok === true) return { outcome: "success", message: "اعتبارنامه و scopeهای inbounds:read و users:probe تأیید شد؛ کاربر موقت ایجاد و پاک‌سازی شد." };
      if ((result as { ok?: unknown }).ok === false) return failed("سرویس مقصد درخواست users:probe را رد کرد.");
    }
  } catch { /* An unreadable success response leaves cleanup outcome uncertain. */ }
  return uncertain("پاسخ users:probe معتبر نبود؛ نتیجهٔ پاک‌سازی باید دستی بررسی شود.", true);
}

export async function submitCredential(env: Env, adminId: string, credential: unknown): Promise<{ id: string; status: "pending" }> {
  if (typeof credential !== "string" || credential.length < 16 || credential.length > 4096 || /\s/.test(credential)) throw new ApiError(400, "INVALID_STORE_CREDENTIAL", "اعتبارنامهٔ فروشگاه معتبر نیست.");
  const id = newId("store_");
  const sealed = await encrypt(credential, env.STORE_CREDENTIAL_ENCRYPTION_KEY, "STORE_CREDENTIAL_ENCRYPTION_KEY", aad("store-credential", id, adminId));
  const fingerprint = await credentialFingerprint(credential);
  const now = new Date().toISOString();
  try {
    await env.DB.batch([
      env.DB.prepare("INSERT INTO store_submissions(id,admin_id,credential_ciphertext,credential_iv,credential_fingerprint,status,submitted_at,updated_at) VALUES(?,?,?,?,?,'pending',?,?)").bind(id, adminId, sealed.ciphertext, sealed.iv, fingerprint, now, now),
      env.DB.prepare("INSERT INTO store_submission_history(id,submission_id,actor_admin_id,from_status,to_status,event_type,created_at) VALUES(?,?,?,NULL,'pending','submitted',?)").bind(newId("ssh_"), id, adminId, now),
    ]);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/UNIQUE constraint failed:\s*store_submissions\.credential_fingerprint|idx_store_submissions_fingerprint/i.test(message)) throw new ApiError(409, "STORE_CREDENTIAL_DUPLICATE", "این اعتبارنامه قبلاً ثبت شده است.");
    throw error;
  }
  return { id, status: "pending" };
}

export async function runSubmissionProbe(env: Env, actorId: string, submissionId: string, fetcher: StoreFetch = fetch): Promise<{ status: string; outcome: string; message: string }> {
  const row = await first<{ admin_id: string; credential_ciphertext: string; credential_iv: string; status: string; probe_post_uncertain: number }>(env.DB, "SELECT admin_id,credential_ciphertext,credential_iv,status,probe_post_uncertain FROM store_submissions WHERE id=?", submissionId);
  if (!row) throw new ApiError(404, "STORE_SUBMISSION_NOT_FOUND", "درخواست پیدا نشد.");
  if (row.status !== "pending") return { status: row.status, outcome: "final", message: "درخواست نهایی شده و دوباره آزمون نمی‌شود." };
  if (row.probe_post_uncertain === 1) return { status: "pending", outcome: "uncertain", message: "درخواست users:probe قبلی نتیجهٔ قطعی نداشت؛ برای جلوگیری از ایجاد دوباره، آزمون خودکار تکرار نمی‌شود و بررسی دستی لازم است." };
  const leaseId = newId("lease_");
  const nowMs = Date.now();
  const leaseUntil = new Date(nowMs + LEASE_MS).toISOString();
  const claimed = await env.DB.prepare("UPDATE store_submissions SET probe_lease_until=? WHERE id=? AND status='pending' AND (probe_lease_until IS NULL OR probe_lease_until < ?)").bind(leaseUntil, submissionId, new Date(nowMs).toISOString()).run();
  if ((claimed.meta?.changes ?? 0) !== 1) return { status: "pending", outcome: "in_progress", message: "آزمون این درخواست در حال اجراست؛ نتیجهٔ نامشخص را دوباره ارسال نکنید." };
  try {
    const credential = await decrypt(row.credential_ciphertext, row.credential_iv, env.STORE_CREDENTIAL_ENCRYPTION_KEY, "STORE_CREDENTIAL_ENCRYPTION_KEY", aad("store-credential", submissionId, row.admin_id));
    const result = await probeCredential(env, credential, fetcher);
    const now = new Date().toISOString();
    const nextStatus = result.outcome === "success" ? "approved" : result.outcome === "failed" ? "rejected" : "pending";
    if (nextStatus === "approved") {
      const approved = await env.DB.batch([
        env.DB.prepare(`UPDATE store_submissions SET status='approved',probe_outcome='success',probe_message=?,approved_at=?,updated_at=?,probe_lease_until=NULL
          WHERE id=? AND status='pending' AND probe_lease_until=? AND (SELECT COUNT(*) FROM store_submissions s WHERE s.admin_id=store_submissions.admin_id AND s.status='approved' AND strftime('%Y-%m',s.approved_at)=strftime('%Y-%m',?)) < ?`).bind(result.message, now, now, submissionId, leaseUntil, now, MAX_MONTHLY_APPROVALS),
        env.DB.prepare("INSERT INTO store_submission_history(id,submission_id,actor_admin_id,from_status,to_status,event_type,note,created_at) SELECT ?,?,?,'pending','approved','probe.success',?,? WHERE EXISTS(SELECT 1 FROM store_submissions WHERE id=? AND status='approved' AND approved_at=? AND probe_message=? AND probe_lease_until IS NULL)").bind(newId("ssh_"), submissionId, actorId, result.message, now, submissionId, now, result.message),
      ]);
      const updated = approved[0];
      if ((updated?.meta?.changes ?? 0) === 1) {
        return { status: "approved", outcome: "success", message: result.message };
      }
      const state = await first<{ status: string; count: number }>(env.DB, "SELECT s.status,(SELECT COUNT(*) FROM store_submissions x WHERE x.admin_id=s.admin_id AND x.status='approved' AND strftime('%Y-%m',x.approved_at)=strftime('%Y-%m',?)) AS count FROM store_submissions s WHERE s.id=?", now, submissionId);
      if (state?.status !== "pending") return { status: state?.status ?? "pending", outcome: "final", message: "درخواست در همین حال نهایی شد." };
      if ((state?.count ?? 0) >= MAX_MONTHLY_APPROVALS) {
        await env.DB.batch([
          env.DB.prepare("UPDATE store_submissions SET probe_outcome='failed',probe_message=?,updated_at=?,probe_lease_until=NULL WHERE id=? AND status='pending' AND probe_lease_until=?").bind("سقف ماهانهٔ تأیید تکمیل است.", now, submissionId, leaseUntil),
          env.DB.prepare("INSERT INTO store_submission_history(id,submission_id,actor_admin_id,from_status,to_status,event_type,note,created_at) SELECT ?,?,?,'pending','pending','quota_full','Monthly approval limit reached',? WHERE EXISTS(SELECT 1 FROM store_submissions WHERE id=? AND status='pending' AND probe_outcome='failed' AND probe_message=? AND updated_at=? AND probe_lease_until IS NULL)").bind(newId("ssh_"), submissionId, actorId, now, submissionId, "سقف ماهانهٔ تأیید تکمیل است.", now),
        ]);
        return { status: "pending", outcome: "failed", message: "سقف ۱۰۰ اعتبارنامهٔ تأییدشده در ماه تکمیل شده است." };
      }
      return { status: "pending", outcome: "in_progress", message: "وضعیت درخواست تغییر کرد؛ آزمون دوباره ارسال نشد." };
    }
    await env.DB.batch([
      env.DB.prepare("UPDATE store_submissions SET probe_outcome=?,probe_message=?,probe_post_uncertain=CASE WHEN ?=1 THEN 1 ELSE probe_post_uncertain END,status=CASE WHEN ?='failed' THEN 'rejected' ELSE status END,updated_at=?,probe_lease_until=NULL WHERE id=? AND status='pending' AND probe_lease_until=?").bind(result.outcome, result.message, result.postAttempted ? 1 : 0, result.outcome, now, submissionId, leaseUntil),
      env.DB.prepare("INSERT INTO store_submission_history(id,submission_id,actor_admin_id,from_status,to_status,event_type,note,created_at) SELECT ?,?,?,'pending',CASE WHEN ?='failed' THEN 'rejected' ELSE 'pending' END,?,?,? WHERE EXISTS(SELECT 1 FROM store_submissions WHERE id=? AND status=CASE WHEN ?='failed' THEN 'rejected' ELSE 'pending' END AND updated_at=? AND probe_message=? AND probe_lease_until IS NULL AND probe_outcome=?)").bind(newId("ssh_"), submissionId, actorId, result.outcome, `probe.${result.outcome}`, result.message, now, submissionId, result.outcome, now, result.message, result.outcome),
    ]);
    const saved = await first<{ status: string }>(env.DB, "SELECT status FROM store_submissions WHERE id=?", submissionId);
    return { status: saved?.status ?? "pending", outcome: result.outcome, message: result.message };
  } finally {
    await env.DB.prepare("UPDATE store_submissions SET probe_lease_until=NULL WHERE id=? AND probe_lease_until=?").bind(submissionId, leaseUntil).run();
  }
}

export async function savePayoutProfile(env: Env, adminId: string, firstName: unknown, lastName: unknown, cardNumber: unknown): Promise<void> {
  const first = typeof firstName === "string" ? firstName.trim() : "";
  const last = typeof lastName === "string" ? lastName.trim() : "";
  const card = typeof cardNumber === "string" ? cardNumber.replace(/[ -]/g, "") : "";
  if (!first || first.length > 80 || !last || last.length > 80 || !/^\d{16}$/.test(card)) throw new ApiError(400, "INVALID_PAYOUT_PROFILE", "نام و نام خانوادگی و شماره کارت ۱۶ رقمی معتبر وارد کنید.");
  const sealed = await encrypt(JSON.stringify({ first_name: first, last_name: last, card_number: card }), env.STORE_PAYOUT_ENCRYPTION_KEY, "STORE_PAYOUT_ENCRYPTION_KEY", aad("store-payout", adminId, adminId));
  await env.DB.prepare("INSERT INTO store_payout_profiles(admin_id,ciphertext,iv,updated_at) VALUES(?,?,?,?) ON CONFLICT(admin_id) DO UPDATE SET ciphertext=excluded.ciphertext,iv=excluded.iv,updated_at=excluded.updated_at").bind(adminId, sealed.ciphertext, sealed.iv, new Date().toISOString()).run();
}
export async function getPayoutProfile(env: Env, adminId: string): Promise<{ first_name: string; last_name: string; card_number: string } | null> {
  const row = await first<{ ciphertext: string; iv: string }>(env.DB, "SELECT ciphertext,iv FROM store_payout_profiles WHERE admin_id=?", adminId);
  if (!row) return null;
  return JSON.parse(await decrypt(row.ciphertext, row.iv, env.STORE_PAYOUT_ENCRYPTION_KEY, "STORE_PAYOUT_ENCRYPTION_KEY", aad("store-payout", adminId, adminId))) as { first_name: string; last_name: string; card_number: string };
}
