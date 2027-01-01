import type { Env } from "../types";
import { requireAdmin } from "../security/auth";
import { sha256Hex, randomToken } from "../security/crypto";
import { all, first } from "../db";
import { ApiError, json, newId, nowIso, parseObject, readJson, text } from "../utils";
import { writeAudit } from "../services/audit";
import { assertTokenSaleReady, deliverPanelTokenSale, getPanelTokenSaleState, provisionPanelTokenSale } from "../services/panel-token-sale";
import { validateSettings } from "./ultra";

type Row = Record<string, unknown>;
const TOKEN_REF = /^papi_[A-Za-z0-9-]{8,80}$/;
const PANEL_KEY = /^ezpb_[A-Za-z0-9_-]{32,100}$/;

function publicToken(row: Row) {
  return {
    id: row.id, name: row.name, label_id: row.label_id, label_name: row.label_name, status: row.status,
    instance_id: row.instance_id, config: parseObject(String(row.config_json || "{}")),
    config_version: Number(row.config_version || 0), sold_to_user_id: row.sold_to_user_id, sold_at: row.sold_at,
    configured_at: row.configured_at, expires_at: row.expires_at, last_error: row.last_error,
    created_at: row.created_at, updated_at: row.updated_at,
  };
}

async function profile(env: Env): Promise<{ settings: Row; version: number; updated_at: string | null }> {
  const row = await first<Row>(env.DB, "SELECT settings_json,version,updated_at FROM panel_config_profile WHERE id='default'");
  return { settings: parseObject(String(row?.settings_json || "{}")), version: Number(row?.version || 0), updated_at: (row?.updated_at as string | null) ?? null };
}

async function expireStale(env: Env): Promise<void> {
  const stamp = nowIso();
  await env.DB.prepare("UPDATE panel_api_tokens SET status='expired',updated_at=? WHERE status IN ('created','configured') AND expires_at IS NOT NULL AND expires_at < ?").bind(stamp, stamp).run();
}

async function event(env: Env, tokenId: string, name: string, detail: Row, actor: string): Promise<void> {
  await env.DB.prepare("INSERT INTO panel_api_token_events(id,token_id,event,detail_json,actor,created_at) VALUES(?,?,?,?,?,?)")
    .bind(newId("pae_"), tokenId, name, JSON.stringify(detail), actor, nowIso()).run();
}

async function requirePanelKey(request: Request, env: Env): Promise<Row> {
  const header = request.headers.get("authorization") ?? "";
  const raw = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  if (!PANEL_KEY.test(raw)) throw new ApiError(401, "UNAUTHORIZED", "کلید پنل معتبر نیست.");
  const row = await first<Row>(env.DB, "SELECT * FROM ultra_instances WHERE panel_key_hash=? AND status='active'", await sha256Hex(raw));
  if (!row) throw new ApiError(401, "UNAUTHORIZED", "کلید پنل معتبر نیست.");
  return row;
}

async function applyProfile(env: Env, token: Row, actor: string): Promise<Row> {
  const current = await profile(env);
  if (!current.settings || current.version < 1) throw new ApiError(409, "PROFILE_NOT_CONFIGURED", "قالب پیش‌فرض کانفیگ هنوز تنظیم نشده است.");
  const stamp = nowIso();
  await env.DB.prepare("UPDATE panel_api_tokens SET config_json=?,config_version=?,status='configured',configured_at=?,updated_at=? WHERE id=?")
    .bind(JSON.stringify(current.settings), current.version, stamp, stamp, token.id).run();
  await event(env, String(token.id), "configured", { version: current.version }, actor);
  return { ...token, config_json: JSON.stringify(current.settings), config_version: current.version, status: "configured", configured_at: stamp, updated_at: stamp };
}

async function partnerApi(request: Request, env: Env, path: string, method: string): Promise<Response | null> {
  if (!path.startsWith("/api/panel/v1/")) return null;
  const instance = await requirePanelKey(request, env);
  if (path === "/api/panel/v1/labels" && method === "GET") {
    const labels = await all<Row>(env.DB, "SELECT id,name FROM panel_admin_labels WHERE active=1 ORDER BY name");
    return json({ labels });
  }
  if (path === "/api/panel/v1/profile" && method === "GET") return json(await profile(env));
  if (path === "/api/panel/v1/tokens" && method === "GET") {
    await expireStale(env);
    const rows = await all<Row>(env.DB, "SELECT * FROM panel_api_tokens WHERE instance_id=? ORDER BY created_at DESC LIMIT 200", instance.id);
    return json({ tokens: rows.map(publicToken) });
  }
  if (path === "/api/panel/v1/tokens" && method === "POST") {
    const body = await readJson<Row>(request);
    const name = text(body.name, 80);
    if (!name) throw new ApiError(400, "INVALID_NAME", "نام API را وارد کنید.");
    const label = await first<Row>(env.DB, "SELECT id,name FROM panel_admin_labels WHERE id=? AND active=1", text(body.label_id, 80));
    if (!label) throw new ApiError(400, "INVALID_LABEL", "نام مدیر انتخاب‌شده معتبر نیست.");
    const raw = "ezpt_" + randomToken(36);
    const id = newId("papi_");
    const stamp = nowIso();
    await expireStale(env);
    await env.DB.prepare("INSERT INTO panel_api_tokens(id,instance_id,label_id,label_name,name,token_digest,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)")
      .bind(id, instance.id, label.id, label.name, name, await sha256Hex(raw), "created", stamp, stamp).run();
    await event(env, id, "created", { label: label.name, name }, "panel");
    await writeAudit(env, { actorType: "system", eventType: "panel.token.create", targetType: "panel_api_token", targetId: id, details: { instance_id: instance.instance_id, label: label.name }, requestId: id });
    const row = await first<Row>(env.DB, "SELECT * FROM panel_api_tokens WHERE id=?", id);
    return json({ token: raw, token_meta: publicToken(row!), shown_once: true }, 201);
  }
  const configureMatch = path.match(/^\/api\/panel\/v1\/tokens\/(papi_[A-Za-z0-9-]+)\/configure$/);
  if (configureMatch && method === "POST") {
    const token = await first<Row>(env.DB, "SELECT * FROM panel_api_tokens WHERE id=? AND instance_id=?", configureMatch[1], instance.id);
    if (!token) throw new ApiError(404, "TOKEN_NOT_FOUND", "API پیدا نشد.");
    if (token.status !== "created" && token.status !== "configured") throw new ApiError(409, "TOKEN_NOT_CONFIGURABLE", "این API در وضعیت قابل تنظیم نیست.");
    const updated = await applyProfile(env, token, "panel");
    return json({ token: publicToken(updated) });
  }
  return null;
}

async function ownerLabelList(env: Env): Promise<Row[]> {
  return all<Row>(env.DB, `SELECT l.id,l.name,l.active,l.created_at,COUNT(t.id) AS token_count
    FROM panel_admin_labels l LEFT JOIN panel_api_tokens t ON t.label_id=l.id
    GROUP BY l.id ORDER BY l.active DESC,l.name`);
}

async function adminApi(request: Request, env: Env, path: string, method: string, url: URL): Promise<Response | null> {
  if (!path.startsWith("/api/admin/api-tokens")) return null;
  const auth = await requireAdmin(request, env);
  if (auth.admin.is_owner !== 1) throw new ApiError(403, "OWNER_ONLY", "بخش API Token فقط برای مالک سامانه است.");

  if (path === "/api/admin/api-tokens/summary" && method === "GET") {
    await expireStale(env);
    const byStatus = await all<Row>(env.DB, "SELECT status,COUNT(*) AS count FROM panel_api_tokens GROUP BY status");
    const counts: Record<string, number> = { created: 0, configured: 0, sold: 0, expired: 0, broken: 0 };
    for (const row of byStatus) counts[String(row.status)] = Number(row.count || 0);
    const byInstance = await all<Row>(env.DB, `SELECT i.id,i.name,i.instance_id,COUNT(t.id) AS count,
      SUM(CASE WHEN t.status='created' THEN 1 ELSE 0 END) AS created,
      SUM(CASE WHEN t.status='configured' THEN 1 ELSE 0 END) AS configured,
      SUM(CASE WHEN t.status='sold' THEN 1 ELSE 0 END) AS sold
      FROM ultra_instances i LEFT JOIN panel_api_tokens t ON t.instance_id=i.id GROUP BY i.id ORDER BY i.name`);
    const byLabel = await all<Row>(env.DB, `SELECT l.id,l.name,COUNT(t.id) AS count FROM panel_admin_labels l
      LEFT JOIN panel_api_tokens t ON t.label_id=l.id GROUP BY l.id ORDER BY count DESC,l.name`);
    const total = Object.values(counts).reduce((sum, value) => sum + value, 0);
    return json({ total, counts, by_instance: byInstance, by_label: byLabel });
  }
  if (path === "/api/admin/api-tokens/labels" && method === "GET") return json({ labels: await ownerLabelList(env) });
  if (path === "/api/admin/api-tokens/labels" && method === "POST") {
    const body = await readJson<Row>(request);
    const name = text(body.name, 80);
    if (!name) throw new ApiError(400, "INVALID_NAME", "نام مدیر را وارد کنید.");
    const label = await first<Row>(env.DB, "SELECT id FROM panel_admin_labels WHERE name=? COLLATE NOCASE", name);
    if (label) {
      await env.DB.prepare("UPDATE panel_admin_labels SET active=1 WHERE id=?").bind(label.id).run();
      return json({ ok: true, id: label.id });
    }
    const id = newId("plab_");
    await env.DB.prepare("INSERT INTO panel_admin_labels(id,name,active,created_by,created_at) VALUES(?,?,1,?,?)").bind(id, name, auth.admin.id, nowIso()).run();
    await writeAudit(env, { actorType: "admin", actorId: auth.admin.id, eventType: "panel.label.create", targetType: "panel_admin_label", targetId: id, details: { name }, requestId: id });
    return json({ ok: true, id }, 201);
  }
  const labelMatch = path.match(/^\/api\/admin\/api-tokens\/labels\/([^/]+)$/);
  if (labelMatch && method === "DELETE") {
    const id = decodeURIComponent(labelMatch[1]!);
    const result = await env.DB.prepare("UPDATE panel_admin_labels SET active=0 WHERE id=?").bind(id).run();
    if ((result.meta?.changes ?? 0) !== 1) throw new ApiError(404, "LABEL_NOT_FOUND", "نام مدیر پیدا نشد.");
    await writeAudit(env, { actorType: "admin", actorId: auth.admin.id, eventType: "panel.label.disable", targetType: "panel_admin_label", targetId: id, requestId: id });
    return json({ ok: true });
  }
  if (path === "/api/admin/api-tokens/profile" && method === "GET") return json(await profile(env));
  if (path === "/api/admin/api-tokens/profile" && method === "PUT") {
    const body = await readJson<Row>(request);
    const settings = validateSettings(body.settings, false);
    const old = await first<Row>(env.DB, "SELECT version FROM panel_config_profile WHERE id='default'");
    const version = Number(old?.version || 0) + 1;
    await env.DB.prepare("INSERT INTO panel_config_profile(id,settings_json,version,updated_at,updated_by) VALUES('default',?,?,?,?) ON CONFLICT(id) DO UPDATE SET settings_json=excluded.settings_json,version=excluded.version,updated_at=excluded.updated_at,updated_by=excluded.updated_by")
      .bind(JSON.stringify(settings), version, nowIso(), auth.admin.id).run();
    await writeAudit(env, { actorType: "admin", actorId: auth.admin.id, eventType: "panel.profile.save", targetType: "panel_config_profile", targetId: "default", details: { version, fields: Object.keys(settings) }, requestId: "panel-profile" });
    return json({ settings, version });
  }
  if (path === "/api/admin/api-tokens" && method === "GET") {
    await expireStale(env);
    const status = url.searchParams.get("status") ?? "";
    const q = text(url.searchParams.get("q"), 100);
    const rows = await all<Row>(env.DB, `SELECT t.*,i.name AS instance_name,u.telegram_id AS sold_telegram_id,u.username AS sold_username,
        s.provision_status,s.delivery_status,s.ultra_user_id,s.last_error AS sale_error,s.updated_at AS sale_updated_at
      FROM panel_api_tokens t JOIN ultra_instances i ON i.id=t.instance_id LEFT JOIN users u ON u.id=t.sold_to_user_id
      LEFT JOIN panel_api_token_sales s ON s.token_id=t.id
      WHERE (?='' OR t.status=?) AND (?='' OR t.name LIKE ? OR t.label_name LIKE ? OR i.name LIKE ?)
      ORDER BY t.created_at DESC LIMIT 200`, status, status, q, `%${q}%`, `%${q}%`, `%${q}%`);
    return json({ tokens: rows.map((row) => ({ ...publicToken(row), instance_name: row.instance_name, sold_telegram_id: row.sold_telegram_id, sold_username: row.sold_username,
      provision_status: row.provision_status ?? null, delivery_status: row.delivery_status ?? null, ultra_user_id: row.ultra_user_id ?? null,
      sale_error: row.sale_error ?? null, sale_updated_at: row.sale_updated_at ?? null })) });
  }
  if (path === "/api/admin/api-tokens/auto-setup" && method === "POST") {
    const current = await profile(env);
    if (!current.settings || current.version < 1) throw new ApiError(409, "PROFILE_NOT_CONFIGURED", "ابتدا قالب پیش‌فرض کانفیگ را ذخیره کنید.");
    const stamp = nowIso();
    const result = await env.DB.prepare("UPDATE panel_api_tokens SET config_json=?,config_version=?,status='configured',configured_at=COALESCE(configured_at,?),updated_at=? WHERE status IN ('created','configured')")
      .bind(JSON.stringify(current.settings), current.version, stamp, stamp).run();
    await writeAudit(env, { actorType: "admin", actorId: auth.admin.id, eventType: "panel.tokens.auto_setup", targetType: "panel_api_tokens", targetId: "all", details: { version: current.version, count: result.meta?.changes ?? 0 }, requestId: "panel-auto-setup" });
    return json({ ok: true, applied: result.meta?.changes ?? 0, version: current.version });
  }
  const actionMatch = path.match(/^\/api\/admin\/api-tokens\/(papi_[A-Za-z0-9-]+)\/(apply|sell|status|retry-provision|retry-delivery)$/);
  if (actionMatch && method === "POST") {
    if (!TOKEN_REF.test(actionMatch[1]!)) throw new ApiError(400, "INVALID_TOKEN_ID", "شناسه API معتبر نیست.");
    const token = await first<Row>(env.DB, "SELECT * FROM panel_api_tokens WHERE id=?", actionMatch[1]);
    if (!token) throw new ApiError(404, "TOKEN_NOT_FOUND", "API پیدا نشد.");
    if (actionMatch[2] === "retry-provision") {
      if (token.status !== "sold") throw new ApiError(409, "TOKEN_NOT_SOLD", "فقط فروش ثبت‌شده قابل بازیابی است.");
      await provisionPanelTokenSale(env, String(token.id));
      await deliverPanelTokenSale(env, String(token.id));
      await writeAudit(env, { actorType: "admin", actorId: auth.admin.id, eventType: "panel.token.provision.retry", targetType: "panel_api_token", targetId: String(token.id), requestId: String(token.id) });
      return json({ ok: true, sale: await getPanelTokenSaleState(env, String(token.id)) });
    }
    if (actionMatch[2] === "retry-delivery") {
      if (token.status !== "sold") throw new ApiError(409, "TOKEN_NOT_SOLD", "فقط فروش ثبت‌شده قابل بازیابی است.");
      await deliverPanelTokenSale(env, String(token.id), true);
      await writeAudit(env, { actorType: "admin", actorId: auth.admin.id, eventType: "panel.token.delivery.retry", targetType: "panel_api_token", targetId: String(token.id), requestId: String(token.id) });
      return json({ ok: true, sale: await getPanelTokenSaleState(env, String(token.id)) });
    }
    if (actionMatch[2] === "apply") {
      if (token.status === "sold" || token.status === "expired" || token.status === "broken") throw new ApiError(409, "TOKEN_NOT_CONFIGURABLE", "این API در وضعیت قابل تنظیم نیست.");
      const updated = await applyProfile(env, token, "admin");
      return json({ ok: true, token: publicToken(updated) });
    }
    if (actionMatch[2] === "sell") {
      const body = await readJson<Row>(request);
      const userId = text(body.user_id, 80);
      if (!userId) throw new ApiError(400, "USER_REQUIRED", "کاربر خریدار را انتخاب کنید.");
      if (token.status !== "configured") throw new ApiError(409, "TOKEN_NOT_READY", "فقط API با وضعیت «کانفیگ‌شده» قابل فروش است.");
      await assertTokenSaleReady(env, userId);
      const stamp = nowIso();
      const result = await env.DB.batch([
        env.DB.prepare("UPDATE panel_api_tokens SET status='sold',sold_to_user_id=?,sold_at=?,updated_at=? WHERE id=? AND status='configured'").bind(userId, stamp, stamp, token.id),
        env.DB.prepare("INSERT INTO panel_api_token_sales(token_id,user_id,provision_status,delivery_status,created_at,updated_at) SELECT ?,?,'pending','not_sent',?,? WHERE changes()=1").bind(token.id, userId, stamp, stamp),
      ]);
      if ((result[0]?.meta?.changes ?? 0) !== 1 || (result[1]?.meta?.changes ?? 0) !== 1) throw new ApiError(409, "TOKEN_NOT_READY", "این API هم‌زمان فروخته یا تغییر وضعیت داده شده است.");
      await event(env, String(token.id), "sold", { user_id: userId }, "admin");
      await writeAudit(env, { actorType: "admin", actorId: auth.admin.id, eventType: "panel.token.sell", targetType: "panel_api_token", targetId: String(token.id), details: { user_id: userId }, requestId: String(token.id) });
      await provisionPanelTokenSale(env, String(token.id));
      await deliverPanelTokenSale(env, String(token.id));
      return json({ ok: true, sale: await getPanelTokenSaleState(env, String(token.id)) });
    }
    const body = await readJson<Row>(request);
    const status = String(body.status ?? "");
    if (!["created", "configured", "expired", "broken"].includes(status)) throw new ApiError(400, "INVALID_STATUS", "وضعیت معتبر نیست.");
    if (token.status === "sold") throw new ApiError(409, "TOKEN_SOLD", "API فروخته‌شده قابل تغییر نیست.");
    if (status === "configured" && Number(token.config_version || 0) < 1) throw new ApiError(409, "TOKEN_NOT_CONFIGURED", "ابتدا قالب پیش‌فرض را روی این API اعمال کنید.");
    const stamp = nowIso();
    await env.DB.prepare("UPDATE panel_api_tokens SET status=?,updated_at=? WHERE id=?").bind(status, stamp, token.id).run();
    await event(env, String(token.id), "status", { status }, "admin");
    await writeAudit(env, { actorType: "admin", actorId: auth.admin.id, eventType: "panel.token.status", targetType: "panel_api_token", targetId: String(token.id), details: { status }, requestId: String(token.id) });
    return json({ ok: true });
  }
  return null;
}

export async function handlePanelApi(request: Request, env: Env, path: string, requestId: string): Promise<Response | null> {
  const method = request.method;
  const partner = await partnerApi(request, env, path, method);
  if (partner) return partner;
  return adminApi(request, env, path, method, new URL(request.url));
}
