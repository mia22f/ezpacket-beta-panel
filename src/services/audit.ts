import type { Env } from "../types";
import { newId } from "../utils";

export interface AuditInput {
  actorType: "admin" | "user" | "system";
  actorId?: string | null;
  eventType: string;
  targetType?: string | null;
  targetId?: string | null;
  details?: Record<string, unknown>;
  result?: "success" | "denied" | "failure";
  requestId?: string | null;
}

const SENSITIVE_KEY = /(token|password|secret|authorization|api.?key|cvc|card.?number|receipt.?url)/i;
function redact(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redact);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, item]) => [
    key,
    SENSITIVE_KEY.test(key) ? "[حذف‌شده]" : redact(item),
  ]));
}

export function prepareAudit(env: Env, input: AuditInput, onlyIfPreviousChange = false): D1PreparedStatement {
  const sql = onlyIfPreviousChange
    ? `INSERT INTO audit_logs(id,actor_type,actor_id,event_type,target_type,target_id,details_json,result,request_id)
       SELECT ?,?,?,?,?,?,?,?,? WHERE changes()=1`
    : `INSERT INTO audit_logs(id,actor_type,actor_id,event_type,target_type,target_id,details_json,result,request_id)
       VALUES(?,?,?,?,?,?,?,?,?)`;
  return env.DB.prepare(sql).bind(
    newId("audit_"),
    input.actorType,
    input.actorId ?? null,
    input.eventType.slice(0, 120),
    input.targetType ?? null,
    input.targetId ?? null,
    JSON.stringify(redact(input.details ?? {})),
    input.result ?? "success",
    input.requestId ?? null,
  );
}

export async function writeAudit(env: Env, input: AuditInput): Promise<void> {
  await prepareAudit(env, input).run();
}
