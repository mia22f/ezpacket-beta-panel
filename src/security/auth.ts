import type { AuthContext, Env } from "../types";
import { first, run } from "../db";
import { ApiError } from "../utils";
import { hashPassword, randomToken, sha256Hex, verifyPassword } from "./crypto";

const SESSION_COOKIE = "ez_session";
const CSRF_COOKIE = "ez_csrf";
const SESSION_HOURS = 8;
const DUMMY_PASSWORD_HASH = "scrypt-v1$8192$8$10$00112233445566778899aabbccddeeff$0000000000000000000000000000000000000000000000000000000000000000";

interface SessionRow {
  session_id: string;
  csrf_hash: string;
  expires_at: string;
  id: string;
  login_name: string;
  display_name: string;
  telegram_user_id: string | null;
  is_owner: number;
  active: number;
}

export function cookieValue(request: Request, name: string): string | null {
  const header = request.headers.get("cookie") ?? "";
  for (const entry of header.split(";")) {
    const part = entry.trim();
    const equals = part.indexOf("=");
    if (equals >= 0 && part.slice(0, equals) === name) {
      try { return decodeURIComponent(part.slice(equals + 1)); } catch { return null; }
    }
  }
  return null;
}

function secureCookie(env: Env): string {
  return env.APP_ENV === "development" || env.APP_ENV === "test" ? "" : "; Secure";
}

export function sessionCookieHeaders(env: Env, sessionToken: string, csrfToken: string, maxAge = SESSION_HOURS * 3600): Headers {
  const headers = new Headers();
  const secure = secureCookie(env);
  headers.append("set-cookie", `${SESSION_COOKIE}=${encodeURIComponent(sessionToken)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure}`);
  headers.append("set-cookie", `${CSRF_COOKIE}=${encodeURIComponent(csrfToken)}; Path=/; SameSite=Strict; Max-Age=${maxAge}${secure}`);
  return headers;
}

export function clearSessionCookieHeaders(env: Env): Headers {
  const headers = new Headers();
  const secure = secureCookie(env);
  headers.append("set-cookie", `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secure}`);
  headers.append("set-cookie", `${CSRF_COOKIE}=; Path=/; SameSite=Strict; Max-Age=0${secure}`);
  return headers;
}

async function permissionsFor(env: Env, adminId: string): Promise<Set<string>> {
  const rows = await env.DB.prepare(
    "SELECT DISTINCT p.name FROM permissions p JOIN role_permissions rp ON rp.permission_id=p.id JOIN admin_roles ar ON ar.role_id=rp.role_id WHERE ar.admin_id=?",
  ).bind(adminId).all<{ name: string }>();
  return new Set((rows.results ?? []).map((row) => row.name));
}

export async function resolveSession(request: Request, env: Env): Promise<AuthContext | null> {
  const token = cookieValue(request, SESSION_COOKIE);
  if (!token || token.length < 32 || token.length > 128) return null;
  const tokenHash = await sha256Hex(token);
  const row = await first<SessionRow>(env.DB,
    `SELECT s.id AS session_id, s.csrf_hash, s.expires_at,
            a.id, a.login_name, a.display_name, a.telegram_user_id, a.is_owner, a.active
       FROM admin_sessions s JOIN admins a ON a.id=s.admin_id
      WHERE s.token_hash=? LIMIT 1`, tokenHash);
  if (!row || row.active !== 1 || row.expires_at <= new Date().toISOString()) return null;
  const csrf = cookieValue(request, CSRF_COOKIE) ?? "";
  const permissions = await permissionsFor(env, row.id);
  await run(env.DB, "UPDATE admin_sessions SET last_seen_at=? WHERE id=?", new Date().toISOString(), row.session_id);
  return {
    admin: {
      id: row.id,
      login_name: row.login_name,
      display_name: row.display_name,
      telegram_user_id: row.telegram_user_id,
      is_owner: row.is_owner,
    },
    sessionId: row.session_id,
    csrfToken: csrf,
    permissions,
  };
}

export async function requireAdmin(
  request: Request,
  env: Env,
  permission?: string,
  verifyCsrf = request.method !== "GET" && request.method !== "HEAD" && request.method !== "OPTIONS",
): Promise<AuthContext> {
  const context = await resolveSession(request, env);
  if (!context) throw new ApiError(401, "UNAUTHENTICATED", "برای ادامه وارد پنل مدیریت شوید.");
  if (verifyCsrf) {
    const headerToken = request.headers.get("x-csrf-token") ?? "";
    const cookieToken = cookieValue(request, CSRF_COOKIE) ?? "";
    if (!headerToken || !cookieToken || headerToken !== cookieToken || (await sha256Hex(headerToken)) !== await getCsrfHash(env, context.sessionId)) {
      throw new ApiError(403, "CSRF_INVALID", "اعتبار درخواست تأیید نشد؛ صفحه را تازه‌سازی کنید.");
    }
  }
  if (permission && context.admin.is_owner !== 1 && !context.permissions.has(permission)) {
    throw new ApiError(403, "FORBIDDEN", "برای این عملیات مجوز ندارید.");
  }
  return context;
}

async function getCsrfHash(env: Env, sessionId: string): Promise<string> {
  const row = await first<{ csrf_hash: string }>(env.DB, "SELECT csrf_hash FROM admin_sessions WHERE id=?", sessionId);
  return row?.csrf_hash ?? "";
}

export async function createSession(env: Env, adminId: string): Promise<{ token: string; csrf: string; expiresAt: string; sessionId: string }> {
  const token = randomToken();
  const csrf = randomToken(24);
  const expiresAt = new Date(Date.now() + SESSION_HOURS * 60 * 60 * 1000).toISOString();
  const sessionId = crypto.randomUUID();
  await env.DB.prepare(
    "INSERT INTO admin_sessions(id,admin_id,token_hash,csrf_hash,expires_at) VALUES(?,?,?,?,?)",
  ).bind(sessionId, adminId, await sha256Hex(token), await sha256Hex(csrf), expiresAt).run();
  return { token, csrf, expiresAt, sessionId };
}

async function loginRateKey(request: Request, loginName: string): Promise<string> {
  const ip = request.headers.get("CF-Connecting-IP") ?? "local";
  return sha256Hex(`${ip.slice(0, 64)}\u0000${loginName.toLowerCase().slice(0, 100)}`);
}

export async function loginAdmin(
  request: Request,
  env: Env,
  loginName: string,
  password: string,
): Promise<{ id: string; displayName: string; session: Awaited<ReturnType<typeof createSession>> }> {
  const key = await loginRateKey(request, loginName);
  const now = new Date().toISOString();
  const windowStart = new Date(Date.now() - 15 * 60 * 1000).toISOString();
  await env.DB.prepare(
    `INSERT INTO login_attempts(key_hash,window_started_at,attempts,blocked_until) VALUES(?,?,0,NULL)
     ON CONFLICT(key_hash) DO UPDATE SET
       attempts=CASE WHEN login_attempts.window_started_at < excluded.window_started_at THEN 0 ELSE login_attempts.attempts END,
       blocked_until=CASE WHEN login_attempts.window_started_at < excluded.window_started_at THEN NULL ELSE login_attempts.blocked_until END,
       window_started_at=CASE WHEN login_attempts.window_started_at < excluded.window_started_at THEN excluded.window_started_at ELSE login_attempts.window_started_at END`,
  ).bind(key, windowStart).run();
  const rate = await first<{ attempts: number; blocked_until: string | null }>(env.DB,
    "SELECT attempts,blocked_until FROM login_attempts WHERE key_hash=?", key);
  if (rate?.blocked_until && rate.blocked_until > now) {
    throw new ApiError(429, "LOGIN_THROTTLED", "تلاش‌های ورود بیش از حد بوده است؛ کمی بعد دوباره تلاش کنید.");
  }

  const admin = await first<{ id: string; display_name: string; password_hash: string; active: number }>(env.DB,
    "SELECT id,display_name,password_hash,active FROM admins WHERE login_name=? COLLATE NOCASE LIMIT 1", loginName.trim());
  const passwordOk = await verifyPassword(password, admin?.password_hash ?? DUMMY_PASSWORD_HASH);
  if (!admin || admin.active !== 1 || !passwordOk) {
    await env.DB.prepare(
      `UPDATE login_attempts SET attempts=attempts+1,
       blocked_until=CASE WHEN attempts+1>=8 THEN strftime('%Y-%m-%dT%H:%M:%fZ','now','+15 minutes') ELSE blocked_until END
       WHERE key_hash=?`,
    ).bind(key).run();
    throw new ApiError(401, "LOGIN_FAILED", "نام کاربری یا گذرواژه درست نیست.");
  }
  await env.DB.prepare("UPDATE login_attempts SET attempts=0,blocked_until=NULL WHERE key_hash=?").bind(key).run();
  const session = await createSession(env, admin.id);
  return { id: admin.id, displayName: admin.display_name, session };
}

export async function removeSession(env: Env, sessionId: string): Promise<void> {
  await run(env.DB, "DELETE FROM admin_sessions WHERE id=?", sessionId);
}

export async function passwordHash(password: string): Promise<string> {
  if (password.length < 12 || password.length > 256) {
    throw new ApiError(400, "PASSWORD_POLICY", "گذرواژه باید بین ۱۲ تا ۲۵۶ نویسه باشد.");
  }
  return hashPassword(password);
}
