import type { Env } from "../types";
import { all, first } from "../db";
import { passwordHash } from "../security/auth";
import { prepareAudit } from "./audit";
import { ApiError, newId, text } from "../utils";

const ROLE_NAME = /^[A-Za-z][A-Za-z0-9_-]{1,63}$/;

async function assertActiveOwner(env: Env, actorId: string): Promise<void> {
  const actor = await first<{ active: number; is_owner: number }>(env.DB,
    "SELECT active,is_owner FROM admins WHERE id=?", actorId);
  if (!actor || actor.active !== 1 || actor.is_owner !== 1) {
    throw new ApiError(403, "OWNER_ONLY", "این تغییر فقط برای مدیرکل فعال مجاز است.");
  }
}

async function resolveRolePermissions(env: Env, input: string[]): Promise<Array<{ id: string; name: string }>> {
  const values = [...new Set(input.map((value) => text(value, 100)).filter(Boolean))];
  if (values.length > 100 || input.some((value) => typeof value !== "string")) {
    throw new ApiError(400, "INVALID_PERMISSIONS", "فهرست مجوزها معتبر نیست.");
  }
  if (!values.length) return [];
  const permissions = await all<{ id: string; name: string }>(env.DB,
    `SELECT id,name FROM permissions WHERE name IN (${values.map(() => "?").join(",")})`, ...values);
  if (permissions.length !== values.length) throw new ApiError(400, "INVALID_PERMISSION", "یکی از مجوزهای انتخاب‌شده وجود ندارد.");
  return permissions;
}

export async function createTopicRole(
  env: Env,
  actorId: string,
  nameInput: string,
  titleInput: string,
  permissionNames: string[],
  idempotencyKey: string,
): Promise<{ id: string; reused: boolean }> {
  await assertActiveOwner(env, actorId);
  const name = text(nameInput, 64);
  const title = text(titleInput, 120);
  if (!ROLE_NAME.test(name) || title.length < 2) throw new ApiError(400, "INVALID_ROLE", "نام یا عنوان نقش معتبر نیست.");
  if (!/^[A-Za-z0-9_-]{8,100}$/.test(idempotencyKey)) throw new ApiError(400, "INVALID_IDEMPOTENCY_KEY", "شناسهٔ درخواست معتبر نیست.");
  const permissions = await resolveRolePermissions(env, permissionNames);
  const scope = `telegram-role-create:${actorId}`;
  const prior = await first<{ result_id: string }>(env.DB,
    "SELECT result_id FROM idempotency_keys WHERE scope=? AND key=?", scope, idempotencyKey);
  if (prior) return { id: prior.result_id, reused: true };
  const id = newId("role_");
  try {
    await env.DB.batch([
      env.DB.prepare("INSERT INTO idempotency_keys(scope,key,result_id) VALUES(?,?,?)").bind(scope, idempotencyKey, id),
      env.DB.prepare("INSERT INTO roles(id,name,title_fa,description_fa,is_system) VALUES(?,?,?,'',0)").bind(id, name, title),
      ...permissions.map((permission) => env.DB.prepare("INSERT INTO role_permissions(role_id,permission_id) VALUES(?,?)").bind(id, permission.id)),
      prepareAudit(env, { actorType: "admin", actorId, eventType: "role.create", targetType: "role", targetId: id,
        details: { name, permission_count: permissions.length } }),
    ]);
  } catch {
    const duplicate = await first<{ result_id: string }>(env.DB,
      "SELECT result_id FROM idempotency_keys WHERE scope=? AND key=?", scope, idempotencyKey);
    if (duplicate) return { id: duplicate.result_id, reused: true };
    throw new ApiError(409, "ROLE_CREATE_FAILED", "نام نقش تکراری است یا ساخت نقش انجام نشد.");
  }
  return { id, reused: false };
}

export async function updateTopicRolePermissions(env: Env, actorId: string, roleId: string, permissionNames: string[]): Promise<boolean> {
  await assertActiveOwner(env, actorId);
  const role = await first<{ is_system: number; name: string }>(env.DB, "SELECT is_system,name FROM roles WHERE id=?", roleId);
  if (!role) throw new ApiError(404, "ROLE_NOT_FOUND", "نقش پیدا نشد.");
  if (role.is_system === 1) throw new ApiError(409, "SYSTEM_ROLE_PROTECTED", "نقش‌های سیستمی قابل ویرایش نیستند.");
  const permissions = await resolveRolePermissions(env, permissionNames);
  const current = await all<{ name: string }>(env.DB,
    "SELECT p.name FROM permissions p JOIN role_permissions rp ON rp.permission_id=p.id WHERE rp.role_id=? ORDER BY p.name", roleId);
  const nextNames = permissions.map((item) => item.name).sort();
  if (current.map((item) => item.name).sort().join(",") === nextNames.join(",")) return false;
  await env.DB.batch([
    env.DB.prepare("DELETE FROM role_permissions WHERE role_id=?").bind(roleId),
    ...permissions.map((permission) => env.DB.prepare("INSERT INTO role_permissions(role_id,permission_id) VALUES(?,?)").bind(roleId, permission.id)),
    prepareAudit(env, { actorType: "admin", actorId, eventType: "role.update", targetType: "role", targetId: roleId,
      details: { permissions: nextNames } }),
  ]);
  return true;
}

export async function deleteTopicRole(env: Env, actorId: string, roleId: string): Promise<void> {
  await assertActiveOwner(env, actorId);
  const role = await first<{ is_system: number }>(env.DB, "SELECT is_system FROM roles WHERE id=?", roleId);
  if (!role) throw new ApiError(404, "ROLE_NOT_FOUND", "نقش پیدا نشد.");
  if (role.is_system === 1) throw new ApiError(409, "SYSTEM_ROLE_PROTECTED", "نقش‌های سیستمی قابل حذف نیستند.");
  const assigned = await first<{ total: number }>(env.DB, "SELECT COUNT(*) AS total FROM admin_roles WHERE role_id=?", roleId);
  if ((assigned?.total ?? 0) > 0) throw new ApiError(409, "ROLE_IN_USE", "این نقش هنوز به مدیران اختصاص دارد.");
  try {
    await env.DB.batch([
      env.DB.prepare("DELETE FROM roles WHERE id=? AND is_system=0").bind(roleId),
      prepareAudit(env, { actorType: "admin", actorId, eventType: "role.delete", targetType: "role", targetId: roleId }, true),
    ]);
  } catch {
    throw new ApiError(409, "ROLE_IN_USE", "نقش تغییر کرده یا هنوز به مدیران اختصاص دارد.");
  }
}

export async function createTopicAdmin(
  env: Env,
  actorId: string,
  loginInput: string,
  displayInput: string,
  telegramIdInput: string,
  roleNamesInput: string[],
  idempotencyKey: string,
): Promise<{ id: string; reused: boolean }> {
  await assertActiveOwner(env, actorId);
  const loginName = text(loginInput, 64);
  const displayName = text(displayInput, 100);
  const telegramId = text(telegramIdInput, 24);
  if (!/^[A-Za-z0-9_.-]{3,64}$/.test(loginName) || displayName.length < 1 || !/^\d{5,24}$/.test(telegramId)) {
    throw new ApiError(400, "INVALID_ADMIN", "نام ورود، نام نمایشی یا شناسهٔ تلگرام معتبر نیست.");
  }
  if (!/^[A-Za-z0-9_-]{8,100}$/.test(idempotencyKey)) throw new ApiError(400, "INVALID_IDEMPOTENCY_KEY", "شناسهٔ درخواست معتبر نیست.");
  const roleNames = [...new Set(roleNamesInput.map((value) => text(value, 64)).filter(Boolean))];
  if (roleNames.length > 20 || roleNamesInput.some((value) => typeof value !== "string")) throw new ApiError(400, "INVALID_ROLE", "فهرست نقش‌ها معتبر نیست.");
  const roles = roleNames.length
    ? await all<{ id: string; name: string }>(env.DB, `SELECT id,name FROM roles WHERE name IN (${roleNames.map(() => "?").join(",")})`, ...roleNames)
    : [];
  if (roles.length !== roleNames.length) throw new ApiError(400, "INVALID_ROLE", "یکی از نقش‌های انتخاب‌شده وجود ندارد.");
  if (roles.some((role) => role.name === "super_admin")) throw new ApiError(403, "SUPER_ADMIN_PROTECTED", "نقش مدیرکل فقط برای مالک اصلی سامانه قابل استفاده است.");
  const scope = `telegram-admin-create:${actorId}`;
  const prior = await first<{ result_id: string }>(env.DB, "SELECT result_id FROM idempotency_keys WHERE scope=? AND key=?", scope, idempotencyKey);
  if (prior) return { id: prior.result_id, reused: true };
  const id = newId("adm_");
  const generatedPassword = crypto.randomUUID() + crypto.randomUUID();
  const passwordDigest = await passwordHash(generatedPassword);
  try {
    await env.DB.batch([
      env.DB.prepare("INSERT INTO idempotency_keys(scope,key,result_id) VALUES(?,?,?)").bind(scope, idempotencyKey, id),
      env.DB.prepare("INSERT INTO admins(id,telegram_user_id,login_name,display_name,password_hash,active,is_owner) VALUES(?,?,?,?,?,1,0)")
        .bind(id, telegramId, loginName, displayName, passwordDigest),
      ...roles.map((role) => env.DB.prepare("INSERT INTO admin_roles(admin_id,role_id,assigned_by) VALUES(?,?,?)").bind(id, role.id, actorId)),
      prepareAudit(env, { actorType: "admin", actorId, eventType: "admin.create", targetType: "admin", targetId: id,
        details: { login_name: loginName, telegram_user_id: telegramId, role_ids: roles.map((role) => role.id), password_delivery: "not_disclosed" } }),
    ]);
  } catch {
    const duplicate = await first<{ result_id: string }>(env.DB, "SELECT result_id FROM idempotency_keys WHERE scope=? AND key=?", scope, idempotencyKey);
    if (duplicate) return { id: duplicate.result_id, reused: true };
    throw new ApiError(409, "ADMIN_CREATE_FAILED", "نام ورود یا شناسهٔ تلگرام تکراری است.");
  }
  return { id, reused: false };
}

export async function setTopicAdminActive(env: Env, actorId: string, targetId: string, active: boolean): Promise<boolean> {
  await assertActiveOwner(env, actorId);
  const target = await first<{ active: number; is_owner: number }>(env.DB,
    "SELECT active,is_owner FROM admins WHERE id=?", targetId);
  if (!target) throw new ApiError(404, "ADMIN_NOT_FOUND", "مدیر پیدا نشد.");
  if (target.is_owner === 1 && !active) throw new ApiError(403, "OWNER_PROTECTED", "مالک اصلی قابل غیرفعال‌سازی نیست.");
  const result = await env.DB.batch([
    env.DB.prepare("UPDATE admins SET active=?,updated_at=? WHERE id=? AND active<>? AND is_owner=0")
      .bind(active ? 1 : 0, new Date().toISOString(), targetId, active ? 1 : 0),
    prepareAudit(env, { actorType: "admin", actorId, eventType: active ? "admin.activate" : "admin.deactivate",
      targetType: "admin", targetId }, true),
  ]);
  return (result[0]?.meta?.changes ?? 0) === 1;
}

export async function setTopicAdminRole(env: Env, actorId: string, targetId: string, roleId: string, assigned: boolean): Promise<boolean> {
  await assertActiveOwner(env, actorId);
  const target = await first<{ is_owner: number }>(env.DB, "SELECT is_owner FROM admins WHERE id=?", targetId);
  if (!target) throw new ApiError(404, "ADMIN_NOT_FOUND", "مدیر پیدا نشد.");
  if (target.is_owner === 1) throw new ApiError(403, "OWNER_PROTECTED", "نقش‌های مالک اصلی از این Topic تغییر داده نمی‌شوند.");
  const role = await first<{ name: string }>(env.DB, "SELECT name FROM roles WHERE id=?", roleId);
  if (!role) throw new ApiError(404, "ROLE_NOT_FOUND", "نقش پیدا نشد.");
  if (role.name === "super_admin") throw new ApiError(403, "SUPER_ADMIN_PROTECTED", "نقش مدیرکل قابل تخصیص به مدیر دیگر نیست.");
  const statement = assigned
    ? env.DB.prepare("INSERT OR IGNORE INTO admin_roles(admin_id,role_id,assigned_by) VALUES(?,?,?)").bind(targetId, roleId, actorId)
    : env.DB.prepare("DELETE FROM admin_roles WHERE admin_id=? AND role_id=?").bind(targetId, roleId);
  const result = await env.DB.batch([
    statement,
    prepareAudit(env, { actorType: "admin", actorId, eventType: assigned ? "admin.role.assign" : "admin.role.remove",
      targetType: "admin", targetId, details: { role_id: roleId } }, true),
  ]);
  return (result[0]?.meta?.changes ?? 0) === 1;
}
