import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { StaleBanner } from "../components/StaleBanner";
import { readFileSync } from "node:fs";
import { stampTime as formatStampTime } from "../lib/format";
import { stampTime } from "../lib/stamp-time";
import { confirmStale, healthReport, isStale, lastUpdate, RECHECK_MS, RECHECK_SLACK_MS, recheckDue, staleAfterHours, type JobStatus, type RunRow } from "../lib/sync-status";

const NOW = Date.parse("2026-12-02T12:00:00Z");
const run = (id: number, status: string, started_at: string, finished_at: string | null): RunRow => ({ id, status, started_at, finished_at });
const hoursAgo = (h: number) => new Date(NOW - h * 3_600_000).toISOString();

describe("staleAfterHours", () => {
  it("defaults to 6 when unset, blank or not a positive number", () => {
    for (const raw of [undefined, "", "  ", "abc", "0", "-3", "Infinity"]) expect(staleAfterHours(raw)).toBe(6);
  });
  it("takes a positive number of hours, fractions included", () => {
    expect(staleAfterHours("3")).toBe(3);
    expect(staleAfterHours("1.5")).toBe(1.5);
  });
});

describe("isStale", () => {
  it("is stale only past the threshold", () => {
    expect(isStale(hoursAgo(5.9), NOW, 6)).toBe(false);
    expect(isStale(hoursAgo(6), NOW, 6)).toBe(false);
    expect(isStale(hoursAgo(6.1), NOW, 6)).toBe(true);
  });
  it("never calls missing or unreadable times stale", () => {
    expect(isStale(null, NOW, 6)).toBe(false);
    expect(isStale("not a date", NOW, 6)).toBe(false);
  });
  it("treats a time from the future (a skewed visitor clock) as fresh", () => {
    expect(isStale(hoursAgo(-2), NOW, 6)).toBe(false);
  });
});

const jobs = (incrementalSuccessAt: string | null): JobStatus[] => [
  {
    job: "incremental",
    latest: run(13, "failed", hoursAgo(0.4), hoursAgo(0.39)),
    lastSuccess: incrementalSuccessAt ? run(12, "succeeded", incrementalSuccessAt, incrementalSuccessAt) : null,
  },
  { job: "nightly", latest: run(11, "succeeded", hoursAgo(1.5), hoursAgo(1.49)), lastSuccess: run(11, "succeeded", hoursAgo(1.5), hoursAgo(1.49)) },
  { job: "backfill", latest: run(7, "running", hoursAgo(4.4), null), lastSuccess: null },
];

describe("lastUpdate", () => {
  it("is the newest successful finish across jobs", () => {
    expect(lastUpdate(jobs(hoursAgo(3)))).toBe(hoursAgo(1.49));
    expect(lastUpdate(jobs(hoursAgo(0.5)))).toBe(hoursAgo(0.5));
    expect(lastUpdate([{ job: "backfill", latest: null, lastSuccess: null }])).toBeNull();
  });
});

describe("healthReport", () => {
  it("is ok while the incremental job succeeded within the threshold, even after a later failed run", () => {
    const r = healthReport(jobs(hoursAgo(1)), NOW, 6);
    expect(r.ok).toBe(true);
    expect(r).not.toHaveProperty("reason");
    expect(r.checked_at).toBe("2026-12-02T12:00:00.000Z");
    expect(r.stale_after_hours).toBe(6);
    expect(r.jobs.incremental?.latest?.status).toBe("failed");
    expect(r.jobs.backfill).toEqual({ latest: run(7, "running", hoursAgo(4.4), null), last_success: null });
  });
  it("is not ok when the incremental job's last success is too old, though another job ran since", () => {
    const r = healthReport(jobs(hoursAgo(7)), NOW, 6);
    expect(r).toMatchObject({ ok: false, reason: "no_recent_incremental", last_update: hoursAgo(1.49) });
  });
  it("is not ok when the incremental job has never succeeded", () => {
    expect(healthReport(jobs(null), NOW, 6)).toMatchObject({ ok: false, reason: "no_recent_incremental" });
  });
});

describe("StaleBanner on the server", () => {
  // The server and the hydrating browser render the server snapshot, so the markup is the same
  // whether the data is stale or fresh: nothing. The browser decides after hydration.
  it("renders nothing, even for data a week old", () => {
    for (const at of [hoursAgo(1), hoursAgo(24 * 7)]) {
      expect(renderToString(createElement(StaleBanner, { at, hours: 6 }))).toBe("");
    }
  });
});

describe("confirmStale", () => {
  // The page's own time can be a week old in a cached render while the data is fresh: the banner
  // asks /api/health, uncached, before it shows.
  const answering = (body: unknown, status = 200) => {
    const calls: [string, RequestInit | undefined][] = [];
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      calls.push([url, init]);
      return new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
    }) as unknown as typeof fetch;
    return { fetchImpl, calls };
  };

  it("finds the data fresh when the page's time is stale but the current one isn't", async () => {
    const pageTime = hoursAgo(24 * 7);
    expect(isStale(pageTime, NOW, 6)).toBe(true);
    const { fetchImpl, calls } = answering({ ok: true, last_update: hoursAgo(0.5) });
    expect(await confirmStale(fetchImpl, NOW, 6)).toEqual({ kind: "fresh", at: hoursAgo(0.5) });
    expect(calls).toEqual([["/api/health", { cache: "no-store" }]]);
  });

  it("confirms stale data with the current time, from a 503 too", async () => {
    const { fetchImpl } = answering({ ok: false, reason: "no_recent_incremental", last_update: hoursAgo(9) }, 503);
    expect(await confirmStale(fetchImpl, NOW, 6)).toEqual({ kind: "stale", at: hoursAgo(9) });
  });

  it("is unconfirmed when the check fails or carries no time", async () => {
    const failing = (async () => {
      throw new TypeError("network");
    }) as unknown as typeof fetch;
    expect(await confirmStale(failing, NOW, 6)).toEqual({ kind: "unconfirmed" });
    expect(await confirmStale(answering("<html>", 502).fetchImpl, NOW, 6)).toEqual({ kind: "unconfirmed" });
    expect(await confirmStale(answering({ ok: false, reason: "database_unavailable", last_update: null }, 503).fetchImpl, NOW, 6)).toEqual({ kind: "unconfirmed" });
    expect(await confirmStale(answering({ last_update: "not a date" }).fetchImpl, NOW, 6)).toEqual({ kind: "unconfirmed" });
  });
});

describe("recheckDue", () => {
  it("checks at once the first time", () => {
    expect(recheckDue(null, NOW, false)).toBe(true);
  });
  it("checks at most about once a minute, whatever prompts it", () => {
    expect(RECHECK_MS).toBe(60_000);
    expect(RECHECK_SLACK_MS).toBe(1_000);
    expect(recheckDue(NOW - 1_000, NOW, false)).toBe(false);
    expect(recheckDue(NOW - 30_000, NOW, false)).toBe(false);
    expect(recheckDue(NOW - 60_000, NOW, false)).toBe(true);
    expect(recheckDue(NOW - 90_000, NOW, false)).toBe(true);
  });
  it("still checks when the minute timer fires a little early", () => {
    // The edge: a second short of the minute is due; a millisecond more than that isn't.
    expect(recheckDue(NOW - 59_996, NOW, false)).toBe(true);
    expect(recheckDue(NOW - 59_000, NOW, false)).toBe(true);
    expect(recheckDue(NOW - 58_999, NOW, false)).toBe(false);
  });
  it("never checks in a hidden tab", () => {
    expect(recheckDue(null, NOW, true)).toBe(false);
    expect(recheckDue(NOW - 3_600_000, NOW, true)).toBe(false);
  });
});

describe("stampTime", () => {
  it("formats in Eastern time, and lib/format re-exports it", () => {
    expect(stampTime("2026-12-01T20:12:00Z")).toBe("Dec 1, 2026, 3:12 PM ET");
    expect(formatStampTime).toBe(stampTime);
  });
  it("keeps the banner's imports out of lib/format and the bill helpers", () => {
    const banner = readFileSync(new URL("../components/StaleBanner.tsx", import.meta.url), "utf8");
    const stamp = readFileSync(new URL("../lib/stamp-time.ts", import.meta.url), "utf8");
    expect(banner).not.toMatch(/@\/lib\/format|bill-view/);
    expect(stamp).not.toMatch(/^import /m);
  });
});
