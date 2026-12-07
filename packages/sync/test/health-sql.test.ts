/**
 * The health check's reads against a real, migrated Postgres (PGlite), and the whole command
 * with that database standing in for Supabase.
 */
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Sql } from "../src/db.js";
import { gatherHealth } from "../src/health.js";
import { runHealth } from "../src/health-run.js";
import { migratedDb } from "./pglite.js";
import { pgliteSql } from "./pglite-sql.js";

const NOW = new Date("2026-12-02T12:00:00Z");
const at = (hoursAgo: number) => new Date(NOW.getTime() - hoursAgo * 3_600_000).toISOString();
let db: PGlite;

beforeAll(async () => {
  db = await migratedDb();
  const runs: [string, string, number, number | null, string | null, unknown][] = [
    ["backfill", "succeeded", 30, 28, null, null],
    ["backfill", "failed", 27, 20, "HTTP 500 for clerk 2025/roll314.xml", null],
    ["nightly", "succeeded", 26, 25.9, null, { party_stats: { refreshed: false, error: "old night" } }],
    ["nightly", "succeeded", 1.5, 1.49, null, { party_stats: { refreshed: true }, law_check: { listed: 151, notBecameLaw: 29 } }],
    ["backfill", "running", 6.5, null, null, null],
    ["incremental", "partial", 3, 2.9, null, null],
    ["incremental", "failed", 0.6, 0.59, "connect ETIMEDOUT", null],
    ["incremental", "running", 0.1, null, null, null],
  ];
  for (const [job, status, started, finished, error, summary] of runs) {
    await db.query(
      `insert into sync_runs (job, status, started_at, finished_at, error, summary) values ($1, $2, $3, $4, $5, $6)`,
      [job, status, at(started), finished === null ? null : at(finished), error, summary === null ? null : JSON.stringify(summary)],
    );
  }
  for (const [id, roll, status, retries] of [
    ["h-119-1-314", 314, "quarantined", 30],
    ["h-119-1-315", 315, "quarantined", 2],
    ["h-119-1-316", 316, "published", 0],
  ] as const) {
    await db.query(
      `insert into votes (id, chamber, congress, session, roll_number, voted_at, official_totals, status, quarantine_retries, source_url)
       values ($1, 'house', 119, 1, $2, $3, '{}'::jsonb, $4::publish_status, $5, 'https://example.test')`,
      [id, roll, at(100), status, retries],
    );
  }
  for (const [id, stage, actions] of [
    ["119-hr-1", null, 2],
    ["119-hr-2", null, 1],
    ["119-hr-3", "introduced", 1],
    ["119-hr-4", null, 0],
  ] as const) {
    await db.query(`insert into bills (id, congress, bill_type, number, status_stage) values ($1, 119, 'hr', $2, $3)`, [id, Number(id.split("-")[2]), stage]);
    for (let i = 0; i < actions; i++) {
      await db.query(`insert into bill_actions (bill_id, seq, action_date, text) values ($1, $2, '2025-01-0${i + 1}', 'Introduced')`, [id, i]);
    }
  }
  // Reports always arrive as new (the insert trigger sets it); one is then marked fixed.
  await db.query(`insert into data_reports (page_path, message) values ('/votes', 'a'), ('/bills', 'b'), ('/', 'c')`);
  await db.query(`update data_reports set status = 'fixed' where page_path = '/'`);
}, 120_000);

afterAll(async () => {
  await db?.close();
});

describe("gatherHealth", () => {
  it("reads each check's facts", async () => {
    const facts = await gatherHealth(pgliteSql(db), NOW);
    expect(facts.checkedAt).toBe("2026-12-02T12:00:00.000Z");
    expect(facts.latest.map((r) => [r.job, r.status])).toEqual([
      ["backfill", "running"],
      ["incremental", "running"],
      ["nightly", "succeeded"],
    ]);
    expect(facts.lastIncrementalSuccess).toBe(at(2.9));
    // The backfill failure started 27 hours ago, outside the 24-hour window.
    expect(facts.recentFailures.map((r) => [r.job, r.error])).toEqual([["incremental", "connect ETIMEDOUT"]]);
    expect(facts.stuck.map((r) => [r.job, r.startedAt])).toEqual([["backfill", at(6.5)]]);
    // The threshold follows the time limit: at 5 minutes the incremental run started 6 minutes ago counts too.
    const shorter = await gatherHealth(pgliteSql(db), NOW, 5);
    expect(shorter.stuck.map((r) => r.job)).toEqual(["backfill", "incremental"]);
    expect(facts.nightly).toMatchObject({ job: "nightly", finishedAt: at(1.49), summary: { law_check: { notBecameLaw: 29 } } });
    expect(facts.quarantined).toEqual({ total: 2, exhausted: 1, exhaustedIds: ["h-119-1-314"] });
    expect(facts.databaseSizeBytes).toBeGreaterThan(0);
    expect(facts.unstagedBills).toBe(2);
    expect(facts.newReports).toBe(2);
    // The backfill's runs failed for another reason, succeeded or are running: none is a no-answer stop.
    expect(facts.backfillNoAnswer).toBe(0);
  });

  it("counts the latest backfill runs that stopped because Congress.gov didn't answer", async () => {
    const sql = pgliteSql(db);
    const added: number[] = [];
    try {
      for (const [status, stop, error, startedH] of [
        ["partial", "source_unreachable", null, 0.5],
        ["failed", null, "The operation was aborted due to timeout", 0.4],
        ["failed", null, "abandoned: still marked running 7 hours after it started", 0.3],
        ["failed", null, "fetch failed", 0.2],
      ] as const) {
        const { rows } = await db.query<{ id: number }>(
          `insert into sync_runs (job, status, stop_reason, error, started_at, finished_at) values ('backfill', $1, $2, $3, $4, $4) returning id`,
          [status, stop, error, at(startedH)],
        );
        added.push(rows[0]!.id);
      }
      // Three no-answer runs; the abandoned one isn't counted.
      expect((await gatherHealth(sql, NOW)).backfillNoAnswer).toBe(3);
    } finally {
      await db.query(`delete from sync_runs where id = any($1)`, [added]);
    }
  });
});

describe("runHealth", () => {
  const fakeConnect = (modes: string[], fail = false) => () =>
    ({
      begin: async (mode: string, fn: (tx: unknown) => Promise<unknown>) => {
        modes.push(mode);
        if (fail) throw new Error("password authentication failed for user | <b>");
        return (pgliteSql(db) as unknown as { begin: (f: typeof fn) => Promise<unknown> }).begin(fn);
      },
      end: async () => {},
    }) as unknown as Sql;

  it("reads in a read-only transaction, appends the table to the job summary, and exits 1 on problems", async () => {
    const dir = mkdtempSync(join(tmpdir(), "health-"));
    const summary = join(dir, "summary.md");
    const modes: string[] = [];
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const code = await runHealth({ SUPABASE_DB_URL: "postgres://test", GITHUB_STEP_SUMMARY: summary }, { connect: fakeConnect(modes), now: () => NOW });
    expect(code).toBe(1);
    expect(modes).toEqual(["read only"]);
    const md = readFileSync(summary, "utf8");
    expect(md).toMatch(/^## Sync health: 4 problems\n/);
    for (const check of ["Incremental sync is recent", "Runs stuck running", "Nightly sections", "Quarantined votes"]) {
      expect(md).toContain(`| ${check} | **Problem** |`);
    }
    // backfill's latest run is the stuck one, which also shows under latest runs; the latest incremental is running.
    expect(md).toContain("| Latest run of each job | OK |");
    expect(md).toContain("| Bills with actions but no stage | OK | 2 bills (a problem over 5,000; the nightly gives up to 5,000 a stage) |");
    expect(md).toContain("| New reports | Info | 2 reports with status new in data_reports |");
    expect(md).toContain("| Other failed runs in the last 24 hours | Info | incremental #7 at Dec 2, 2026, 11:24 UTC: connect ETIMEDOUT |");

    const relaxed = await runHealth(
      { SUPABASE_DB_URL: "postgres://test", HEALTH_MAX_UNSTAGED_BILLS: "1", HEALTH_INCREMENTAL_MAX_HOURS: "3" },
      { connect: fakeConnect([]), now: () => NOW, writeSummary: () => {} },
    );
    expect(relaxed).toBe(1);
    vi.restoreAllMocks();
  });

  it("exits 1 with a short, escaped message when the database can't be read", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const written: string[] = [];
    const code = await runHealth({ SUPABASE_DB_URL: "postgres://test" }, { connect: fakeConnect([], true), now: () => NOW, writeSummary: (m) => written.push(m) });
    expect(code).toBe(1);
    expect(written.join("")).toBe("## Sync health: couldn't read the database\n\nChecked Dec 2, 2026, 12:00 UTC.\n\npassword authentication failed for user \\| &lt;b&gt;\n");
    vi.restoreAllMocks();
  });

  it("exits 1 without SUPABASE_DB_URL, needing no other secret", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    let connected = false;
    expect(await runHealth({ CONGRESS_GOV_API_KEY: "x" }, { connect: () => ((connected = true), {} as Sql) })).toBe(1);
    expect(connected).toBe(false);
    vi.restoreAllMocks();
  });
});
