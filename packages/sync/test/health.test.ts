import { describe, expect, it } from "vitest";
import {
  cell,
  DEFAULT_STUCK_AFTER_MINUTES,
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
  openBillWindowTo: null,
  recentFailures: [],
  stuck: [],
  nightly: { ...run(11, "nightly", "succeeded", 1.5, 1.49), summary: NIGHTLY_OK },
  quarantined: { total: 0, exhausted: 0, exhaustedIds: [] },
  databaseSizeBytes: 85_513_907,
  unstagedBills: 0,
  newReports: 0,
});
const OPTIONS: HealthOptions = { incrementalMaxHours: 2, maxUnstagedBills: 5000, selfHealLimit: 5000, sizeLimitBytes: 430 * 1024 * 1024, stuckAfterMinutes: 360 };
const byCheck = (results: CheckResult[]) => Object.fromEntries(results.map((r) => [r.check, r]));
const problems = (facts: HealthFacts, options = OPTIONS) => evaluateHealth(facts, options).filter((r) => r.status === "problem").map((r) => r.check);

describe("healthOptions", () => {
  it("defaults: 2 hours, the self-heal's 5,000 bills, the backfill's 430 MB, the runs' 330 minutes plus 30", () => {
    expect(healthOptions({})).toEqual({ incrementalMaxHours: 2, maxUnstagedBills: 5000, selfHealLimit: 5000, sizeLimitBytes: 430 * 1024 * 1024, stuckAfterMinutes: 360 });
    expect(DEFAULT_STUCK_AFTER_MINUTES).toBe(360);
  });
  it("reads the repository variables, and ignores values that aren't numbers", () => {
    expect(healthOptions({ HEALTH_INCREMENTAL_MAX_HOURS: "6", HEALTH_MAX_UNSTAGED_BILLS: "100", SYNC_SIZE_LIMIT_MB: "400" })).toEqual({
      incrementalMaxHours: 6,
      maxUnstagedBills: 100,
      selfHealLimit: 5000,
      sizeLimitBytes: 400 * 1024 * 1024,
      stuckAfterMinutes: 360,
    });
    expect(healthOptions({ HEALTH_MAX_UNSTAGED_BILLS: "0" }).maxUnstagedBills).toBe(0);
    expect(healthOptions({ HEALTH_INCREMENTAL_MAX_HOURS: "0", HEALTH_MAX_UNSTAGED_BILLS: "-1" })).toMatchObject({ incrementalMaxHours: 2, maxUnstagedBills: 5000 });
    expect(healthOptions({ HEALTH_MAX_UNSTAGED_BILLS: "lots", HEALTH_INCREMENTAL_MAX_HOURS: "" })).toMatchObject({ incrementalMaxHours: 2, maxUnstagedBills: 5000 });
  });
  it("ties the unstaged-bills threshold to the self-heal's cap, unless HEALTH_MAX_UNSTAGED_BILLS is set", () => {
    expect(healthOptions({ SELF_HEAL_STAGE_LIMIT: "2000" })).toMatchObject({ maxUnstagedBills: 2000, selfHealLimit: 2000 });
    expect(healthOptions({ SELF_HEAL_STAGE_LIMIT: "2000", HEALTH_MAX_UNSTAGED_BILLS: "50" })).toMatchObject({ maxUnstagedBills: 50, selfHealLimit: 2000 });
    // Self-heal off: nothing will fix them, so any is a problem.
    expect(healthOptions({ SELF_HEAL_STAGE_LIMIT: "0" })).toMatchObject({ maxUnstagedBills: 0, selfHealLimit: 0 });
    expect(healthOptions({ SELF_HEAL_STAGE_LIMIT: "many" })).toMatchObject({ maxUnstagedBills: 5000, selfHealLimit: 5000 });
  });
  it("puts the stuck-run threshold 30 minutes past the runs' own time limit", () => {
    expect(healthOptions({ SYNC_TIME_LIMIT_MINUTES: "120" }).stuckAfterMinutes).toBe(150);
    expect(healthOptions({ SYNC_TIME_LIMIT_MINUTES: "0" }).stuckAfterMinutes).toBe(360);
    expect(healthOptions({ SYNC_TIME_LIMIT_MINUTES: "soon" }).stuckAfterMinutes).toBe(360);
  });
});

describe("evaluateHealth", () => {
  it("passes a healthy state, with the two information rows", () => {
    const results = evaluateHealth(healthy(), OPTIONS);
    expect(results.map((r) => [r.check, r.status])).toEqual([
      ["Latest run of each job", "ok"],
      ["Incremental sync is recent", "ok"],
      ["Bill updates are finishing", "ok"],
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

  it("fails on a bill window still unfinished a day after its end, though the runs end partial", () => {
    const f = healthy();
    f.latest[0] = run(13, "incremental", "partial", 0.5, 0.49, "the /bill/119 listing kept moving while it was read; the next run reads it again");
    f.openBillWindowTo = hoursAgo(3);
    expect(problems(f)).toEqual([]);
    f.openBillWindowTo = hoursAgo(25);
    expect(problems(f)).toEqual(["Bill updates are finishing"]);
    expect(byCheck(evaluateHealth(f, OPTIONS))["Bill updates are finishing"]!.detail).toBe(
      "bill updates up to Dec 1, 2026, 11:00 UTC aren't all read yet (25.0 hours ago); the limit is 24 hours",
    );
  });

  it("says the threshold it used when nothing is stuck", () => {
    expect(byCheck(evaluateHealth(healthy(), OPTIONS))["Runs stuck running"]!.detail).toBe("none running over 6 hours");
    expect(byCheck(evaluateHealth(healthy(), { ...OPTIONS, stuckAfterMinutes: 150 }))["Runs stuck running"]!.detail).toBe("none running over 2.5 hours");
    expect(byCheck(evaluateHealth(healthy(), { ...OPTIONS, stuckAfterMinutes: 45 }))["Runs stuck running"]!.detail).toBe("none running over 45 minutes");
  });

  it("fails on a run still running past the threshold", () => {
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

  it("fails on bills with actions but no stage only when one night's self-heal can't clear them", () => {
    const f = healthy();
    f.unstagedBills = 4_480;
    expect(problems(f)).toEqual([]);
    expect(byCheck(evaluateHealth(f, OPTIONS))["Bills with actions but no stage"]!.detail).toBe(
      "4,480 bills (a problem over 5,000; the nightly gives up to 5,000 a stage)",
    );
    f.unstagedBills = 5_001;
    expect(problems(f)).toEqual(["Bills with actions but no stage"]);
    expect(byCheck(evaluateHealth(f, OPTIONS))["Bills with actions but no stage"]!.detail).toBe(
      "5,001 bills (a problem over 5,000; the nightly gives up to 5,000 a stage); run Sync maintenance with task status",
    );
    f.unstagedBills = 3;
    expect(problems(f, { ...OPTIONS, maxUnstagedBills: 0, selfHealLimit: 0 })).toEqual(["Bills with actions but no stage"]);
    expect(byCheck(evaluateHealth(f, { ...OPTIONS, maxUnstagedBills: 0, selfHealLimit: 0 }))["Bills with actions but no stage"]!.detail).toBe(
      "3 bills (a problem over 0; the nightly self-heal is off); run Sync maintenance with task status",
    );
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
  it("reports a Congress.gov failure the committee step worked around, and a roster written without members who left at the changeover", () => {
    expect(nightlySectionErrors({ committees: { congress: 119, namesFrom: "stored", congressGovError: "HTTP 500 for /committee/119/house\nstack", roster: { written: true } } })).toEqual([
      "committees: Congress.gov's list failed, stored names kept (HTTP 500 for /committee/119/house)",
    ]);
    const message = "committees: congress-legislators' file still names 3 members who left at the changeover; the roster was written without them";
    // The night the cutoff passed (the store's warning)...
    expect(nightlySectionErrors({ committees: { congress: 120, roster: { written: true, warning: "gate_cutoff_passed", endedAtChangeover: 3 } } })).toEqual([message]);
    // ...and every night after it while the file still names them, though the warning is gone.
    expect(nightlySectionErrors({ committees: { congress: 120, roster: { written: true, gated: false, endedAtChangeover: 3 } } })).toEqual([message]);
    expect(nightlySectionErrors({ committees: { congress: 120, roster: { written: true, gated: false, endedAtChangeover: 1 } } })).toEqual([
      "committees: congress-legislators' file still names 1 member who left at the changeover; the roster was written without them",
    ]);
    // Clear once the file drops them, and not while the gate holds the roster back for them.
    expect(nightlySectionErrors({ committees: { congress: 120, roster: { written: true, gated: false, endedAtChangeover: 0 } } })).toEqual([]);
    expect(nightlySectionErrors({ committees: { congress: 120, roster: { written: false, reason: "roster_not_published", endedAtChangeover: 3 } } })).toEqual([]);
  });
  it("reports the self-heal's error, and bills it couldn't give a stage, but not a heal that left only bills stored meanwhile", () => {
    expect(nightlySectionErrors({ stage_heal: { error: "deadlock detected" } })).toEqual(["stage_heal: deadlock detected"]);
    expect(
      nightlySectionErrors({ stage_heal: { limit: 5000, found: 9, fixed: 7, skipped: 0, failed: 2, failedIds: ["119-hr-1", "119-s-2"], remaining: 2 } }),
    ).toEqual(["stage_heal: 2 bills with actions couldn't be given a stage (119-hr-1, 119-s-2)"]);
    expect(nightlySectionErrors({ stage_heal: { limit: 5000, found: 4480, fixed: 4480, skipped: 0, failed: 0, failedIds: [], remaining: 0 } })).toEqual([]);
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
