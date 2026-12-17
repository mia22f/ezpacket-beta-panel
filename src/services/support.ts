import type { Env } from "../types";
import { all, first } from "../db";
import { prepareAudit, writeAudit } from "./audit";
import { ApiError, newId, text } from "../utils";

const SUBJECTS: Record<string, string> = {
  outage: "قطعی کانفیگ",
  connection: "اتصال برقرار نمی‌شود",
  usage: "مشکل در استفاده",
  replace: "درخواست تعویض کانفیگ",
  payment: "مشکل پرداخت",
  other: "سایر موارد",
};

export async function createTicket(env: Env, userId: string, subjectKey: string, message: string): Promise<{ id: string; publicCode: string }> {
  const subject = subjectKey === "custom" ? "موضوع دلخواه" : SUBJECTS[subjectKey];
  if (!subject) throw new ApiError(400, "INVALID_TICKET_SUBJECT", "موضوع پشتیبانی معتبر نیست.");
  const body = text(message, 2500);
  if (body.length < 3) throw new ApiError(400, "INVALID_TICKET_MESSAGE", "پیام پشتیبانی را کامل‌تر بنویسید.");
  const id = newId("tkt_");
  const publicCode = `EZ-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
  await env.DB.batch([
    env.DB.prepare("INSERT INTO support_tickets(id,public_code,user_id,subject_key,subject,status) VALUES(?,?,?,?,?,'open')")
      .bind(id, publicCode, userId, subjectKey, subject),
    env.DB.prepare("INSERT INTO support_messages(id,ticket_id,sender_type,sender_id,body) VALUES(?,?,'user',?,?)")
      .bind(newId("msg_"), id, userId, body),
  ]);
  await writeAudit(env, { actorType: "user", actorId: userId, eventType: "support.ticket.create", targetType: "ticket", targetId: id, details: { subject_key: subjectKey } });
  return { id, publicCode };
}

export async function listTickets(env: Env, limit: number, offset: number, status?: string, search = ""): Promise<Array<Record<string, unknown>>> {
  const validStatus = ["open", "claimed", "closed"].includes(status ?? "") ? status : null;
  const query = text(search, 100);
  const pattern = `%${query}%`;
  return all(env.DB,
    `SELECT t.id,t.public_code,t.user_id,t.subject,t.status,t.assigned_admin_id,t.last_response_at,t.created_at,t.updated_at,u.telegram_id,u.username,u.first_name,a.display_name AS assigned_admin
       FROM support_tickets t JOIN users u ON u.id=t.user_id LEFT JOIN admins a ON a.id=t.assigned_admin_id
      WHERE (? IS NULL OR t.status=?) AND (?='' OR t.public_code LIKE ? OR t.subject LIKE ? OR u.telegram_id LIKE ? OR COALESCE(u.username,'') LIKE ?)
      ORDER BY t.updated_at DESC LIMIT ? OFFSET ?`,
    validStatus, validStatus, query, pattern, pattern, pattern, pattern, limit, offset);
}
export async function ticketDetails(env: Env, ticketId: string): Promise<{ ticket: Record<string, unknown>; messages: Array<Record<string, unknown>> }> {
  const ticket = await first<Record<string, unknown>>(env.DB,
    `SELECT t.*,u.telegram_id,u.username,u.first_name,a.display_name AS assigned_admin
       FROM support_tickets t JOIN users u ON u.id=t.user_id LEFT JOIN admins a ON a.id=t.assigned_admin_id WHERE t.id=?`, ticketId);
  if (!ticket) throw new ApiError(404, "TICKET_NOT_FOUND", "درخواست پشتیبانی پیدا نشد.");
  const messages = await all<Record<string, unknown>>(env.DB,
    "SELECT id,sender_type,sender_id,body,created_at FROM support_messages WHERE ticket_id=? ORDER BY created_at ASC", ticketId);
  return { ticket, messages };
}

export async function claimTicket(env: Env, adminId: string, ticketId: string): Promise<void> {
  const result = await env.DB.prepare(
    "UPDATE support_tickets SET status='claimed',assigned_admin_id=?,updated_at=? WHERE id=? AND status='open' AND assigned_admin_id IS NULL",
  ).bind(adminId, new Date().toISOString(), ticketId).run();
  if ((result.meta?.changes ?? 0) !== 1) throw new ApiError(409, "TICKET_ALREADY_CLAIMED", "این درخواست قبلاً پذیرفته شده یا دیگر باز نیست.");
  await env.DB.batch([
    env.DB.prepare("INSERT INTO support_assignments(id,ticket_id,to_admin_id,action,actor_admin_id) VALUES(?,?,?,'claimed',?)")
      .bind(newId("asg_"), ticketId, adminId, adminId),
    env.DB.prepare("INSERT INTO support_messages(id,ticket_id,sender_type,sender_id,body) VALUES(?,?,'system',?,'درخواست توسط پشتیبانی پذیرفته شد.')")
      .bind(newId("msg_"), ticketId, adminId),
  ]);
  await writeAudit(env, { actorType: "admin", actorId: adminId, eventType: "support.ticket.claim", targetType: "ticket", targetId: ticketId });
}

export async function replyToTicket(env: Env, adminId: string, ticketId: string, bodyInput: string): Promise<{ userTelegramId: string }> {
  const body = text(bodyInput, 2500);
  if (body.length < 1) throw new ApiError(400, "EMPTY_REPLY", "پاسخ را بنویسید.");
  const ticket = await first<{ id: string; user_id: string; assigned_admin_id: string | null; status: string; telegram_id: string }>(
    env.DB,
    `SELECT t.id,t.user_id,t.assigned_admin_id,t.status,u.telegram_id FROM support_tickets t JOIN users u ON u.id=t.user_id WHERE t.id=?`, ticketId);
  if (!ticket) throw new ApiError(404, "TICKET_NOT_FOUND", "درخواست پشتیبانی پیدا نشد.");
  if (ticket.status !== "claimed" || ticket.assigned_admin_id !== adminId) throw new ApiError(403, "TICKET_NOT_ASSIGNED", "فقط ادمین مسئول می‌تواند به این گفتگو پاسخ دهد.");
  await env.DB.batch([
    env.DB.prepare("INSERT INTO support_messages(id,ticket_id,sender_type,sender_id,body) VALUES(?,?,'admin',?,?)")
      .bind(newId("msg_"), ticketId, adminId, body),
    env.DB.prepare("UPDATE support_tickets SET last_response_at=?,updated_at=? WHERE id=?")
      .bind(new Date().toISOString(), new Date().toISOString(), ticketId),
  ]);
  await writeAudit(env, { actorType: "admin", actorId: adminId, eventType: "support.ticket.reply", targetType: "ticket", targetId: ticketId });
  return { userTelegramId: ticket.telegram_id };
}

export async function transferTicket(env: Env, actorId: string, ticketId: string, targetAdminId: string, note = ""): Promise<void> {
  const target = await first<{ id: string }>(env.DB,
    `SELECT a.id FROM admins a WHERE a.id=? AND a.active=1 AND
      (a.is_owner=1 OR EXISTS (SELECT 1 FROM admin_roles ar JOIN role_permissions rp ON rp.role_id=ar.role_id
        JOIN permissions p ON p.id=rp.permission_id WHERE ar.admin_id=a.id AND p.name='support.reply'))`, targetAdminId);
  if (!target) throw new ApiError(400, "INVALID_TRANSFER_TARGET", "مدیر مقصد فعال نیست یا مجوز پاسخ‌گویی به تیکت ندارد.");
  const ticket = await first<{ assigned_admin_id: string | null; status: string }>(env.DB,
    "SELECT assigned_admin_id,status FROM support_tickets WHERE id=?", ticketId);
  if (!ticket || ticket.status !== "claimed" || !ticket.assigned_admin_id) throw new ApiError(409, "TICKET_NOT_CLAIMED", "فقط درخواست پذیرفته‌شده قابل انتقال است.");
  if (ticket.assigned_admin_id === targetAdminId) throw new ApiError(409, "TICKET_ALREADY_ASSIGNED", "این مدیر هم‌اکنون مسئول درخواست است.");
  const results = await env.DB.batch([
    env.DB.prepare("UPDATE support_tickets SET assigned_admin_id=?,updated_at=? WHERE id=? AND assigned_admin_id=? AND status='claimed'")
      .bind(targetAdminId, new Date().toISOString(), ticketId, ticket.assigned_admin_id),
    env.DB.prepare("INSERT INTO support_assignments(id,ticket_id,from_admin_id,to_admin_id,action,actor_admin_id,note) SELECT ?,?,?,?,'transferred',?,? WHERE changes()=1")
      .bind(newId("asg_"), ticketId, ticket.assigned_admin_id, targetAdminId, actorId, text(note, 300)),
    env.DB.prepare("INSERT INTO support_messages(id,ticket_id,sender_type,sender_id,body) SELECT ?,?,'system',?,'مسئولیت درخواست به کارشناس دیگری منتقل شد.' WHERE changes()=1")
      .bind(newId("msg_"), ticketId, actorId),
    prepareAudit(env, { actorType: "admin", actorId, eventType: "support.ticket.transfer", targetType: "ticket", targetId: ticketId,
      details: { target_admin_id: targetAdminId } }, true),
  ]);
  if ((results[0]?.meta?.changes ?? 0) !== 1) throw new ApiError(409, "TICKET_CHANGED", "مسئولیت درخواست هم‌زمان تغییر کرده است.");
}

export async function setTicketClosed(env: Env, adminId: string, ticketId: string, closed: boolean): Promise<void> {
  const from = closed ? "claimed" : "closed";
  const to = closed ? "closed" : "open";
  const result = await env.DB.prepare(
    "UPDATE support_tickets SET status=?,assigned_admin_id=CASE WHEN ?='open' THEN NULL ELSE assigned_admin_id END,updated_at=? WHERE id=? AND status=?",
  ).bind(to, to, new Date().toISOString(), ticketId, from).run();
  if ((result.meta?.changes ?? 0) !== 1) throw new ApiError(409, "TICKET_STATE_INVALID", "وضعیت درخواست برای این عملیات مناسب نیست.");
  await env.DB.prepare("INSERT INTO support_assignments(id,ticket_id,action,actor_admin_id) VALUES(?,?,?,?)")
    .bind(newId("asg_"), ticketId, closed ? "closed" : "reopened", adminId).run();
  await writeAudit(env, { actorType: "admin", actorId: adminId, eventType: closed ? "support.ticket.close" : "support.ticket.reopen", targetType: "ticket", targetId: ticketId });
}
