import type { Env } from "../types";
import { requireAdmin } from "../security/auth";
import { sha256Hex, randomToken } from "../security/crypto";
import { all, first } from "../db";
import { ApiError, json, newId, nowIso, readJson } from "../utils";
import { writeAudit } from "../services/audit";

type Row = Record<string, unknown>;
type InboundMapping = { inbound_ids: string[] };
const enc = new TextEncoder();
const SETTING_FIELDS = new Set(["protocol","inbound_id","inbound_ids","traffic_limit_gb","expire_days","concurrent_connections","speed_limit_mbps","server"]);
export function validateSettings(value: unknown, requireInbound = true): Row {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new ApiError(400,"INVALID_ULTRA_SETTINGS","تنظیمات Ultra معتبر نیست.");
  const input=value as Row; for(const k of Object.keys(input)) if(!SETTING_FIELDS.has(k)) throw new ApiError(400,"UNSUPPORTED_ULTRA_SETTING","فیلد تنظیمات پشتیبانی نمی‌شود.");
  const protocol=input.protocol===undefined?"vless":input.protocol; if(typeof protocol!=="string"||!["vless","vmess","trojan","shadowsocks","reality"].includes(protocol)) throw new ApiError(400,"INVALID_ULTRA_SETTINGS","پروتکل معتبر نیست.");
  const server=input.server===undefined?"Beta":input.server; if(typeof server!=="string"||!server.trim()||server.length>80) throw new ApiError(400,"INVALID_ULTRA_SETTINGS","نام سرور معتبر نیست.");
  const out:Row={protocol,server};
  const rawInboundIds=input.inbound_ids;
  if(rawInboundIds!==undefined&&(!Array.isArray(rawInboundIds)||rawInboundIds.length<1||rawInboundIds.length>20)) throw new ApiError(400,"INVALID_ULTRA_SETTINGS","یک یا چند inbound معتبر انتخاب کنید.");
  const rawIds: unknown[]=rawInboundIds===undefined?(input.inbound_id===undefined?[]:[input.inbound_id]):rawInboundIds;
  if(requireInbound&&rawIds.length<1) throw new ApiError(400,"INVALID_ULTRA_SETTINGS","برای هر پنل inbound همان پنل را انتخاب کنید.");
  if(rawIds.length){if(rawIds.some((id)=>typeof id!=="string"||!id.trim()||id.length>100)||new Set(rawIds.map((id)=>String(id).trim())).size!==rawIds.length) throw new ApiError(400,"INVALID_ULTRA_SETTINGS","شناسه inbound معتبر نیست.");out.inbound_ids=rawIds.map((id)=>String(id).trim());}
  for(const [field,max] of [["traffic_limit_gb",1_000_000_000],["expire_days",365_000],["concurrent_connections",1_000_000],["speed_limit_mbps",1_000_000]] as const){ if(input[field]===undefined) continue; const n=input[field]; if(typeof n!=="number"||!Number.isFinite(n)||n<0||n>max||(field!=="traffic_limit_gb"&&!Number.isInteger(n))) throw new ApiError(400,"INVALID_ULTRA_SETTINGS","مقدار عددی تنظیمات معتبر نیست."); out[field]=n; }
  return out;
}
function origin(value: unknown): string {
  if (typeof value !== "string" || value.length > 253) throw new ApiError(400,"INVALID_ULTRA_ORIGIN","مبدأ HTTPS پنل معتبر نیست.");
  let u: URL; try { u = new URL(value); } catch { throw new ApiError(400,"INVALID_ULTRA_ORIGIN","مبدأ HTTPS پنل معتبر نیست."); }
  const host = u.hostname.toLowerCase();
  if (u.protocol !== "https:" || u.username || u.password || u.port || u.pathname !== "/" || u.search || u.hash || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal") || !host.includes(".") || /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(":")) throw new ApiError(400,"INVALID_ULTRA_ORIGIN","فقط origin عمومی HTTPS بدون پورت یا مسیر پذیرفته می‌شود.");
  return `https://${host}`;
}
function key(value?: string): Uint8Array {
  if (!value) throw new ApiError(503,"ULTRA_ENCRYPTION_UNAVAILABLE","ULTRA_API_TOKEN_ENCRYPTION_KEY تنظیم نشده است.");
  let b: Uint8Array; try { b=Uint8Array.from(atob(value.replace(/-/g,"+").replace(/_/g,"/")),c=>c.charCodeAt(0)); } catch { b=new Uint8Array(); }
  if (b.length!==32) throw new ApiError(503,"ULTRA_ENCRYPTION_UNAVAILABLE","کلید رمزگذاری Ultra باید Base64 از ۳۲ بایت باشد."); return b;
}
async function seal(env: Env, id: string, token: string) {
  const iv=crypto.getRandomValues(new Uint8Array(12)); const k=await crypto.subtle.importKey("raw",key(env.ULTRA_API_TOKEN_ENCRYPTION_KEY).buffer as ArrayBuffer,"AES-GCM",false,["encrypt"]);
  const ciphertext=await crypto.subtle.encrypt({name:"AES-GCM",iv,additionalData:enc.encode(`ezpacket:ultra-token:v1:${id}`)},k,enc.encode(token));
  return {ciphertext:btoa(String.fromCharCode(...new Uint8Array(ciphertext))),iv:btoa(String.fromCharCode(...iv))};
}
async function openToken(env: Env,row: Row): Promise<string> {
  try { const k=await crypto.subtle.importKey("raw",key(env.ULTRA_API_TOKEN_ENCRYPTION_KEY).buffer as ArrayBuffer,"AES-GCM",false,["decrypt"]); const iv=Uint8Array.from(atob(String(row.token_iv)),c=>c.charCodeAt(0)); const ct=Uint8Array.from(atob(String(row.token_ciphertext)),c=>c.charCodeAt(0)); const out=await crypto.subtle.decrypt({name:"AES-GCM",iv,additionalData:enc.encode(`ezpacket:ultra-token:v1:${row.id}`)},k,ct); return new TextDecoder().decode(out); } catch { throw new ApiError(503,"ULTRA_ENCRYPTION_UNAVAILABLE","رمزگشایی کلید Ultra ممکن نیست."); }
}
function publicRow(r: Row) { return { id:r.id,instance_id:r.instance_id,name:r.name,origin:r.origin,created_at:r.created_at,token_created_at:r.token_created_at,rotated_at:r.rotated_at,status:r.status,settings_version:r.settings_version,last_error:r.last_error }; }
function inboundMapping(value: unknown): InboundMapping { const input=value&&typeof value==="object"&&!Array.isArray(value)?value as Row:{};const ids=input.inbound_ids??(input.inbound_id===undefined?[]:[input.inbound_id]);if(!Array.isArray(ids)||ids.length<1||ids.length>20||ids.some((id: unknown)=>typeof id!=="string"||!id.trim())||new Set(ids.map((id: unknown)=>String(id).trim())).size!==ids.length)throw new ApiError(400,"INVALID_ULTRA_SETTINGS","نگاشت inbound این پنل معتبر نیست.");return {inbound_ids:ids.map((id: unknown)=>String(id).trim())}; }
async function callUltra(env: Env,row: Row,path: string,method="GET",body?:unknown) {
  const token=await openToken(env,row); let response: Response;
  try { response=await fetch(`${String(row.origin)}${path}`,{method,redirect:"error",signal:AbortSignal.timeout(9000),headers:{authorization:`Bearer ${token}`,accept:"application/json",...(body?{"content-type":"application/json"}:{})},...(body?{body:JSON.stringify(body)}:{})}); } catch { throw new ApiError(502,"ULTRA_UNCERTAIN","نتیجه ارتباط با Ultra نامشخص است."); }
  if (!response.ok) {
    if (response.status >= 500) throw new ApiError(502,"ULTRA_UNCERTAIN","نتیجهٔ درخواست ساخت کاربر در Ultra نامشخص است.");
    throw new ApiError(response.status,"ULTRA_REQUEST_FAILED",`Ultra پاسخ ${response.status} داد.`);
  }
  try { return await response.json() as Record<string,unknown>; }
  catch { throw new ApiError(502,"ULTRA_UNCERTAIN","پاسخ ساخت کاربر از Ultra قابل پردازش نبود؛ نتیجه نامشخص است."); }
}

export async function createUltraUser(env: Env, instanceId: string, body: Row): Promise<Record<string,unknown>> {
  const row=await first<Row>(env.DB,"SELECT * FROM ultra_instances WHERE id=? AND status='active'",instanceId);
  if(!row) throw new ApiError(404,"ULTRA_NOT_FOUND","Ultra فعال پیدا نشد.");
  if(typeof body.username!=="string"||!body.username.trim()) throw new ApiError(400,"USERNAME_REQUIRED","نام کاربری برای هر کاربر لازم است.");
  const allowed=new Set(["username","protocol","inbound_id","inbound_ids","traffic_limit_gb","expire_days","concurrent_connections","speed_limit_mbps","server","idempotency_key"]);
  for(const k of Object.keys(body)) if(!allowed.has(k)) throw new ApiError(400,"UNSUPPORTED_ULTRA_SETTING","فیلد کاربر پشتیبانی نمی‌شود.");
  if(body.inbound_id!==undefined&&body.inbound_ids!==undefined) throw new ApiError(400,"AMBIGUOUS_INBOUNDS","فقط یکی از inbound_id یا inbound_ids را ارسال کنید.");
  const idempotencyKey=body.idempotency_key;
  if(idempotencyKey!==undefined&&(typeof idempotencyKey!=="string"||!/^[A-Za-z0-9._:-]{16,160}$/.test(idempotencyKey))) throw new ApiError(400,"INVALID_IDEMPOTENCY_KEY","کلید یکتای ایجاد کاربر معتبر نیست.");
  const shared=await first<Row>(env.DB,"SELECT settings_json FROM ultra_shared_settings WHERE id='default'");
  const mapping=inboundMapping(JSON.parse(String(row.settings_json||"{}")));
  const userOverrides={...body}; delete userOverrides.username; delete userOverrides.idempotency_key;
  if(userOverrides.inbound_id!==undefined){userOverrides.inbound_ids=[userOverrides.inbound_id];delete userOverrides.inbound_id;}
  const payload={...JSON.parse(String(shared?.settings_json||"{}")),...mapping,...userOverrides,username:body.username.trim(),...(idempotencyKey?{idempotency_key:idempotencyKey}:{})};
  return callUltra(env,row,"/api/ultra/v1/users","POST",payload);
}
export async function handleUltraApi(request: Request,env: Env,path: string,requestId: string): Promise<Response|null> {
  if (path==="/api/ultra/enroll" && request.method==="POST") {
    const b=await readJson<Row>(request); const code=String(b.pairing_code??""); const id=String(b.instance_id??""); const name=String(b.name??""); const token=String(b.token??""); const rid=String(b.request_id??"");
    if (!/^ezpck_[A-Za-z0-9_-]{40,100}$/.test(token)||!/^uzi_[A-Za-z0-9_-]{20,80}$/.test(id)||!/^[A-Za-z0-9_-]{24,100}$/.test(rid)||!name||name.length>80||code.length<20) throw new ApiError(400,"INVALID_ENROLLMENT","درخواست اتصال معتبر نیست.");
    const digest=await sha256Hex(token); const existing=await first<Row>(env.DB,"SELECT * FROM ultra_instances WHERE instance_id=?",id);
    if(existing){const prev=await first<Row>(env.DB,"SELECT * FROM ultra_rotation_requests WHERE request_id=?",rid);if(prev&&prev.instance_id===existing.id&&prev.token_digest===digest)return json({ok:true,instance_id:id});}
    const pair=await first<Row>(env.DB,"SELECT * FROM ultra_pairings WHERE code_hash=? AND consumed_at IS NULL AND expires_at>?",await sha256Hex(code),nowIso());
    if (!pair || pair.expected_name!==name || b.origin!==pair.expected_origin) throw new ApiError(403,"PAIRING_REJECTED","کد اتصال یا مبدأ مطابق ثبت مالک نیست.");
    const instanceId=newId("ultra_"); const sealed=await seal(env,instanceId,token); const stamp=nowIso();
    const panelKey="ezpb_"+randomToken(32); const panelKeyHash=await sha256Hex(panelKey);
    if (existing) {
      const prev=await first<Row>(env.DB,"SELECT * FROM ultra_rotation_requests WHERE request_id=?",rid);
      if (prev && prev.instance_id===existing.id && prev.token_digest===digest) return json({ok:true,instance_id:id});
      if (existing.origin!==pair.expected_origin || existing.name!==name) throw new ApiError(409,"INSTANCE_MISMATCH","مبدأ یا نام Ultra با رکورد موجود برابر نیست.");
      const rotated=await seal(env,String(existing.id),token);
      await env.DB.batch([env.DB.prepare("UPDATE ultra_pairings SET consumed_at=? WHERE id=? AND consumed_at IS NULL").bind(stamp,pair.id),env.DB.prepare("UPDATE ultra_instances SET token_ciphertext=?,token_iv=?,token_digest=?,token_created_at=?,rotated_at=?,updated_at=?,status='active',last_error=NULL,panel_key_hash=? WHERE id=?").bind(rotated.ciphertext,rotated.iv,digest,String(b.created_at??stamp),stamp,stamp,panelKeyHash,existing.id),env.DB.prepare("INSERT INTO ultra_rotation_requests(request_id,instance_id,token_digest,created_at,status) VALUES(?,?,?,?,?)").bind(rid,existing.id,digest,stamp,"active")]);
      await writeAudit(env,{actorType:"system",eventType:"ultra.rotate",targetType:"ultra_instance",targetId:String(existing.id),details:{instance_id:id},requestId}); return json({ok:true,instance_id:id,panel_key:panelKey});
    }
    await env.DB.batch([env.DB.prepare("UPDATE ultra_pairings SET consumed_at=? WHERE id=? AND consumed_at IS NULL").bind(stamp,pair.id),env.DB.prepare("INSERT INTO ultra_instances(id,instance_id,name,origin,token_ciphertext,token_iv,token_digest,token_created_at,status,created_at,updated_at,panel_key_hash) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)").bind(instanceId,id,name,pair.expected_origin,sealed.ciphertext,sealed.iv,digest,String(b.created_at??stamp),"active",stamp,stamp,panelKeyHash),env.DB.prepare("INSERT INTO ultra_rotation_requests(request_id,instance_id,token_digest,created_at,status) VALUES(?,?,?,?,?)").bind(rid,instanceId,digest,stamp,"active")]);
    await writeAudit(env,{actorType:"system",eventType:"ultra.enroll",targetType:"ultra_instance",targetId:instanceId,details:{name,instance_id:id},requestId}); return json({ok:true,instance_id:id,panel_key:panelKey},201);
  }
  if (!path.startsWith("/api/admin/ultra")) return null;
  const auth=await requireAdmin(request,env); if (auth.admin.is_owner!==1) throw new ApiError(403,"OWNER_ONLY","مدیریت Ultra فقط برای مالک مجاز است.");
  if(path==="/api/admin/ultra/settings"&&request.method==="GET"){ const row=await first<Row>(env.DB,"SELECT settings_json,version,updated_at FROM ultra_shared_settings WHERE id='default'"); return json({settings:JSON.parse(String(row?.settings_json||"{}")),version:Number(row?.version||0),updated_at:row?.updated_at||null}); }
  if(path==="/api/admin/ultra/settings"&&request.method==="PUT"){ const b=await readJson<Row>(request); const settings=validateSettings(b.settings,false); const old=await first<Row>(env.DB,"SELECT version FROM ultra_shared_settings WHERE id='default'"); const version=Number(old?.version||0)+1; await env.DB.prepare("INSERT INTO ultra_shared_settings(id,settings_json,version,updated_at,updated_by) VALUES('default',?,?,?,?) ON CONFLICT(id) DO UPDATE SET settings_json=excluded.settings_json,version=excluded.version,updated_at=excluded.updated_at,updated_by=excluded.updated_by").bind(JSON.stringify(settings),version,nowIso(),auth.admin.id).run(); await writeAudit(env,{actorType:"admin",actorId:auth.admin.id,eventType:"ultra.settings.shared.save",targetType:"ultra_settings",targetId:"default",details:{version,fields:Object.keys(settings)},requestId}); return json({settings,version}); }
  if (path==="/api/admin/ultra/pairings" && request.method==="POST") {
    const b=await readJson<Row>(request); const target=origin(b.origin); const name=String(b.name??"").trim(); if (!name||name.length>80) throw new ApiError(400,"INVALID_NAME","نام Ultra معتبر نیست.");
    const code=randomToken(24); const id=newId("upair_"); const expires=new Date(Date.now()+10*60_000).toISOString();
    await env.DB.prepare("INSERT INTO ultra_pairings(id,expected_origin,expected_name,code_hash,expires_at,created_by,created_at) VALUES(?,?,?,?,?,?,?)").bind(id,target,name,await sha256Hex(code),expires,auth.admin.id,nowIso()).run();
    return json({pairing_code:code,origin:target,name,expires_at:expires},201);
  }
  if (path==="/api/admin/ultra/instances" && request.method==="GET") return json({instances:await all<Row>(env.DB,"SELECT * FROM ultra_instances ORDER BY created_at DESC").then(async rows=>Promise.all(rows.map(async r=>({...publicRow(r),settings:JSON.parse(String(r.settings_json||"{}")),apply_status:await first<Row>(env.DB,"SELECT status,error_code,attempted_version,applied_version FROM ultra_settings_apply WHERE instance_id=?",r.id)}))))});
  const createMatch=path.match(/^\/api\/admin\/ultra\/instances\/([^/]+)\/users$/);
  if (createMatch && request.method==="POST") {
    const body=await readJson<Row>(request); const instanceId=decodeURIComponent(createMatch[1]!); const created=await createUltraUser(env,instanceId,{...body,idempotency_key:body.idempotency_key??(requestId.length>=16?requestId:undefined)});
    await writeAudit(env,{actorType:"admin",actorId:auth.admin.id,eventType:"ultra.user.create",targetType:"ultra_instance",targetId:instanceId,details:{username:String(body.username||"")},requestId}); return json(created,201);
  }
  const match=path.match(/^\/api\/admin\/ultra\/instances\/([^/]+)\/(inbounds|settings|revoke)$/);
  if (match) {
    const row=await first<Row>(env.DB,"SELECT * FROM ultra_instances WHERE id=?",decodeURIComponent(match[1]!)); if (!row) throw new ApiError(404,"ULTRA_NOT_FOUND","Ultra پیدا نشد.");
    if (match[2]==="inbounds" && request.method==="GET") return json(await callUltra(env,row,"/api/ultra/v1/inbounds"));
    if (match[2]==="settings" && request.method==="PUT") { const b=await readJson<Row>(request); const input=b.settings??b; if(!input||typeof input!=="object"||Array.isArray(input)||Object.keys(input).some(k=>k!=="inbound_id"&&k!=="inbound_ids"))throw new ApiError(400,"UNSUPPORTED_ULTRA_SETTING","فقط نگاشت inbound این پنل قابل ذخیره است."); const settings=inboundMapping(input);const current=await callUltra(env,row,"/api/ultra/v1/inbounds");const available=Array.isArray(current.inbounds)?current.inbounds as Row[]:[];if(settings.inbound_ids.some(id=>!available.some(item=>String(item.id)===id&&item.enabled===true)))throw new ApiError(400,"INVALID_ULTRA_INBOUND","همه inboundهای انتخاب‌شده باید در همین Ultra فعال باشند.");await env.DB.prepare("UPDATE ultra_instances SET settings_json=?,updated_at=? WHERE id=?").bind(JSON.stringify(settings),nowIso(),row.id).run(); await writeAudit(env,{actorType:"admin",actorId:auth.admin.id,eventType:"ultra.settings.override.save",targetType:"ultra_instance",targetId:String(row.id),details:{fields:Object.keys(settings)},requestId}); return json({settings}); }
    if (match[2]==="settings" && request.method==="POST") { const shared=await first<Row>(env.DB,"SELECT settings_json,version FROM ultra_shared_settings WHERE id='default'"); const version=Number(shared?.version||0); const settings=validateSettings({...JSON.parse(String(shared?.settings_json||"{}")),...inboundMapping(JSON.parse(String(row.settings_json||"{}")))},true); const sendVersion=Math.max(version,Number(row.settings_version)+1); try{const result=await callUltra(env,row,"/api/ultra/v1/settings","PUT",{version:sendVersion,settings}); const applied=Number(result.version||sendVersion); await env.DB.prepare("UPDATE ultra_instances SET settings_version=?,updated_at=?,last_error=NULL WHERE id=?").bind(applied,nowIso(),row.id).run(); await env.DB.prepare("INSERT INTO ultra_settings_apply(instance_id,attempted_version,applied_version,status,error_code,updated_at) VALUES(?,?,?,'applied',NULL,?) ON CONFLICT(instance_id) DO UPDATE SET attempted_version=excluded.attempted_version,applied_version=excluded.applied_version,status='applied',error_code=NULL,updated_at=excluded.updated_at").bind(row.id,sendVersion,applied,nowIso()).run(); return json({ok:true,version:applied,status:"applied"});}catch(error){const code=error instanceof ApiError?error.code:"ULTRA_FAILED";await env.DB.prepare("UPDATE ultra_instances SET last_error=?,updated_at=? WHERE id=?").bind(code,nowIso(),row.id).run();await env.DB.prepare("INSERT INTO ultra_settings_apply(instance_id,attempted_version,applied_version,status,error_code,updated_at) VALUES(?,?,?,'failed',?,?) ON CONFLICT(instance_id) DO UPDATE SET attempted_version=excluded.attempted_version,status='failed',error_code=excluded.error_code,updated_at=excluded.updated_at").bind(row.id,sendVersion,Number(row.settings_version||0),code,nowIso()).run();throw error;} }
    if (match[2]==="revoke" && request.method==="POST") { if(row.status==="revoked")return json({ok:true,status:"revoked"}); try{await callUltra(env,row,"/api/ultra/v1/revoke","POST",{});}catch(error){const code=error instanceof ApiError?error.code:"ULTRA_UNCERTAIN";await env.DB.prepare("UPDATE ultra_instances SET status='revoke_pending',last_error=?,updated_at=? WHERE id=?").bind(code,nowIso(),row.id).run();throw error;} await env.DB.prepare("UPDATE ultra_instances SET status='revoked',token_ciphertext='',token_iv='',last_error=NULL,updated_at=? WHERE id=?").bind(nowIso(),row.id).run(); return json({ok:true,status:"revoked"}); }
  }
  if(path==="/api/admin/ultra/apply-all"&&request.method==="POST"){ const instances=await all<Row>(env.DB,"SELECT * FROM ultra_instances WHERE status='active' ORDER BY created_at"); const results=[]; const shared=await first<Row>(env.DB,"SELECT settings_json,version FROM ultra_shared_settings WHERE id='default'"); const version=Number(shared?.version||0); for(const row of instances){ try { const settings=validateSettings({...JSON.parse(String(shared?.settings_json||"{}")),...inboundMapping(JSON.parse(String(row.settings_json||"{}")))},true); const sendVersion=Math.max(version,Number(row.settings_version)+1); const result=await callUltra(env,row,"/api/ultra/v1/settings","PUT",{version:sendVersion,settings}); const applied=Number(result.version||sendVersion); await env.DB.prepare("UPDATE ultra_instances SET settings_version=?,updated_at=?,last_error=NULL WHERE id=?").bind(applied,nowIso(),row.id).run(); await env.DB.prepare("INSERT INTO ultra_settings_apply(instance_id,attempted_version,applied_version,status,error_code,updated_at) VALUES(?,?,?,'applied',NULL,?) ON CONFLICT(instance_id) DO UPDATE SET attempted_version=excluded.attempted_version,applied_version=excluded.applied_version,status='applied',error_code=NULL,updated_at=excluded.updated_at").bind(row.id,sendVersion,applied,nowIso()).run(); results.push({id:row.id,name:row.name,status:"applied",version:applied}); } catch(error){ const code=error instanceof ApiError?error.code:"ULTRA_FAILED"; await env.DB.prepare("UPDATE ultra_instances SET last_error=?,updated_at=? WHERE id=?").bind(code,nowIso(),row.id).run(); await env.DB.prepare("INSERT INTO ultra_settings_apply(instance_id,attempted_version,applied_version,status,error_code,updated_at) VALUES(?,?,?,'failed',?,?) ON CONFLICT(instance_id) DO UPDATE SET attempted_version=excluded.attempted_version,status='failed',error_code=excluded.error_code,updated_at=excluded.updated_at").bind(row.id,Math.max(version,Number(row.settings_version)+1),Number(row.settings_version||0),code,nowIso()).run(); results.push({id:row.id,name:row.name,status:"failed",error:code}); } } await writeAudit(env,{actorType:"admin",actorId:auth.admin.id,eventType:"ultra.settings.apply_all",targetType:"ultra_settings",targetId:"default",details:{count:results.length,applied:results.filter(x=>x.status==="applied").length,failed:results.filter(x=>x.status==="failed").length},requestId}); return json({results}); }
  return null;
}
