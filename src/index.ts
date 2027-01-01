import type { Env } from "./types";
import { handleAuth } from "./api/auth";
import { handleAdminApi } from "./api/admin";
import { handleStoreApi } from "./api/store";
import { handleUltraApi } from "./api/ultra";
import { handlePanelApi } from "./api/panel";
import { handlePublicApi } from "./api/public";
import { handleTelegramWebhook } from "./api/telegram-webhook";
import { first } from "./db";
import { ApiError, fail, json, newId } from "./utils";

function requestId(request: Request): string {
  const given = request.headers.get("x-request-id") ?? "";
  return /^[A-Za-z0-9_-]{8,80}$/.test(given) ? given : newId("req_");
}

function secure(response: Response, env: Env): Response {
  const headers = new Headers(response.headers);
  headers.set("x-content-type-options", "nosniff");
  headers.set("x-frame-options", "DENY");
  headers.set("referrer-policy", "no-referrer");
  headers.set("permissions-policy", "camera=(), microphone=(), geolocation=()");
  headers.set("content-security-policy", "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'");
  if (env.APP_ENV !== "development" && env.APP_ENV !== "test") headers.set("strict-transport-security", "max-age=31536000; includeSubDomains");
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

async function health(env: Env): Promise<Response> {
  let database = false;
  try { database = (await first<{ ok: number }>(env.DB, "SELECT 1 AS ok"))?.ok === 1; } catch { database = false; }
  const topicCount = await first<{ count: number }>(env.DB,
    "SELECT COUNT(*) AS count FROM telegram_topics t JOIN telegram_admin_chats c ON c.chat_id=t.chat_id WHERE c.is_verified=1 AND t.is_active=1").catch(() => null);
  return json({
    status: database ? "ok" : "degraded",
    environment: env.APP_ENV,
    services: {
      database,
      telegram_token_configured: Boolean(env.BOT_TOKEN),
      webhook_secret_configured: Boolean(env.TELEGRAM_WEBHOOK_SECRET),
      bootstrap_token_configured: Boolean(env.BOOTSTRAP_TOKEN),
      receipt_storage_configured: Boolean(env.RECEIPTS),
      admin_topics_ready: (topicCount?.count ?? 0) >= 9,
    },
  }, database ? 200 : 503);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const id = requestId(request);
    const url = new URL(request.url);
    try {
      if (url.pathname === "/health" && request.method === "GET") return secure(await health(env), env);
      if (url.pathname === "/telegram/webhook" && request.method === "POST") return secure(await handleTelegramWebhook(request, env, id), env);

      if (url.pathname === "/catalog" || url.pathname === "/catalog/") {
        if (request.method !== "GET" && request.method !== "HEAD") return secure(new Response("Method Not Allowed", { status: 405 }), env);
        if (!env.ASSETS) return secure(new Response("Not found", { status: 404 }), env);
        const catalogRequest = new Request(new URL("/catalog/index.html", url.origin), request);
        return secure(await env.ASSETS.fetch(catalogRequest), env);
      }

      const auth = await handleAuth(request, env, url.pathname, id);
      if (auth) return secure(auth, env);
      const store = await handleStoreApi(request, env, url.pathname, id);
      if (store) return secure(store, env);
      const ultra = await handleUltraApi(request, env, url.pathname, id);
      if (ultra) return secure(ultra, env);
      const panel = await handlePanelApi(request, env, url.pathname, id);
      if (panel) return secure(panel, env);
      const admin = await handleAdminApi(request, env, url.pathname, id);
      if (admin) return secure(admin, env);
      const publicResponse = await handlePublicApi(env, url.pathname);
      if (publicResponse) return secure(publicResponse, env);
      if (url.pathname.startsWith("/api/")) return secure(fail(404, "NOT_FOUND", "مسیر درخواستی پیدا نشد."), env);
      if (env.ASSETS) return secure(await env.ASSETS.fetch(request), env);
      return secure(new Response("EZpacket_beta", { headers: { "content-type": "text/plain; charset=utf-8" } }), env);
    } catch (error) {
      if (error instanceof ApiError) return secure(fail(error.status, error.code, error.message), env);
      const code = error instanceof Error && "code" in error ? String((error as Error & { code: unknown }).code).slice(0, 80) : "UNEXPECTED";
      console.error(JSON.stringify({ event: "request_failed", request_id: id, path: url.pathname, method: request.method, code }));
      return secure(fail(500, "INTERNAL_ERROR", "خطای داخلی رخ داد. شناسهٔ پیگیری: " + id), env);
    }
  },
};
