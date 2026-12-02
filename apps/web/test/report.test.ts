import { describe, expect, it } from "vitest";
import {
  clientHash,
  clientIp,
  expectedHostnames,
  insertReport,
  isTurnstileTestSecret,
  parseReport,
  turnstileAccepted,
  verifyTurnstile,
} from "../lib/report";

const good = { page_path: "/votes/h-119-1-17", message: "Roll 17 shows the wrong title", contact: "", token: "XXXX.DUMMY.TOKEN.XXXX" };

describe("parseReport", () => {
  it("accepts a normal report and drops empty optional fields", () => {
    expect(parseReport(good)).toEqual({ ok: true, value: { ...good, entity_ref: null, contact: null } });
  });
  it("rejects what the table would reject", () => {
    expect(parseReport({ ...good, message: "  " }).ok).toBe(false);
    expect(parseReport({ ...good, message: "x".repeat(4001) }).ok).toBe(false);
    expect(parseReport({ ...good, page_path: "https://evil.example" }).ok).toBe(false);
    expect(parseReport({ ...good, contact: "x".repeat(201) }).ok).toBe(false);
    expect(parseReport({ ...good, token: "" }).ok).toBe(false);
    expect(parseReport("nope").ok).toBe(false);
  });
});

describe("client IP and hash", () => {
  it("takes the first x-forwarded-for address", () => {
    expect(clientIp(new Headers({ "x-forwarded-for": "203.0.113.9, 10.0.0.1" }))).toBe("203.0.113.9");
    expect(clientIp(new Headers({ "x-real-ip": "203.0.113.10" }))).toBe("203.0.113.10");
    expect(clientIp(new Headers())).toBeNull();
  });
  it("hashes the IP with a key, so the table never holds the IP", () => {
    const h = clientHash("203.0.113.9", "k1");
    expect(h).toMatch(/^[0-9a-f]{64}$/);
    expect(h).not.toContain("203");
    expect(clientHash("203.0.113.9", "k2")).not.toBe(h);
  });
});

describe("Turnstile", () => {
  it("sends the token, secret and IP to siteverify", async () => {
    let sent: Record<string, unknown> = {};
    const fake = (async (_url: string, init: RequestInit) => {
      sent = JSON.parse(String(init.body));
      return Response.json({ success: true, hostname: "example.com" });
    }) as unknown as typeof fetch;
    const result = await verifyTurnstile("tok", "secret", "203.0.113.9", fake);
    expect(sent).toMatchObject({ secret: "secret", response: "tok", remoteip: "203.0.113.9" });
    expect(result).toMatchObject({ success: true, hostname: "example.com" });
  });

  const ours = { action: "report", hostnames: ["congress-in-data.vercel.app"] };

  it("accepts a passed check for our action on our hostname", () => {
    expect(turnstileAccepted({ success: true, action: "report", hostname: "congress-in-data.vercel.app" }, ours)).toBe(true);
    expect(turnstileAccepted({ success: true, action: "report", hostname: "Congress-In-Data.vercel.app" }, ours)).toBe(true);
  });
  it("refuses a failed check", () => {
    expect(turnstileAccepted({ success: false, "error-codes": ["invalid-input-response"] }, ours)).toBe(false);
  });
  it("refuses another action, or none, with a real secret", () => {
    expect(turnstileAccepted({ success: true, action: "login", hostname: "congress-in-data.vercel.app" }, ours)).toBe(false);
    expect(turnstileAccepted({ success: true, action: "", hostname: "congress-in-data.vercel.app" }, ours)).toBe(false);
    expect(turnstileAccepted({ success: true, hostname: "congress-in-data.vercel.app" }, ours)).toBe(false);
  });
  it("refuses another hostname, or none, with a real secret", () => {
    expect(turnstileAccepted({ success: true, action: "report", hostname: "evil.example" }, ours)).toBe(false);
    expect(turnstileAccepted({ success: true, action: "report", hostname: "" }, ours)).toBe(false);
    expect(turnstileAccepted({ success: true, action: "report" }, ours)).toBe(false);
  });
  it("allows the test secrets' placeholder answer, but still not another action", () => {
    const test = { ...ours, testSecret: true };
    expect(turnstileAccepted({ success: true, action: "", hostname: "example.com" }, test)).toBe(true);
    expect(turnstileAccepted({ success: true, hostname: "example.com" }, test)).toBe(true);
    expect(turnstileAccepted({ success: true, action: "login", hostname: "example.com" }, test)).toBe(false);
    expect(turnstileAccepted({ success: false }, test)).toBe(false);
  });
  it("knows Cloudflare's test secrets", () => {
    expect(isTurnstileTestSecret("1x0000000000000000000000000000000AA")).toBe(true);
    expect(isTurnstileTestSecret("2x0000000000000000000000000000000AA")).toBe(true);
    expect(isTurnstileTestSecret("0x4AAAAAAAreal-secret")).toBe(false);
  });
  it("expects the configured hostnames, or else the request's own host", () => {
    expect(expectedHostnames("https://congress-in-data.vercel.app/api/report")).toEqual(["congress-in-data.vercel.app"]);
    expect(expectedHostnames("http://localhost:3000/api/report", "")).toEqual(["localhost"]);
    expect(expectedHostnames("https://x.vercel.app/api/report", " Example.org , www.example.org ")).toEqual(["example.org", "www.example.org"]);
  });
});

describe("insertReport", () => {
  const row = { page_path: "/", entity_ref: null, message: "m", contact: null, client_hash: "ab" };
  const respond = (status: number, body: unknown) => (async () => Response.json(body, { status })) as unknown as typeof fetch;

  it("uses only the apikey header for a new secret key", async () => {
    let headers: Record<string, string> = {};
    const fake = (async (_url: string, init: RequestInit) => {
      headers = init.headers as Record<string, string>;
      return new Response(null, { status: 201 });
    }) as unknown as typeof fetch;
    expect(await insertReport("https://x.supabase.co/", "sb_secret_abc", row, fake)).toBe("stored");
    expect(headers.apikey).toBe("sb_secret_abc");
    expect(headers.authorization).toBeUndefined();
  });
  it("maps the database caps to outcomes", async () => {
    expect(await insertReport("https://x", "k", row, respond(400, { code: "P0001", hint: "visitor_limit" }))).toBe("visitor_limit");
    expect(await insertReport("https://x", "k", row, respond(400, { code: "P0001", hint: "hourly_limit" }))).toBe("busy");
    expect(await insertReport("https://x", "k", row, respond(400, { code: "P0001", hint: "unread_limit" }))).toBe("full");
    expect(await insertReport("https://x", "k", row, respond(401, { message: "Invalid API key" }))).toBe("error");
  });
});
