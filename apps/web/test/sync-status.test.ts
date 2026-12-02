import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { StaleBanner } from "../components/StaleBanner";
import { healthReport, isStale, lastUpdate, staleAfterHours, type JobStatus, type RunRow } from "../lib/sync-status";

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
      expect(renderToString(createElement(StaleBanner, { at, when: "Nov 25, 2026, 7:00 AM ET", hours: 6 }))).toBe("");
    }
  });
});
