import { describe, expect, it, vi } from "vitest";
import { probeCredential, storeProbeConfigured, submitCredential } from "../src/services/store";
import type { Env } from "../src/types";
import storeMigration from "../migrations/0004_store_submissions.sql?raw";
import createClaimsMigration from "../migrations/0008_store_provisioning_create_claims.sql?raw";
import appSource from "../public/app.js?raw";

const credential = "TEST_ONLY_FAKE_STORE_BEARER_0123456789";
const targetEnv = { STORE_API_BASE_URL: "https://store-mock.invalid", STORE_API_ALLOWED_HOSTS: "store-mock.invalid", APP_ENV: "test" } as Env;
const response = (body: unknown, status = 200) => new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const inbounds = { inbounds: [{ id: "disabled", name: "disabled", protocol: "vless", enabled: false }, { id: "store-in-1", name: "store inbound", protocol: "VLESS", enabled: true }] };

describe("store probe contract (injected fetch only)", () => {
  it("GETs inbounds then POSTs a valid probe creation payload with required scopes", async () => {
    const fetcher = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => init?.method === "GET" ? response(inbounds) : response({ ok: true }));
    expect(await probeCredential(targetEnv, credential, fetcher)).toMatchObject({ outcome: "success" });
    expect(fetcher).toHaveBeenCalledTimes(2);
    const [getInput, getInit] = fetcher.mock.calls[0]!;
    expect(String(getInput)).toBe("https://store-mock.invalid/api/store/v1/inbounds");
    expect(getInit?.method).toBe("GET");
    expect(new Headers(getInit?.headers).get("authorization")).toBe(`Bearer ${credential}`);
    const [postInput, postInit] = fetcher.mock.calls[1]!;
    expect(String(postInput)).toBe("https://store-mock.invalid/api/store/v1/users/probe");
    expect(postInit?.method).toBe("POST");
    expect(new Headers(postInit?.headers).get("authorization")).toBe(`Bearer ${credential}`);
    const body = JSON.parse(String(postInit?.body));
    expect(body).toMatchObject({ protocol: "vless", inbound_id: "store-in-1", traffic_limit_gb: 0, expire_days: 0, concurrent_connections: 0, speed_limit_mbps: 0 });
    expect(body.username).toMatch(/^store_probe_[a-f0-9]{24}$/);
    expect(body).not.toHaveProperty("inbound_ids");
    expect(String(postInput)).toContain("/users/probe");
  });

  it.each([
    ["401", response({ detail: "unauthorized" }, 401), "failed"],
    ["403", response({ detail: "scope" }, 403), "failed"],
    ["HTTP error", response({}, 503), "uncertain"],
    ["malformed inbounds", response({ inbounds: "wrong" }), "uncertain"],
    ["no supported enabled inbound", response({ inbounds: [{ id: "x", protocol: "node", enabled: true }, { id: "off", protocol: "vless", enabled: false }] }), "uncertain"],
  ] as const)("handles %s without making a probe unless selection is valid", async (_name, inboundResponse, outcome) => {
    const fetcher = vi.fn(async () => inboundResponse);
    const result = await probeCredential(targetEnv, credential, fetcher);
    expect(result.outcome).toBe(outcome);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(result.message).not.toContain(credential);
  });

  it("handles probe status errors and only parses actual {ok:true} success", async () => {
    for (const [status, body, expected] of [[401, {}, "failed"], [403, {}, "failed"], [502, {}, "uncertain"], [200, { ok: true }, "success"], [200, { ok: false }, "failed"], [200, { success: true }, "uncertain"], [200, { result: "maybe" }, "uncertain"]] as const) {
      const fetcher = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => init?.method === "GET" ? response(inbounds) : response(body, status));
      expect((await probeCredential(targetEnv, credential, fetcher)).outcome).toBe(expected);
      expect(fetcher).toHaveBeenCalledTimes(2);
    }
  });

  it("keeps timeout uncertain and does not retry", async () => {
    const fetcher = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => { if (init?.method === "GET") return response(inbounds); throw new DOMException("timeout", "TimeoutError"); });
    expect((await probeCredential(targetEnv, credential, fetcher)).outcome).toBe("uncertain");
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("treats malformed cleanup confirmations as uncertain without repeating the probe POST", async () => {
    const fetcher = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => init?.method === "GET" ? response(inbounds) : response({ ok: "true", probe: "create_and_cleanup_succeeded" }));
    const result = await probeCredential(targetEnv, credential, fetcher);
    expect(result.outcome).toBe("uncertain");
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(result.message).not.toContain(credential);
  });

  it.each([
    ["missing URL", { STORE_API_ALLOWED_HOSTS: "store-mock.invalid" }],
    ["missing allowlist", { STORE_API_BASE_URL: "https://store-mock.invalid" }],
    ["wrong hostname", { STORE_API_BASE_URL: "https://other.invalid", STORE_API_ALLOWED_HOSTS: "store-mock.invalid" }],
    ["IP", { STORE_API_BASE_URL: "https://127.0.0.1", STORE_API_ALLOWED_HOSTS: "127.0.0.1" }],
    ["credentials", { STORE_API_BASE_URL: "https://user:pass@store-mock.invalid", STORE_API_ALLOWED_HOSTS: "store-mock.invalid" }],
    ["query", { STORE_API_BASE_URL: "https://store-mock.invalid/?x=1", STORE_API_ALLOWED_HOSTS: "store-mock.invalid" }],
  ] as const)("disables fetch for %s", async (_name, partial) => {
    const fetcher = vi.fn(async () => response(inbounds));
    expect(storeProbeConfigured({ ...partial, APP_ENV: "test" } as Env)).toBe(false);
    expect((await probeCredential({ ...partial, APP_ENV: "test" } as Env, credential, fetcher)).outcome).toBe("uncertain");
    expect(fetcher).not.toHaveBeenCalled();
  });
});

describe("store migration contract", () => {
  it("stores encrypted credentials, unique fingerprints, and expiring probe leases", () => {
    expect(storeMigration).toContain("credential_ciphertext TEXT NOT NULL");
    expect(storeMigration).toContain("UNIQUE INDEX IF NOT EXISTS idx_store_submissions_fingerprint");
    expect(storeMigration).toContain("probe_lease_until TEXT");
    expect(storeMigration).toContain("status IN ('pending','approved','rejected')");
    expect(storeMigration).toContain("CREATE TABLE IF NOT EXISTS store_submission_history");
    expect(storeMigration).not.toMatch(/DELETE FROM store_submission_history|UPDATE store_submission_history/i);
  });

  it("adds an atomic unique create claim with fail-closed states", () => {
    expect(createClaimsMigration).toContain("submission_id TEXT PRIMARY KEY");
    expect(createClaimsMigration).toContain("'in_progress','retryable','uncertain','complete'");
    expect(createClaimsMigration).toContain("probe_post_uncertain INTEGER NOT NULL DEFAULT 0");
  });
});

describe("store persistence and UI guards", () => {
  it("maps only fingerprint uniqueness errors to duplicate and preserves generic D1 failures", async () => {
    const envFor = (message: string) => ({
      STORE_CREDENTIAL_ENCRYPTION_KEY: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
      DB: { prepare: () => ({ bind: () => ({}) }),
        batch: async () => { throw new Error(message); } },
    }) as unknown as Env;
    await expect(submitCredential(envFor("UNIQUE constraint failed: store_submissions.credential_fingerprint"), "admin-a", "TEST_ONLY_StoreCredential_Unique_001")).rejects.toMatchObject({ code: "STORE_CREDENTIAL_DUPLICATE" });
    await expect(submitCredential(envFor("no such table: store_submission_history"), "admin-a", "TEST_ONLY_StoreCredential_DbError_002")).rejects.toThrow("no such table");
  });

  it("uses the logged-in admin quota and provides store page controls for each page", () => {
    expect(appSource).toContain("data.quota?.find((item) => String(item.admin_id) === String(state.admin?.id))");
    expect(appSource).toContain("state.pages.store = page + 1");
    expect(appSource).toContain("state.pages.store = page - 1");
    expect(appSource).toContain("state.pages.store = 1");
    expect(appSource).toContain("const ids = rows.filter((row) => row.status === \"pending\")");
  });
});
