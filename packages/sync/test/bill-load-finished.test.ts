/**
 * bill_load_finished() (supabase/migrations/20261215000000_bill_load_finished.sql), in a real
 * Postgres (PGlite) with every migration applied: the site's "bill load isn't finished" note goes
 * away once a backfill pass has read every bill type, whatever the run's status, and doesn't
 * show for a Congress no pass has started.
 */
import type { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { migratedDb } from "./pglite.js";

let db: PGlite;

beforeAll(async () => {
  db = await migratedDb();
}, 120_000);

afterAll(async () => {
  await db?.close();
});

beforeEach(async () => {
  await db.exec("delete from sync_runs");
});

async function finished(congress: number): Promise<boolean> {
  const { rows } = await db.query<{ f: boolean }>("select bill_load_finished($1) as f", [congress]);
  return rows[0]!.f;
}

async function run(job: string, status: string, cursor: unknown, startedAt: string): Promise<void> {
  await db.query("insert into sync_runs (job, status, cursor, started_at) values ($1, $2::sync_status, $3::jsonb, $4)", [job, status, JSON.stringify(cursor), startedAt]);
}

describe("bill_load_finished", () => {
  it("is false while a pass is under way", async () => {
    await run("backfill", "succeeded", { congress: 119, stage: "votes-done", offset: 0 }, "2026-12-01T10:00Z");
    await run("backfill", "partial", { congress: 119, stage: "bills", offset: 0 }, "2026-12-01T11:00Z");
    await run("backfill", "running", { congress: 119, stage: "bills", offset: 0 }, "2026-12-01T12:00Z");
    expect(await finished(119)).toBe(false);
  });

  it("is true for a Congress no pass has started (the 30-minute sync stores a new Congress's bills)", async () => {
    expect(await finished(120)).toBe(true);
    await run("backfill", "partial", { congress: 119, stage: "bills", offset: 0 }, "2026-12-01T11:00Z");
    await run("backfill", "succeeded", { congress: 119, stage: "votes-done", offset: 0 }, "2026-12-01T10:00Z");
    expect(await finished(120)).toBe(true);
  });

  it("is true once a pass finished, even when it ended partial with bills it couldn't read", async () => {
    await run("backfill", "partial", { congress: 119, stage: "bills-done", offset: 0 }, "2026-12-01T11:00Z");
    expect(await finished(119)).toBe(true);
  });

  it("stays true while a later pass started by hand rereads the listings", async () => {
    await run("backfill", "succeeded", { congress: 119, stage: "bills-done", offset: 0 }, "2026-12-01T11:00Z");
    await run("backfill", "running", { congress: 119, stage: "bills", offset: 0 }, "2026-12-02T11:00Z");
    expect(await finished(119)).toBe(true);
  });

  it("counts only the backfill, for the Congress asked about", async () => {
    await run("backfill", "succeeded", { congress: 119, stage: "bills-done", offset: 0 }, "2026-12-01T11:00Z");
    await run("backfill", "partial", { congress: 120, stage: "bills", offset: 0 }, "2026-12-01T12:00Z");
    await run("nightly", "succeeded", { congress: 120, stage: "bills-done", offset: 0 }, "2026-12-01T13:00Z");
    expect(await finished(120)).toBe(false);
  });

  it("is callable by visitors, who still can't read the cursor", async () => {
    for (const role of ["anon", "authenticated"]) {
      const { rows } = await db.query<{ exec: boolean; cursor: boolean }>(
        "select has_function_privilege($1, 'bill_load_finished(int)', 'execute') as exec, has_column_privilege($1, 'sync_runs', 'cursor', 'select') as cursor",
        [role],
      );
      expect(rows[0]).toEqual({ exec: true, cursor: false });
    }
    const { rows } = await db.query<{ definer: boolean }>("select prosecdef as definer from pg_proc where oid = 'bill_load_finished(int)'::regprocedure");
    expect(rows[0]!.definer).toBe(true);
  });
});
