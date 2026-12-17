import type { AuthContext, Env } from "../types";
import { ApiError } from "../utils";
import { first } from "../db";

export const ROLE_TITLES: Record<string, string> = {
  super_admin: "مدیرکل",
  technical_admin: "مدیر فنی",
  financial_admin: "مدیر مالی",
  support_admin: "مدیر پشتیبانی",
  operator: "اپراتور",
  representative: "نماینده",
};

export function assertPermission(context: AuthContext, permission: string): void {
  if (context.admin.is_owner !== 1 && !context.permissions.has(permission)) {
    throw new ApiError(403, "FORBIDDEN", "برای این عملیات مجوز ندارید.");
  }
}

export async function assertCanManageAdmin(env: Env, actor: AuthContext, targetAdminId: string, action: "edit" | "delete" | "roles"): Promise<void> {
  const target = await first<{ is_owner: number; id: string }>(env.DB,
    "SELECT id,is_owner FROM admins WHERE id=?", targetAdminId);
  if (!target) throw new ApiError(404, "ADMIN_NOT_FOUND", "مدیر موردنظر پیدا نشد.");
  if (target.is_owner === 1 && actor.admin.id !== target.id) {
    throw new ApiError(403, "OWNER_PROTECTED", "مدیرکل اصلی قابل حذف یا تنزل دسترسی توسط دیگران نیست.");
  }
  if (actor.admin.id === target.id && action === "roles" && actor.admin.is_owner !== 1) {
    throw new ApiError(403, "SELF_ROLE_CHANGE", "تغییر نقش خودتان مجاز نیست.");
  }
}
