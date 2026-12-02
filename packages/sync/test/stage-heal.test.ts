/**
 * The nightly's self-heal of bill stages: bills with stored actions but no stage get one from the
 * stored actions, oldest id first, at most SELF_HEAL_STAGE_LIMIT a night, with no requests to
 * anyone. The selection query runs against a real, migrated Postgres (PGlite); the heal itself
 * against the fake bills database the recompute's other tests use.
 */
import type { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { orderActions, parseActionsPage, parseBillItem } from "../src/bills/parse.js";
import { countUnstagedBills, healUnstagedForRun, readBillBatch } from "../src/bills/status-run.js";
import { storeBill, type FetchedBill } from "../src/bills/store.js";
import { DEFAULT_SELF_HEAL_STAGE_LIMIT, readEnv, selfHealStageLimit } from "../src/env.js";
import { FakeBillsDb, FakeCongressGov, REAL_BILLS, billContext, billFixture } from "./fake-bills.js";
import { migratedDb } from "./pglite.js";
import { pgliteSql } from "./pglite-sql.js";

const T1 = new Date("2026-12-02T08:00:00Z");

function realBill(type: string, number: number): FetchedBill {
  return {
    bill: parseBillItem(billFixture(`real/bill-119-${type}-${number}`)),
    actions: orderActions(parseActionsPage(billFixture(`real/bill-119-${type}-${number}-actions`)).actions).rows,
    cosponsors: [],
    committees: [],
  };
}

/** The four real bills, stored with their stages, then three of them stripped of it (as old code stored them). */
async function unstagedDb(): Promise<FakeBillsDb> {
  const db = new FakeBillsDb();
  for (const [type, number] of REAL_BILLS) await storeBill(db.sql(), realBill(type, number), T1);
  for (const id of ["119-hjres-1", "119-hr-8552", "119-hres-9"]) {
    Object.assign(db.bills.get(id)!, { status_stage: null, status_date: null, status_detail: null, status_seq: null });
  }
  return db;
}

/** A context whose every way out to the network throws, and counts the attempt. */
function offlineContext(db: FakeBillsDb, limit?: number) {
  const web = new FakeCongressGov();
  const ctx = billContext(db, web);
  const attempts: string[] = [];
  ctx.fetchImpl = (async (input: string | URL | Request) => {
    attempts.push(String(input instanceof Request ? input.url : input));
    throw new Error("no network in the self-heal");
  }) as typeof fetch;
  ctx.congressGov = new Proxy({} as typeof ctx.congressGov, {
    get(_, key) {
      attempts.push(`congressGov.${String(key)}`);
      throw new Error("no Congress.gov in the self-heal");
    },
  });
  if (limit !== undefined) ctx.env = { ...ctx.env, selfHealStageLimit: limit };
  return { ctx, web, attempts };
}

describe("SELF_HEAL_STAGE_LIMIT", () => {
  it("defaults to 5,000, takes a whole number, and 0 turns the heal off", () => {
    expect(DEFAULT_SELF_HEAL_STAGE_LIMIT).toBe(5000);
    expect(selfHealStageLimit(undefined)).toBe(5000);
    expect(selfHealStageLimit(" 250 ")).toBe(250);
    expect(selfHealStageLimit("0")).toBe(0);
    for (const bad of ["", "-1", "1.5", "lots"]) expect(selfHealStageLimit(bad)).toBe(5000);
    expect(readEnv({ CONGRESS_GOV_API_KEY: "k", SUPABASE_DB_URL: "u", SELF_HEAL_STAGE_LIMIT: "12" }).selfHealStageLimit).toBe(12);
    expect(readEnv({ CONGRESS_GOV_API_KEY: "k", SUPABASE_DB_URL: "u" }).selfHealStageLimit).toBe(5000);
  });
});

describe("healUnstagedForRun", () => {
  it("gives every bill with actions but no stage one, from the stored actions, with no network at all", async () => {
    const db = await unstagedDb();
    const { ctx, web, attempts } = offlineContext(db);
    const summary = await healUnstagedForRun(ctx);
    expect(summary).toEqual({ limit: 5000, found: 3, fixed: 3, skipped: 0, failed: 0, failedIds: [], remaining: 0 });
    expect(ctx.summary.stage_heal).toEqual(summary);
    expect(db.bills.get("119-hr-8552")).toMatchObject({ status_stage: "became_law", status_detail: "ENACTED:SIGNED" });
    expect(db.bills.get("119-hres-9")!.status_stage).toBe("referred");
    expect(db.bills.get("119-hjres-1")!.status_stage).not.toBeNull();
    expect([...ctx.changedTags].sort()).toEqual(["bill:119-hjres-1", "bill:119-hr-8552", "bill:119-hres-9", "bills"]);
    expect(attempts).toEqual([]);
    expect(web.requested).toEqual([]);
  });

  it("stops at the cap, oldest id first, and the next night carries on", async () => {
    const db = await unstagedDb();
    const first = offlineContext(db, 2);
    expect(await healUnstagedForRun(first.ctx)).toEqual({ limit: 2, found: 3, fixed: 2, skipped: 0, failed: 0, failedIds: [], remaining: 1 });
    // Ids sort as text: 119-hjres-1 < 119-hr-8552 < 119-hres-9.
    expect(db.bills.get("119-hjres-1")!.status_stage).not.toBeNull();
    expect(db.bills.get("119-hr-8552")!.status_stage).not.toBeNull();
    expect(db.bills.get("119-hres-9")!.status_stage).toBeNull();
    // Only the unstaged bills were read: the staged S. 5 never comes into a batch.
    const second = offlineContext(db, 2);
    expect(await healUnstagedForRun(second.ctx)).toMatchObject({ found: 1, fixed: 1, remaining: 0 });
    expect(db.bills.get("119-hres-9")!.status_stage).toBe("referred");
    expect(await healUnstagedForRun(offlineContext(db, 2).ctx)).toMatchObject({ found: 0, fixed: 0, remaining: 0 });
    expect(first.attempts.concat(second.attempts)).toEqual([]);
  });

  it("reads in batches no bigger than what's left under the cap", async () => {
    const db = await unstagedDb();
    const { ctx } = offlineContext(db, 2);
    db.queries.length = 0;
    await healUnstagedForRun(ctx);
    const reads = db.queries.filter((q) => q.startsWith("select id, bill_type"));
    expect(reads).toHaveLength(1);
  });

  it("leaves a bill with no stored actions alone: there's nothing to derive a stage from", async () => {
    const db = await unstagedDb();
    db.actions.delete("119-hres-9");
    const { ctx } = offlineContext(db);
    expect(await healUnstagedForRun(ctx)).toMatchObject({ found: 2, fixed: 2, remaining: 0 });
    expect(db.bills.get("119-hres-9")!.status_stage).toBeNull();
  });

  it("counts a bill it can't derive, which stays without a stage", async () => {
    const db = await unstagedDb();
    db.actions.get("119-hres-9")![0]!.vote_ids = '{"bogus"}';
    const { ctx } = offlineContext(db);
    expect(await healUnstagedForRun(ctx)).toEqual({ limit: 5000, found: 3, fixed: 2, skipped: 0, failed: 1, failedIds: ["119-hres-9"], remaining: 1 });
  });

  it("does nothing but count when turned off", async () => {
    const db = await unstagedDb();
    const { ctx, attempts } = offlineContext(db, 0);
    db.statusBatches = 0;
    expect(await healUnstagedForRun(ctx)).toEqual({ limit: 0, found: 3, fixed: 0, skipped: 0, failed: 0, failedIds: [], remaining: 3 });
    expect(db.statusBatches).toBe(0);
    expect(ctx.changedTags.size).toBe(0);
    expect(attempts).toEqual([]);
  });
});

describe("the selection, in Postgres", () => {
  let pg: PGlite;
  beforeAll(async () => {
    pg = await migratedDb();
    // id, stage, stored actions
    const bills: [string, string | null, number][] = [
      ["119-hr-10", null, 2],
      ["119-hr-2", null, 1],
      ["119-hr-3", "introduced", 1],
      ["119-hr-4", null, 0],
      ["119-s-1", null, 3],
      ["118-hr-1", null, 1],
    ];
    for (const [id, stage, actions] of bills) {
      const [congress, type, number] = id.split("-");
      await pg.query(`insert into bills (id, congress, bill_type, number, status_stage) values ($1, $2, $3, $4, $5)`, [id, Number(congress), type, Number(number), stage]);
      for (let i = 0; i < actions; i++) await pg.query(`insert into bill_actions (bill_id, seq, action_date, text) values ($1, $2, '2025-01-0${i + 1}', 'Introduced')`, [id, i]);
    }
  });
  afterAll(async () => {
    await pg.close();
  });

  const filter = { after: "", congress: null, citingVotes: false, unstaged: true, limit: 100 };

  it("picks only bills with no stage and at least one action, in id order", async () => {
    const rows = await readBillBatch(pgliteSql(pg), filter);
    expect(rows.map((r) => r.id)).toEqual(["118-hr-1", "119-hr-10", "119-hr-2", "119-s-1"]);
    expect(await countUnstagedBills(pgliteSql(pg))).toBe(4);
  });

  it("pages by id under a limit, and can keep to one Congress", async () => {
    const sql = pgliteSql(pg);
    expect((await readBillBatch(sql, { ...filter, limit: 2 })).map((r) => r.id)).toEqual(["118-hr-1", "119-hr-10"]);
    expect((await readBillBatch(sql, { ...filter, after: "119-hr-10", limit: 2 })).map((r) => r.id)).toEqual(["119-hr-2", "119-s-1"]);
    expect((await readBillBatch(sql, { ...filter, congress: 119 })).map((r) => r.id)).toEqual(["119-hr-10", "119-hr-2", "119-s-1"]);
  });

  it("reads every bill with the filter off, as the maintenance status task does", async () => {
    expect(await readBillBatch(pgliteSql(pg), { ...filter, unstaged: false })).toHaveLength(6);
  });
});
