import { describe, expect, it } from "vitest";
import {
  cell,
  DEFAULT_MAX_UNSTAGED_BILLS,
  evaluateHealth,
  healthOptions,
  nightlySectionErrors,
  renderSummary,
  shortError,
  type CheckResult,
  type HealthFacts,
  type HealthOptions,
  type RunFact,
} from "../src/health.js";

const NOW = "2026-12-02T12:00:00.000Z";
const hoursAgo = (h: number) => new Date(Date.parse(NOW) - h * 3_600_000).toISOString();
const run = (id: number, job: string, status: string, startedH: number, finishedH: number | null, error: string | null = null): RunFact => ({
  id,
  job,
  status,
  startedAt: hoursAgo(startedH),
  finishedAt: finishedH === null ? null : hoursAgo(finishedH),
  error,
});

/** The nightly summary of Dec 2, 2026 (run 11), cut to the sections the check reads. */
const NIGHTLY_OK = {
  committees: { congress: 119, roster: { gated: false, written: true } },
  party_stats: { refreshed: true, ms: 2201 },
  activity_feed: { refreshed: true, rows: 1898 },
  bill_status: { bills: 125, failed: 0 },
  law_check: { congress: 119, listed: 151, notStored: 111, notBecameLaw: 0, notBecameLawIds: [] },
};

const healthy = (): HealthFacts => ({
  checkedAt: NOW,
  latest: [run(13, "incremental", "succeeded", 0.5, 0.49), run(11, "nightly", "succeeded", 1.5, 1.49), run(7, "backfill", "partial", 6, 0.5)],
  lastIncrementalSuccess: hoursAgo(0.49),
  recentFailures: [],
  stuck: [],
  nightly: { ...run(11, "nightly", "succeeded", 1.5, 1.49), summary: NIGHTLY_OK },
  quarantined: { total: 0, exhausted: 0, exhaustedIds: [] },
  databaseSizeBytes: 85_513_907,
  unstagedBills: 0,
  newReports: 0,
});
const OPTIONS: HealthOptions = { incrementalMaxHours: 2, maxUnstagedBills: 100, sizeLimitBytes: 430 * 1024 * 1024 };
const byCheck = (results: CheckResult[]) => Object.fromEntries(results.map((r) => [r.check, r]));
const problems = (facts: HealthFacts, options = OPTIONS) => evaluateHealth(facts, options).filter((r) => r.status === "problem").map((r) => r.check);

describe("healthOptions", () => {
  it("defaults: 2 hours, 100 bills, the backfill's 430 MB", () => {
    expect(healthOptions({})).toEqual({ incrementalMaxHours: 2, maxUnstagedBills: DEFAULT_MAX_UNSTAGED_BILLS, sizeLimitBytes: 430 * 1024 * 1024 });
    expect(DEFAULT_MAX_UNSTAGED_BILLS).toBe(100);
  });
  it("reads the repository variables, and ignores values that aren't numbers", () => {
    expect(healthOptions({ HEALTH_INCREMENTAL_MAX_HOURS: "6", HEALTH_MAX_UNSTAGED_BILLS: "5000", SYNC_SIZE_LIMIT_MB: "400" })).toEqual({
      incrementalMaxHours: 6,
      maxUnstagedBills: 5000,
      sizeLimitBytes: 400 * 1024 * 1024,
    });
    expect(healthOptions({ HEALTH_MAX_UNSTAGED_BILLS: "0" }).maxUnstagedBills).toBe(0);
    expect(healthOptions({ HEALTH_INCREMENTAL_MAX_HOURS: "0", HEALTH_MAX_UNSTAGED_BILLS: "-1" })).toMatchObject({ incrementalMaxHours: 2, maxUnstagedBills: 100 });
    expect(healthOptions({ HEALTH_MAX_UNSTAGED_BILLS: "lots", HEALTH_INCREMENTAL_MAX_HOURS: "" })).toMatchObject({ incrementalMaxHours: 2, maxUnstagedBills: 100 });
  });
});

describe("evaluateHealth", () => {
  it("passes a healthy state, with the two information rows", () => {
    const results = evaluateHealth(healthy(), OPTIONS);
    expect(results.map((r) => [r.check, r.status])).toEqual([
      ["Latest run of each job", "ok"],
      ["Incremental sync is recent", "ok"],
      ["Runs stuck running", "ok"],
      ["Nightly sections", "ok"],
      ["Database size", "ok"],
      ["Quarantined votes", "ok"],
      ["Bills with actions but no stage", "ok"],
      ["Other failed runs in the last 24 hours", "info"],
      ["New reports", "info"],
    ]);
    expect(byCheck(results)["Database size"]!.detail).toBe("81.6 MB of the 430.0 MB limit (19%; a problem over 90%)");
    expect(byCheck(results)["Incremental sync is recent"]!.detail).toBe("last succeeded 29 minutes ago (Dec 2, 2026, 11:30 UTC); the limit is 2 hours");
  });

  it("fails on a job whose latest run failed, quoting the error's first line", () => {
    const f = healthy();
    f.latest[2] = run(8, "backfill", "failed", 3, 2.5, "HTTP 500 for clerk 2025/roll314.xml\n    at fetchText (http.ts:40)");
    const r = byCheck(evaluateHealth(f, OPTIONS))["Latest run of each job"]!;
    expect(r.status).toBe("problem");
    expect(r.detail).toBe("backfill #8 failed at Dec 2, 2026, 09:30 UTC: HTTP 500 for clerk 2025/roll314.xml");
  });

  it("lists, without failing on, earlier failures a later run recovered from", () => {
    const f = healthy();
    f.recentFailures = [run(5, "backfill", "failed", 20, 13, "abandoned: still marked running 7 hours after it started")];
    const results = evaluateHealth(f, OPTIONS);
    expect(results.filter((r) => r.status === "problem")).toEqual([]);
    expect(byCheck(results)["Other failed runs in the last 24 hours"]!.detail).toBe(
      "backfill #5 at Dec 1, 2026, 23:00 UTC: abandoned: still marked running 7 hours after it started",
    );
  });

  it("doesn't list a job's failed latest run twice", () => {
    const f = healthy();
    const failed = run(14, "incremental", "failed", 0.2, 0.1, "connect ETIMEDOUT");
    f.latest[0] = failed;
    f.recentFailures = [failed];
    expect(byCheck(evaluateHealth(f, OPTIONS))["Other failed runs in the last 24 hours"]!.detail).toBe("none");
  });

  it("fails when no incremental run succeeded within the limit, or ever", () => {
    const f = healthy();
    f.lastIncrementalSuccess = hoursAgo(2.5);
    expect(problems(f)).toEqual(["Incremental sync is recent"]);
    expect(problems(f, { ...OPTIONS, incrementalMaxHours: 3 })).toEqual([]);
    f.lastIncrementalSuccess = null;
    expect(byCheck(evaluateHealth(f, OPTIONS))["Incremental sync is recent"]!.detail).toBe("no incremental run has ever succeeded");
  });

  it("fails on a run still running after 6 hours", () => {
    const f = healthy();
    f.stuck = [run(7, "backfill", "running", 6.5, null)];
    const r = byCheck(evaluateHealth(f, OPTIONS))["Runs stuck running"]!;
    expect(r).toEqual({ check: "Runs stuck running", status: "problem", detail: "backfill #7 running since Dec 2, 2026, 05:30 UTC" });
  });

  it("fails on a nightly section error though the run succeeded", () => {
    const f = healthy();
    f.nightly!.summary = { ...NIGHTLY_OK, party_stats: { refreshed: false, error: "canceling statement due to statement timeout" } };
    expect(problems(f)).toEqual(["Nightly sections"]);
    expect(byCheck(evaluateHealth(f, OPTIONS))["Nightly sections"]!.detail).toBe(
      "nightly #11 (Dec 2, 2026, 10:30 UTC): party_stats: canceling statement due to statement timeout",
    );
  });

  it("says, without failing, that no nightly run has finished yet", () => {
    const f = healthy();
    f.nightly = null;
    expect(byCheck(evaluateHealth(f, OPTIONS))["Nightly sections"]).toMatchObject({ status: "info", detail: "no nightly run has finished yet" });
  });

  it("fails over 90% of the size limit", () => {
    const f = healthy();
    f.databaseSizeBytes = Math.round(0.91 * OPTIONS.sizeLimitBytes);
    expect(problems(f)).toEqual(["Database size"]);
    f.databaseSizeBytes = Math.round(0.9 * OPTIONS.sizeLimitBytes);
    expect(problems(f)).toEqual([]);
  });

  it("fails only on votes still quarantined after every retry", () => {
    const f = healthy();
    f.quarantined = { total: 2, exhausted: 0, exhaustedIds: [] };
    expect(byCheck(evaluateHealth(f, OPTIONS))["Quarantined votes"]).toMatchObject({ status: "info", detail: "2 votes quarantined, still being retried nightly" });
    f.quarantined = { total: 3, exhausted: 1, exhaustedIds: ["h-119-1-314"] };
    expect(byCheck(evaluateHealth(f, OPTIONS))["Quarantined votes"]).toMatchObject({
      status: "problem",
      detail: "1 vote still quarantined after 30 retries: h-119-1-314; 2 more being retried",
    });
  });

  it("fails on bills with actions but no stage only above the threshold", () => {
    const f = healthy();
    f.unstagedBills = 100;
    expect(problems(f)).toEqual([]);
    f.unstagedBills = 3_444;
    expect(problems(f)).toEqual(["Bills with actions but no stage"]);
    expect(byCheck(evaluateHealth(f, OPTIONS))["Bills with actions but no stage"]!.detail).toBe(
      "3,444 bills (a problem over 100); run Sync maintenance with task status",
    );
    expect(problems(f, { ...OPTIONS, maxUnstagedBills: 5000 })).toEqual([]);
  });

  it("counts new reports for information only", () => {
    const f = healthy();
    f.newReports = 2;
    const results = evaluateHealth(f, OPTIONS);
    expect(byCheck(results)["New reports"]).toEqual({ check: "New reports", status: "info", detail: "2 reports with status new in data_reports" });
    expect(results.some((r) => r.status === "problem")).toBe(false);
  });
});

describe("nightlySectionErrors", () => {
  it("reads every section that records its own error", () => {
    expect(nightlySectionErrors(NIGHTLY_OK)).toEqual([]);
    expect(nightlySectionErrors(null)).toEqual([]);
    expect(
      nightlySectionErrors({
        committees: { congress: 119, error: "HTTP 503 for /committee/119/house" },
        party_stats: { refreshed: false, error: "deadlock detected" },
        activity_feed: { refreshed: false },
        bill_status: { bills: 125, failed: 2 },
        law_check: { error: "HTTP 429" },
      }),
    ).toEqual([
      "committees: HTTP 503 for /committee/119/house",
      "party_stats: deadlock detected",
      "activity_feed: no error recorded",
      "law_check: HTTP 429",
      "bill_status: 2 bills failed to recompute",
    ]);
  });
  it("reports laws stored at another stage than Became law (29 on Dec 2, from the unstaged bills)", () => {
    expect(nightlySectionErrors({ law_check: { listed: 151, notBecameLaw: 29 } })).toEqual(["law_check: 29 laws stored at another stage than Became law"]);
  });
});

describe("the summary", () => {
  it("leads with the number of problems, in a table", () => {
    const f = healthy();
    f.lastIncrementalSuccess = hoursAgo(30);
    const md = renderSummary(evaluateHealth(f, OPTIONS), NOW);
    expect(md.split("\n").slice(0, 6)).toEqual([
      "## Sync health: 1 problem",
      "",
      "Checked Dec 2, 2026, 12:00 UTC.",
      "",
      "| Check | Result | Detail |",
      "| --- | --- | --- |",
    ]);
    expect(md).toContain("| Incremental sync is recent | **Problem** | last succeeded 30.0 hours ago (Dec 1, 2026, 06:00 UTC); the limit is 2 hours |");
    expect(renderSummary(evaluateHealth(healthy(), OPTIONS), NOW)).toMatch(/^## Sync health: all checks pass\n/);
  });
  it("keeps error text from breaking the table or adding markup", () => {
    expect(cell("a | b\nc <img src=x>")).toBe("a \\| b c &lt;img src=x&gt;");
    expect(shortError("x".repeat(300))).toHaveLength(200);
    expect(shortError(null)).toBe("no error recorded");
  });
});
