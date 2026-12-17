import type { Env } from "../types";
import { first } from "../db";
import { requireAdmin, loginAdmin, passwordHash, sessionCookieHeaders, clearSessionCookieHeaders, removeSession } from "../security/auth";
import { constantTimeEqual, verifyPassword } from "../security/crypto";
import { writeAudit } from "../services/audit";
import { ApiError, json, newId, readJson, text } from "../utils";

interface BootstrapBody {
  login_name?: unknown;
  display_name?: unknown;
  telegram_user_id?: unknown;
  password?: unknown;
}
interface LoginBody { login_name?: unknown; password?: unknown }
interface ChangePasswordBody { current_password?: unknown; new_password?: unknown; confirm_password?: unknown }

export async function handleAuth(request: Request, env: Env, pathname: string, requestId: string): Promise<Response | null> {
  if (pathname === "/api/auth/setup-status" && request.method === "GET") {
    const admin = await first<{ id: string }>(env.DB, "SELECT id FROM admins LIMIT 1");
    return json({ setup_required: !admin, setup_enabled: !admin && Boolean(env.BOOTSTRAP_TOKEN) });
  }

  if (pathname === "/api/auth/bootstrap" && request.method === "POST") {
    if (!env.BOOTSTRAP_TOKEN) throw new ApiError(503, "BOOTSTRAP_DISABLED", "راه‌اندازی مدیرکل در این محیط پیکربندی نشده است.");
    const supplied = request.headers.get("x-bootstrap-token") ?? "";
    if (!constantTimeEqual(supplied, env.BOOTSTRAP_TOKEN)) {
      await writeAudit(env, { actorType: "system", eventType: "admin.bootstrap", result: "denied", requestId });
      throw new ApiError(403, "BOOTSTRAP_TOKEN_INVALID", "مجوز راه‌اندازی معتبر نیست.");
    }
    const body = await readJson<BootstrapBody>(request, 8_000);
    const loginName = text(body.login_name, 64);
    const displayName = text(body.display_name, 100) || loginName;
    const telegramUserId = text(body.telegram_user_id, 24);
    const password = typeof body.password === "string" ? body.password : "";
    if (!/^[A-Za-z0-9_.-]{3,64}$/.test(loginName)) throw new ApiError(400, "INVALID_LOGIN_NAME", "نام ورود باید ۳ تا ۶۴ نویسه و شامل حروف انگلیسی، عدد یا ._- باشد.");
    if (telegramUserId && !/^\d{5,24}$/.test(telegramUserId)) throw new ApiError(400, "INVALID_TELEGRAM_ID", "شناسهٔ عددی تلگرام مدیرکل معتبر نیست.");
    if (await first<{ id: string }>(env.DB, "SELECT id FROM admins LIMIT 1")) throw new ApiError(409, "ALREADY_INITIALIZED", "مدیرکل قبلاً ساخته شده است.");
    const hash = await passwordHash(password);
    const adminId = newId("adm_");
    let results: D1Result[];
    try {
      results = await env.DB.batch([
        env.DB.prepare("INSERT INTO admins(id,telegram_user_id,login_name,display_name,password_hash,active,is_owner) SELECT ?,?,?,?,?,1,1 WHERE NOT EXISTS (SELECT 1 FROM admins) AND EXISTS (SELECT 1 FROM roles WHERE name='super_admin')")
          .bind(adminId, telegramUserId || null, loginName, displayName, hash),
        env.DB.prepare("INSERT INTO admin_roles(admin_id,role_id,assigned_by) SELECT ?,id,? FROM roles WHERE name='super_admin' AND EXISTS (SELECT 1 FROM admins WHERE id=? AND is_owner=1)")
          .bind(adminId, adminId, adminId),
      ]);
    } catch {
      throw new ApiError(409, "BOOTSTRAP_RACE", "راه‌اندازی مدیرکل هم‌زمان انجام شده یا نام ورود تکراری است.");
    }
    if ((results[0]?.meta?.changes ?? 0) !== 1 || (results[1]?.meta?.changes ?? 0) !== 1) {
      if (await first<{ id: string }>(env.DB, "SELECT id FROM admins LIMIT 1")) throw new ApiError(409, "ALREADY_INITIALIZED", "مدیرکل قبلاً ساخته شده است.");
      throw new ApiError(503, "BOOTSTRAP_ROLE_MISSING", "نقش مدیرکل در پایگاه داده آماده نیست.");
    }
    await writeAudit(env, { actorType: "admin", actorId: adminId, eventType: "admin.bootstrap", targetType: "admin", targetId: adminId, requestId });
    return json({ ok: true, message: "مدیرکل ساخته شد. اکنون می‌توانید وارد پنل شوید." }, 201);
  }

  if (pathname === "/api/auth/password" && request.method === "POST") {
    const context = await requireAdmin(request, env);
    const body = await readJson<ChangePasswordBody>(request, 8_000);
    const currentPassword = typeof body.current_password === "string" ? body.current_password : "";
    const newPassword = typeof body.new_password === "string" ? body.new_password : "";
    const confirmPassword = typeof body.confirm_password === "string" ? body.confirm_password : "";
    if (!currentPassword || currentPassword.length > 256) throw new ApiError(400, "INVALID_CURRENT_PASSWORD", "گذرواژهٔ فعلی را وارد کنید.");
    if (newPassword !== confirmPassword) throw new ApiError(400, "PASSWORD_CONFIRMATION_MISMATCH", "تکرار گذرواژهٔ جدید یکسان نیست.");
    if (newPassword.length < 12 || newPassword.length > 256) throw new ApiError(400, "PASSWORD_POLICY", "گذرواژه باید بین ۱۲ تا ۲۵۶ نویسه باشد.");
    const admin = await first<{ password_hash: string }>(env.DB, "SELECT password_hash FROM admins WHERE id=? AND active=1", context.admin.id);
    if (!admin || !(await verifyPassword(currentPassword, admin.password_hash))) {
      await writeAudit(env, { actorType: "admin", actorId: context.admin.id, eventType: "admin.password.change", result: "denied", requestId });
      throw new ApiError(403, "CURRENT_PASSWORD_INVALID", "گذرواژهٔ فعلی درست نیست.");
    }
    const hash = await passwordHash(newPassword);
    const results = await env.DB.batch([
      env.DB.prepare("UPDATE admins SET password_hash=?,updated_at=? WHERE id=? AND password_hash=?")
        .bind(hash, new Date().toISOString(), context.admin.id, admin.password_hash),
      env.DB.prepare("DELETE FROM admin_sessions WHERE admin_id=? AND id<>? AND EXISTS (SELECT 1 FROM admins WHERE id=? AND password_hash=?)")
        .bind(context.admin.id, context.sessionId, context.admin.id, hash),
    ]);
    if ((results[0]?.meta?.changes ?? 0) !== 1) throw new ApiError(409, "PASSWORD_CHANGE_CONFLICT", "گذرواژه هم‌زمان تغییر کرده است؛ صفحه را تازه‌سازی و دوباره تلاش کنید.");
    await writeAudit(env, { actorType: "admin", actorId: context.admin.id, eventType: "admin.password.change", targetType: "admin", targetId: context.admin.id, requestId });
    return json({ ok: true, message: "گذرواژه تغییر کرد؛ نشست‌های دیگر از حساب خارج شدند." });
  }

  if (pathname === "/api/auth/login" && request.method === "POST") {
    const body = await readJson<LoginBody>(request, 8_000);
    const loginName = text(body.login_name, 64);
    const password = typeof body.password === "string" ? body.password : "";
    if (!loginName || password.length > 256) throw new ApiError(400, "INVALID_CREDENTIALS", "نام کاربری و گذرواژه را بررسی کنید.");
    const result = await loginAdmin(request, env, loginName, password);
    await writeAudit(env, { actorType: "admin", actorId: result.id, eventType: "admin.login", targetType: "session", targetId: result.session.sessionId, requestId });
    return json({ ok: true, admin: { display_name: result.displayName }, csrf_token: result.session.csrf }, 200,
      sessionCookieHeaders(env, result.session.token, result.session.csrf));
  }

  if (pathname === "/api/auth/session" && request.method === "GET") {
    const context = await (await import("../security/auth")).resolveSession(request, env);
    if (!context) return json({ authenticated: false });
    return json({
      authenticated: true,
      admin: { id: context.admin.id, login_name: context.admin.login_name, display_name: context.admin.display_name, is_owner: context.admin.is_owner === 1 },
      permissions: context.admin.is_owner === 1 ? ["*"] : [...context.permissions],
      csrf_token: context.csrfToken,
    });
  }

  if (pathname === "/api/auth/logout" && request.method === "POST") {
    const context = await requireAdmin(request, env);
    await writeAudit(env, { actorType: "admin", actorId: context.admin.id, eventType: "admin.logout", targetType: "session", targetId: context.sessionId, requestId });
    await removeSession(env, context.sessionId);
    return json({ ok: true }, 200, clearSessionCookieHeaders(env));
  }
  return null;
}
