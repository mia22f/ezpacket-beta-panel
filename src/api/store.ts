import type { Env } from "../types";
import { all, first } from "../db";
import { requireAdmin } from "../security/auth";
import { ApiError, json, newId, pageParams, readJson, text } from "../utils";
import { applySubmission, getPayoutProfile, getProvisioningDetail, listSubmissionInbounds, runSubmissionProbe, savePayoutProfile, storeProbeConfigured, submitCredential, type ProvisionConfig } from "../services/store";
import { writeAudit } from "../services/audit";

type Row = Record<string, unknown>;
const OWNER_ONLY = "دسترسی فقط برای مالک سامانه مجاز است.";

export async function handleStoreApi(request: Request, env: Env, pathname: string, requestId: string): Promise<Response | null> {
  if (!pathname.startsWith("/api/admin/store/")) return null;
  const auth = await requireAdmin(request, env);
  const owner = auth.admin.is_owner === 1;
  const url = new URL(request.url);

  const inboundMatch = pathname.match(/^\/api\/admin\/store\/submissions\/([^/]+)\/inbounds$/);
  if (inboundMatch && request.method === "GET") {
    if (!owner) throw new ApiError(403, "OWNER_ONLY", OWNER_ONLY);
    return json(await listSubmissionInbounds(env, decodeURIComponent(inboundMatch[1]!)));
  }
  const serviceMatch = pathname.match(/^\/api\/admin\/store\/submissions\/([^/]+)\/service$/);
  if (serviceMatch && request.method === "GET") {
    const id = decodeURIComponent(serviceMatch[1]!);
    return json(await getProvisioningDetail(env, id, auth.admin.id, owner));
  }
  if (serviceMatch && request.method === "POST") {
    if (!owner) throw new ApiError(403, "OWNER_ONLY", OWNER_ONLY);
    const id = decodeURIComponent(serviceMatch[1]!);
    const config = await readJson<ProvisionConfig>(request);
    const result = await applySubmission(env, auth.admin.id, id, config);
    await writeAudit(env, { actorType: "admin", actorId: auth.admin.id, eventType: "store.service.apply", targetType: "store_submission", targetId: id, details: { status: result.status }, requestId });
    return json(result);
  }
  if (pathname === "/api/admin/store/submissions/service/bulk" && request.method === "POST") {
    if (!owner) throw new ApiError(403, "OWNER_ONLY", OWNER_ONLY);
    const body = await readJson<{ items?: unknown }>(request);
    if (!Array.isArray(body.items) || body.items.length < 1 || body.items.length > 50) throw new ApiError(400, "INVALID_BULK", "حداکثر ۵۰ درخواست در هر نوبت مجاز است.");
    const results = [];
    for (const item of body.items) {
      const id = item && typeof item === "object" ? String((item as Row).id ?? "") : "";
      try { results.push(await applySubmission(env, auth.admin.id, id, (item as Row).config as ProvisionConfig)); }
      catch (error) { results.push({ id, status: error instanceof ApiError && error.code === "STORE_CREATE_IN_PROGRESS" ? "in_progress" : error instanceof ApiError && error.code === "STORE_OUTCOME_UNCERTAIN" ? "uncertain" : "failed", message: error instanceof Error ? error.message : "اعمال ناموفق بود." }); }
    }
    await writeAudit(env, { actorType: "admin", actorId: auth.admin.id, eventType: "store.service.bulk_apply", targetType: "store_submission", targetId: "bulk", details: { count: results.length, statuses: results.map((result) => result.status) }, requestId });
    return json({ results });
  }

  if (pathname === "/api/admin/store/submissions" && request.method === "GET") {
    const page = pageParams(url);
    const status = text(url.searchParams.get("status"), 20);
    const filterStatus = ["pending", "approved", "rejected"].includes(status) ? status : "";
    const where = `${owner ? "(?='' OR s.admin_id=?) AND " : "s.admin_id=? AND "}(?='' OR s.status=?)`;
    const bindings = owner ? [text(url.searchParams.get("admin_id"), 100), text(url.searchParams.get("admin_id"), 100), filterStatus, filterStatus] : [auth.admin.id, filterStatus, filterStatus];
    const rows = await all<Row>(env.DB, `SELECT s.id,s.admin_id,a.display_name AS admin_name,s.status,s.probe_outcome,s.probe_message,s.submitted_at,s.approved_at,s.updated_at,p.status AS service_status FROM store_submissions s JOIN admins a ON a.id=s.admin_id LEFT JOIN store_provisioning p ON p.submission_id=s.id WHERE ${where} ORDER BY s.submitted_at DESC LIMIT ? OFFSET ?`, ...bindings, page.limit, page.offset);
    const totalRow = await first<{ total: number }>(env.DB, `SELECT COUNT(*) AS total FROM store_submissions s WHERE ${where}`, ...bindings);
    const quota = owner
      ? await all<Row>(env.DB, `SELECT a.id AS admin_id,a.display_name,COUNT(s.id) AS approved_this_month FROM admins a LEFT JOIN store_submissions s ON s.admin_id=a.id AND s.status='approved' AND strftime('%Y-%m',s.approved_at)=strftime('%Y-%m','now') GROUP BY a.id ORDER BY a.display_name`)
      : [{ admin_id: auth.admin.id, approved_this_month: await first<{ total: number }>(env.DB, "SELECT COUNT(*) AS total FROM store_submissions WHERE admin_id=? AND status='approved' AND strftime('%Y-%m',approved_at)=strftime('%Y-%m','now')", auth.admin.id).then((row) => row?.total ?? 0) }];
    const total = totalRow?.total ?? 0;
    const currentPage = Math.max(1, Math.floor(Number(url.searchParams.get("page") ?? "1")) || 1);
    return json({ submissions: rows, total, page: currentPage, limit: page.limit, pages: Math.ceil(total / page.limit), quota, quota_limit: 100, probe_mode: storeProbeConfigured(env) ? "configured" : "disabled", live_application: "unavailable" });
  }
  if (pathname === "/api/admin/store/submissions" && request.method === "POST") {
    const body = await readJson<{ credential?: unknown }>(request);
    const created = await submitCredential(env, auth.admin.id, body.credential);
    await writeAudit(env, { actorType: "admin", actorId: auth.admin.id, eventType: "store.submission.create", targetType: "store_submission", targetId: created.id, requestId });
    return json(created, 201);
  }
  const probeMatch = pathname.match(/^\/api\/admin\/store\/submissions\/([^/]+)\/probe$/);
  if (probeMatch && request.method === "POST") {
    if (!owner) throw new ApiError(403, "OWNER_ONLY", OWNER_ONLY);
    const id = decodeURIComponent(probeMatch[1]!);
    const result = await runSubmissionProbe(env, auth.admin.id, id);
    await writeAudit(env, { actorType: "admin", actorId: auth.admin.id, eventType: "store.submission.probe", targetType: "store_submission", targetId: id, details: { status: result.status, outcome: result.outcome }, requestId });
    return json(result);
  }
  if (pathname === "/api/admin/store/submissions/probe" && request.method === "POST") {
    if (!owner) throw new ApiError(403, "OWNER_ONLY", OWNER_ONLY);
    const body = await readJson<{ ids?: unknown }>(request);
    if (!Array.isArray(body.ids) || body.ids.length < 1 || body.ids.length > 50 || body.ids.some((id) => typeof id !== "string" || id.length > 120)) throw new ApiError(400, "INVALID_SUBMISSION_IDS", "فهرست درخواست‌ها معتبر نیست.");
    const results = [];
    for (const id of [...new Set(body.ids as string[])]) results.push({ id, ...await runSubmissionProbe(env, auth.admin.id, id) });
    await writeAudit(env, { actorType: "admin", actorId: auth.admin.id, eventType: "store.submission.probe_bulk", targetType: "store_submission", targetId: "bulk", details: { count: results.length }, requestId });
    return json({ results });
  }
  const historyMatch = pathname.match(/^\/api\/admin\/store\/submissions\/([^/]+)\/history$/);
  if (historyMatch && request.method === "GET") {
    const id = decodeURIComponent(historyMatch[1]!);
    const submission = await first<{ admin_id: string }>(env.DB, "SELECT admin_id FROM store_submissions WHERE id=?", id);
    if (!submission || (!owner && submission.admin_id !== auth.admin.id)) throw new ApiError(404, "STORE_SUBMISSION_NOT_FOUND", "درخواست پیدا نشد.");
    const history = await all<Row>(env.DB, "SELECT h.id,h.from_status,h.to_status,h.event_type,h.note,h.created_at,a.display_name AS actor_name FROM store_submission_history h JOIN admins a ON a.id=h.actor_admin_id WHERE h.submission_id=? ORDER BY h.created_at,h.id", id);
    return json({ history });
  }
  if (pathname === "/api/admin/store/payout-profile" && request.method === "POST") {
    const body = await readJson<{ first_name?: unknown; last_name?: unknown; card_number?: unknown }>(request);
    await savePayoutProfile(env, auth.admin.id, body.first_name, body.last_name, body.card_number);
    await writeAudit(env, { actorType: "admin", actorId: auth.admin.id, eventType: "store.payout_profile.save", targetType: "admin", targetId: auth.admin.id, requestId });
    return json({ ok: true, saved: true });
  }
  const payoutMatch = pathname.match(/^\/api\/admin\/store\/payout-profile\/([^/]+)$/);
  if (payoutMatch && request.method === "GET") {
    if (!owner) throw new ApiError(403, "OWNER_ONLY", OWNER_ONLY);
    const profile = await getPayoutProfile(env, decodeURIComponent(payoutMatch[1]!));
    return json({ profile });
  }
  if (pathname === "/api/admin/store/report" && request.method === "GET") {
    if (!owner) throw new ApiError(403, "OWNER_ONLY", OWNER_ONLY);
    const report = await all<Row>(env.DB, `SELECT a.id AS admin_id,a.display_name,COUNT(s.id) AS submissions,SUM(CASE WHEN s.status='pending' THEN 1 ELSE 0 END) AS pending,SUM(CASE WHEN s.status='approved' THEN 1 ELSE 0 END) AS approved,SUM(CASE WHEN s.status='rejected' THEN 1 ELSE 0 END) AS rejected,SUM(CASE WHEN s.status='approved' AND strftime('%Y-%m',s.approved_at)=strftime('%Y-%m','now') THEN 1 ELSE 0 END) AS approved_this_month FROM admins a LEFT JOIN store_submissions s ON s.admin_id=a.id GROUP BY a.id ORDER BY a.display_name`);
    return json({ report, description: "گزارش تعداد درخواست‌ها و وضعیت؛ حسابداری یا پرداختی نیست." });
  }
  return null;
}
