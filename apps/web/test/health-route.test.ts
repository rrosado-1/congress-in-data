import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET } from "../app/api/health/route";

/** The whole route, with Supabase's REST API stood in by a fake fetch keyed on the job and the filter. */
const NOW = Date.parse("2026-12-02T12:00:00Z");
const hoursAgo = (h: number) => new Date(NOW - h * 3_600_000).toISOString();
const requests: { url: URL; init: RequestInit }[] = [];
let rows: Record<string, { latest: unknown[]; success: unknown[] }>;
let failWith: number | null = null;

const row = (id: number, status: string, started: number, finished: number | null) => ({
  id,
  status,
  started_at: hoursAgo(started),
  finished_at: finished === null ? null : hoursAgo(finished),
  // What a careless select("*") would return; the route must never pass these on.
  error: "connect ECONNREFUSED 10.0.0.5:5432",
  summary: { secret: true },
});

beforeEach(() => {
  requests.length = 0;
  failWith = null;
  rows = {
    incremental: { latest: [row(13, "succeeded", 0.5, 0.49)], success: [row(13, "succeeded", 0.5, 0.49)] },
    nightly: { latest: [row(11, "succeeded", 1.5, 1.49)], success: [row(11, "succeeded", 1.5, 1.49)] },
    backfill: { latest: [row(7, "running", 4.4, null)], success: [row(5, "succeeded", 20, 19)] },
  };
  vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://example.supabase.co");
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY", "sb_publishable_test");
  vi.stubEnv("STALE_AFTER_HOURS", "");
  vi.stubGlobal("fetch", async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    requests.push({ url, init });
    if (failWith) return Response.json({ message: "permission denied for table sync_runs", code: "42501" }, { status: failWith });
    const job = url.searchParams.get("job")!.replace("eq.", "");
    const success = url.searchParams.has("status");
    return Response.json(success ? rows[job]!.success : rows[job]!.latest);
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("GET /api/health", () => {
  it("answers 200 with each job's runs, public columns only, never cached", async () => {
    const res = await GET();
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = await res.json();
    expect(body).toMatchObject({ ok: true, checked_at: "2026-12-02T12:00:00.000Z", stale_after_hours: 6, last_update: hoursAgo(0.49) });
    expect(body.jobs.backfill).toEqual({
      latest: { id: 7, status: "running", started_at: hoursAgo(4.4), finished_at: null },
      last_success: { id: 5, status: "succeeded", started_at: hoursAgo(20), finished_at: hoursAgo(19) },
    });
    const text = JSON.stringify(body);
    expect(text).not.toContain("ECONNREFUSED");
    expect(text).not.toContain("summary");
  });

  it("asks only for the public columns, and reads past the data cache", async () => {
    await GET();
    expect(requests).toHaveLength(6);
    for (const { url, init } of requests) {
      expect(url.pathname).toBe("/rest/v1/sync_runs");
      expect(url.searchParams.get("select")).toBe("id,status,started_at,finished_at");
      expect(init.cache).toBe("no-store");
    }
  });

  it("answers 503 when the incremental job hasn't succeeded within STALE_AFTER_HOURS", async () => {
    rows.incremental = { latest: [row(14, "failed", 0.5, 0.49)], success: [row(9, "succeeded", 3.5, 3.49)] };
    expect((await GET()).status).toBe(200);
    vi.stubEnv("STALE_AFTER_HOURS", "3");
    const res = await GET();
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ ok: false, reason: "no_recent_incremental", stale_after_hours: 3 });
  });

  it("answers 503 without the database's message when the read fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    failWith = 401;
    const res = await GET();
    expect(res.status).toBe(503);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = await res.json();
    expect(body).toMatchObject({ ok: false, reason: "database_unavailable", jobs: {} });
    expect(JSON.stringify(body)).not.toContain("permission denied");
  });

  it("answers 503 before Supabase is configured", async () => {
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "");
    const res = await GET();
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ ok: false, reason: "not_configured" });
    expect(requests).toHaveLength(0);
  });
});
