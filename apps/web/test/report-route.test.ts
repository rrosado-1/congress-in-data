import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "../app/api/report/route";

/** The whole route, with Cloudflare's siteverify and Supabase's REST API stood in by a fake fetch. */
const calls: { url: string; body: Record<string, unknown>; headers: Record<string, string> }[] = [];
let turnstile: Record<string, unknown> = { success: true };
let database: { status: number; body?: unknown } = { status: 201 };

beforeEach(() => {
  calls.length = 0;
  turnstile = { success: true };
  database = { status: 201 };
  vi.stubEnv("TURNSTILE_SECRET_KEY", "1x0000000000000000000000000000000AA");
  vi.stubEnv("SUPABASE_SECRET_KEY", "sb_secret_test");
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://example.supabase.co");
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    calls.push({ url, body: JSON.parse(String(init.body)), headers: init.headers as Record<string, string> });
    if (url.includes("challenges.cloudflare.com")) return Response.json(turnstile);
    return database.body ? Response.json(database.body, { status: database.status }) : new Response(null, { status: database.status });
  });
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const send = (body: unknown, ip = "203.0.113.9") =>
  POST(new Request("https://site/api/report", { method: "POST", headers: { "x-forwarded-for": ip }, body: JSON.stringify(body) }));
const report = { page_path: "/votes/s-119-1-15", message: "Tie-breaker missing", token: "XXXX.DUMMY.TOKEN.XXXX" };

describe("POST /api/report", () => {
  it("verifies the token, then stores the report with a hashed IP and the secret key", async () => {
    const res = await send(report);
    expect(res.status).toBe(200);
    expect(calls.map((c) => c.url)).toEqual(["https://challenges.cloudflare.com/turnstile/v0/siteverify", "https://example.supabase.co/rest/v1/data_reports"]);
    expect(calls[0]!.body).toMatchObject({ response: report.token, remoteip: "203.0.113.9" });
    const row = calls[1]!.body;
    expect(row).toMatchObject({ page_path: "/votes/s-119-1-15", message: "Tie-breaker missing", contact: null });
    expect(row.client_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(row)).not.toContain("203.0.113.9");
    expect(row).not.toHaveProperty("token");
    expect(calls[1]!.headers.apikey).toBe("sb_secret_test");
  });

  it("stores nothing when the bot check fails", async () => {
    turnstile = { success: false, "error-codes": ["invalid-input-response"] };
    expect((await send(report)).status).toBe(403);
    expect(calls).toHaveLength(1);
  });

  it("stores nothing for a bad request, without calling Cloudflare", async () => {
    expect((await send({ ...report, message: "" })).status).toBe(400);
    expect(calls).toHaveLength(0);
  });

  it("turns the database caps into 429 and 503", async () => {
    database = { status: 400, body: { code: "P0001", hint: "visitor_limit" } };
    expect((await send(report)).status).toBe(429);
    database = { status: 400, body: { code: "P0001", hint: "unread_limit" } };
    expect((await send(report)).status).toBe(503);
  });

  describe("with a real Turnstile secret", () => {
    beforeEach(() => vi.stubEnv("TURNSTILE_SECRET_KEY", "0x4AAAAAAA-not-a-test-secret"));

    it("stores a report whose token is for our action on our host", async () => {
      turnstile = { success: true, action: "report", hostname: "site" };
      expect((await send(report)).status).toBe(200);
      expect(calls).toHaveLength(2);
    });

    it("refuses a token solved on another hostname", async () => {
      turnstile = { success: true, action: "report", hostname: "evil.example" };
      expect((await send(report)).status).toBe(403);
      expect(calls).toHaveLength(1);
    });

    it("refuses a token for another action, or with no action", async () => {
      turnstile = { success: true, action: "login", hostname: "site" };
      expect((await send(report)).status).toBe(403);
      turnstile = { success: true, hostname: "site" };
      expect((await send(report)).status).toBe(403);
      expect(calls.filter((c) => c.url.includes("supabase"))).toHaveLength(0);
    });

    it("checks against TURNSTILE_EXPECTED_HOSTNAME when it's set", async () => {
      vi.stubEnv("TURNSTILE_EXPECTED_HOSTNAME", "congress-in-data.org, www.congress-in-data.org");
      turnstile = { success: true, action: "report", hostname: "site" };
      expect((await send(report)).status).toBe(403);
      turnstile = { success: true, action: "report", hostname: "www.congress-in-data.org" };
      expect((await send(report)).status).toBe(200);
    });
  });

  it("refuses everything until the keys are set", async () => {
    vi.stubEnv("SUPABASE_SECRET_KEY", "");
    expect((await send(report)).status).toBe(503);
    expect(calls).toHaveLength(0);
  });

  it("treats a key that is only spaces as unset, as /data does", async () => {
    vi.stubEnv("TURNSTILE_SECRET_KEY", "   ");
    expect((await send(report)).status).toBe(503);
    expect(calls).toHaveLength(0);
  });

  it("refuses an oversized body", async () => {
    expect((await send({ ...report, message: "x".repeat(20_000) })).status).toBe(413);
  });
});
