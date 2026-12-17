export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export function json(data: unknown, status = 200, headers: HeadersInit = {}): Response {
  const out = new Headers(headers);
  out.set("content-type", "application/json; charset=utf-8");
  out.set("cache-control", "no-store");
  return new Response(JSON.stringify(data), { status, headers: out });
}

export function fail(status: number, code: string, message: string): Response {
  return json({ error: { code, message } }, status);
}

export async function readJson<T>(request: Request, maxBytes = 64_000): Promise<T> {
  const contentType = request.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().includes("application/json")) {
    throw new ApiError(415, "UNSUPPORTED_MEDIA_TYPE", "درخواست باید با قالب JSON ارسال شود.");
  }
  const raw = await request.text();
  if (new TextEncoder().encode(raw).byteLength > maxBytes) {
    throw new ApiError(413, "BODY_TOO_LARGE", "حجم درخواست بیش از حد مجاز است.");
  }
  try {
    return JSON.parse(raw) as T;
  } catch {
    throw new ApiError(400, "INVALID_JSON", "ساختار درخواست معتبر نیست.");
  }
}

export function newId(prefix = ""): string {
  return `${prefix}${crypto.randomUUID()}`;
}

export function nowIso(): string {
  return new Date().toISOString();
}

export function text(value: unknown, max = 200): string {
  if (typeof value !== "string") return "";
  return value.trim().slice(0, max);
}

export function positiveInteger(value: unknown, label: string, maximum = 2_000_000_000): number {
  const number = typeof value === "number" ? value : Number(value);
  if (!Number.isSafeInteger(number) || number <= 0 || number > maximum) {
    throw new ApiError(400, "INVALID_NUMBER", `${label} باید عدد صحیح مثبت باشد.`);
  }
  return number;
}

export function parseObject(value: string | null | undefined): Record<string, unknown> {
  if (!value) return {};
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

export function pageParams(url: URL): { limit: number; offset: number } {
  const requestedLimit = Number(url.searchParams.get("limit") ?? "25");
  const requestedPage = Number(url.searchParams.get("page") ?? "1");
  const limit = Number.isSafeInteger(requestedLimit) ? Math.min(Math.max(requestedLimit, 1), 100) : 25;
  const page = Number.isSafeInteger(requestedPage) ? Math.max(requestedPage, 1) : 1;
  return { limit, offset: (page - 1) * limit };
}

export function assertMethod(request: Request, expected: string): void {
  if (request.method !== expected) {
    throw new ApiError(405, "METHOD_NOT_ALLOWED", "روش درخواست پشتیبانی نمی‌شود.");
  }
}
