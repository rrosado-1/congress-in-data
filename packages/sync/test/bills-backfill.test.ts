/**
 * The bill backfill over a fake Congress.gov: a whole pass, resuming after a budget stop (inside
 * the first page and between pages), the guard's size and time stops, failures retried at the end,
 * the sweep when a type comes up short, and the job's stages.
 */
import { describe, expect, it } from "vitest";
import { RequestBudget, RunStoppedError } from "../src/budget.js";
import { RunGuard } from "../src/guard.js";
import { backfillBills, backfillPacing, newBillCursor, resumeBillCursor, type BillBackfillCursor } from "../src/bills/backfill.js";
import { BILL_TYPES } from "../src/bills/parse.js";
import { runBackfill, type BackfillCursor } from "../src/jobs/backfill.js";
import {
  FakeBillsDb,
  FakeCongressGov,
  billContext,
  fixtureBillRoutes,
  listEntry,
  listingRoute,
  syntheticBill,
  REAL_BILLS,
  type BillContextOptions,
} from "./fake-bills.js";

const NOW = new Date("2026-12-02T12:00:00Z");
const LATER = new Date("2026-12-03T12:00:00Z");

/** The four real bills, listed under their types as Congress.gov listed them; other types list nothing. */
function fixtureCongress(extraHr = 0): { routes: Record<string, unknown>; hr: Record<string, unknown>[] } {
  const hr: Record<string, unknown>[] = [listEntry(119, "hr", 8552, "2026-11-25")];
  const routes: Record<string, unknown> = {};
  for (const [type, number] of REAL_BILLS) Object.assign(routes, fixtureBillRoutes("real", 119, type, number));
  for (let n = 1; n <= extraHr; n++) {
    hr.push(listEntry(119, "hr", 1_000 + n));
    Object.assign(routes, syntheticBill(119, "hr", 1_000 + n));
  }
  const byType: Record<string, Record<string, unknown>[]> = {
    hr,
    s: [listEntry(119, "s", 5, "2026-10-22")],
    hjres: [listEntry(119, "hjres", 1, "2026-10-31")],
    hres: [listEntry(119, "hres", 9, "2026-09-28")],
  };
  for (const type of BILL_TYPES) routes[`/bill/119/${type}`] = listingRoute(() => byType[type] ?? []);
  return { routes, hr };
}

function setup(routes: Record<string, unknown>, options: BillContextOptions = {}, db = new FakeBillsDb()) {
  const web = new FakeCongressGov(routes);
  web.latency = async () => {};
  const ctx = billContext(db, web, { now: () => NOW, ...options });
  const saved = ctx.saved as BillBackfillCursor[];
  return { db, web, ctx, saved, save: async (c: BillBackfillCursor) => void saved.push(structuredClone(c)) };
}

const listOffsets = (web: FakeCongressGov, type: string) => web.requested.filter((r) => r.path === `/bill/119/${type}`).map((r) => Number(r.query.get("offset")));

describe("a whole pass", () => {
  it("reads every type, skips the lists an item says are empty, and finishes the cursor", async () => {
    const { db, web, ctx, saved, save } = setup(fixtureCongress().routes);
    const { cursor, stats } = await backfillBills(ctx, newBillCursor(119, NOW), { save });

    expect([...db.bills.keys()].sort()).toEqual(["119-hjres-1", "119-hr-8552", "119-hres-9", "119-s-5"]);
    expect(cursor).toMatchObject({ done: true, failed: [], short: {}, listed: { hr: 1, s: 1, hjres: 1, sjres: 0, hconres: 0, sconres: 0, hres: 1, sres: 0 } });
    expect(stats).toMatchObject({ listed: 4, fetched: 4, written: 4, skipped: 0, unchanged: 0, failed: [], duplicateActions: 1, shortActions: [] });
    expect(db.actions.get("119-s-5")).toHaveLength(39);
    expect(db.cosponsors.get("119-s-5")).toHaveLength(53);

    // One listing per type, then per bill the item and only the lists it says aren't empty.
    for (const type of BILL_TYPES) expect(web.count(`/bill/119/${type}`), type).toBe(1);
    expect(web.count("/bill/119/hr/8552/cosponsors")).toBe(1);
    expect(web.count("/bill/119/s/5/committees")).toBe(0); // no committees container on the item
    expect(web.count("/bill/119/hres/9/cosponsors")).toBe(0);
    expect(stats.requests).toBe(4 + 3 + 4 + 3);
    expect(ctx.budget.requestsUsed).toBe(8 + 14);

    // Saved at the start, after each type, and once done.
    expect(saved[0]).toMatchObject({ type: "hr", offset: 0, done: false, passStartedAt: NOW.toISOString() });
    expect(saved.at(-1)).toMatchObject({ done: true });
    expect([...ctx.changedTags].sort()).toEqual(["bill:119-hjres-1", "bill:119-hr-8552", "bill:119-hres-9", "bill:119-s-5", "bills"]);
    expect(ctx.summary.bills).toMatchObject({ congress: 119, fetched: 4, written: 4, requestsPerBill: 3.5 });
  });

  it("goes through 250 at a time", async () => {
    const { db, web, ctx, save } = setup(fixtureCongress(300).routes);
    await backfillBills(ctx, newBillCursor(119, NOW), { save });
    expect(listOffsets(web, "hr")).toEqual([0, 250]);
    expect(web.requested.find((r) => r.path === "/bill/119/hr")!.query.get("limit")).toBe("250");
    expect(db.bills.size).toBe(304);
  });

  it("reads again only bills listed as changed, and only the item of one that turns out unchanged", async () => {
    const { db, web, ctx, saved, save } = setup(fixtureCongress(5).routes);
    const first = await backfillBills(ctx, newBillCursor(119, NOW), { save });
    expect(resumeBillCursor(first.cursor, 119, LATER)).toMatchObject({ passStartedAt: LATER.toISOString(), type: "hr", offset: 0, done: false });

    // Two bills are listed as changed on Dec 3 (listings give only the day). H.R. 1002's item has
    // a new updateDate; H.R. 1001's doesn't (the change the listing shows was already read).
    const { routes } = fixtureCongress(5);
    const hr = (routes["/bill/119/hr"] as (q: URLSearchParams) => { bills: Record<string, unknown>[] })(new URLSearchParams({ limit: "250" })).bills;
    hr[1] = listEntry(119, "hr", 1_001, "2026-12-03");
    hr[2] = listEntry(119, "hr", 1_002, "2026-12-03");
    Object.assign(routes, syntheticBill(119, "hr", 1_002, "2026-12-03T01:00:00Z"));
    routes["/bill/119/hr"] = listingRoute(() => hr);
    const again = setup(routes, { now: () => LATER }, db);
    const { stats } = await backfillBills(again.ctx, resumeBillCursor(saved.at(-1), 119, LATER), { save: again.save });
    expect(stats).toMatchObject({ listed: 9, skipped: 7, unchanged: 1, fetched: 1, written: 1 });
    expect(again.web.count("/bill/119/hr/1001")).toBe(1);
    expect(again.web.count("/bill/119/hr/1001/actions")).toBe(0);
    expect(again.web.count("/bill/119/hr/1002/actions")).toBe(1);
    expect(again.web.count("/bill/119/hr/8552")).toBe(0);
    expect(db.bills.get("119-hr-1001")!.fetched_at).toEqual(LATER);
    expect(again.ctx.changedTags.has("bill:119-hr-1001")).toBe(false);
    expect(again.ctx.changedTags.has("bill:119-hr-1002")).toBe(true);
    expect(web.requested.length).toBeGreaterThan(again.web.requested.length);
  });
});

describe("pacing", () => {
  it("spreads the backfill's 3,500 an hour at about one a second", () => {
    expect(backfillPacing(3_500)).toBe(1_028);
    expect(backfillPacing(100_000)).toBe(720); // never faster than the key's 5,000
  });
});

describe("resuming", () => {
  it("picks up a pass stopped inside its first page, reading each bill once", async () => {
    const { routes } = fixtureCongress(300);
    const first = setup(routes, { budget: new RequestBudget(120) });
    await expect(backfillBills(first.ctx, newBillCursor(119, NOW), { save: first.save })).rejects.toBeInstanceOf(RunStoppedError);
    const stopped = first.saved.at(-1)!;
    expect(stopped).toMatchObject({ type: "hr", offset: 0, done: false });
    const readBefore = first.db.bills.size;
    expect(readBefore).toBeGreaterThan(50);

    const second = setup(routes, { now: () => LATER }, first.db);
    const resumed = resumeBillCursor(stopped, 119, LATER);
    expect(resumed.passStartedAt).toBe(NOW.toISOString());
    const { stats } = await backfillBills(second.ctx, resumed, { save: second.save });
    expect(stats.skipped).toBe(readBefore);
    expect(first.db.bills.size).toBe(304);
    // Each bill is read once, except the few in flight when the budget ran out (item read, lists not).
    const reads = Array.from({ length: 300 }, (_, i) => first.web.count(`/bill/119/hr/${1_001 + i}`) + second.web.count(`/bill/119/hr/${1_001 + i}`));
    expect(reads.every((n) => n === 1 || n === 2)).toBe(true);
    expect(reads.filter((n) => n === 2).length).toBeLessThanOrEqual(4);
  });

  it("starts again at the page it stopped on, not the first", async () => {
    const { routes } = fixtureCongress(300);
    // The first page: 1 listing + 4 (H.R. 8552) + 249 bills x 2; stops a few bills into the second page.
    const first = setup(routes, { budget: new RequestBudget(1 + 4 + 249 * 2 + 1 + 10) });
    await expect(backfillBills(first.ctx, newBillCursor(119, NOW), { save: first.save })).rejects.toMatchObject({ reason: "request_budget" });
    expect(first.saved.at(-1)).toMatchObject({ type: "hr", offset: 250 });

    const second = setup(routes, { now: () => LATER }, first.db);
    const { cursor } = await backfillBills(second.ctx, resumeBillCursor(first.saved.at(-1), 119, LATER), { save: second.save });
    expect(listOffsets(second.web, "hr")).toEqual([250]);
    expect(cursor.done).toBe(true);
    expect(first.db.bills.size).toBe(304);
  });

  it("starts a new pass from a cursor of another Congress or a broken one", () => {
    const fresh = newBillCursor(119, LATER);
    expect(resumeBillCursor({ ...newBillCursor(118, NOW), type: "s", offset: 250 }, 119, LATER)).toEqual(fresh);
    expect(resumeBillCursor({ ...newBillCursor(119, NOW), type: "treaty" }, 119, LATER)).toEqual(fresh);
    expect(resumeBillCursor({ ...newBillCursor(119, NOW), offset: -1 }, 119, LATER)).toEqual(fresh);
    expect(resumeBillCursor({ congress: 119, type: "s", offset: 0, passStartedAt: "never" }, 119, LATER)).toEqual(fresh);
    expect(resumeBillCursor(null, 119, LATER)).toEqual(fresh);
    expect(resumeBillCursor({ congress: 119, passStartedAt: NOW.toISOString(), type: "s", offset: 0 }, 119, LATER)).toMatchObject({ type: "s", failed: [], listed: {}, sweep: false });
  });
});

describe("the guard", () => {
  it("stops at the size limit before the next page, with the cursor saved", async () => {
    let size = 0;
    const guard = new RunGuard({ sizeBytes: async () => size, sizeLimitBytes: 430 });
    const { routes } = fixtureCongress(300);
    const run = setup(routes, { guard });
    const save = async (c: BillBackfillCursor) => {
      await run.save(c);
      if (c.offset === 250) size = 431; // the database grew past the limit during the first page
    };
    await expect(backfillBills(run.ctx, newBillCursor(119, NOW), { save })).rejects.toMatchObject({ reason: "size_limit" });
    expect(run.saved.at(-1)).toMatchObject({ type: "hr", offset: 250, done: false });
    expect(listOffsets(run.web, "hr")).toEqual([0]);
    expect(run.db.bills.size).toBe(250);
  });

  it("stops at the time limit between types", async () => {
    let clock = 0;
    const guard = new RunGuard({ sizeBytes: async () => 0, sizeLimitBytes: 1, deadline: 10, now: () => clock });
    const run = setup(fixtureCongress().routes, { guard });
    const save = async (c: BillBackfillCursor) => {
      await run.save(c);
      if (c.type === "hjres") clock = 10;
    };
    await expect(backfillBills(run.ctx, newBillCursor(119, NOW), { save })).rejects.toMatchObject({ reason: "time_limit" });
    expect(run.saved.at(-1)).toMatchObject({ type: "hjres", offset: 0 });
    expect(run.web.count("/bill/119/hjres")).toBe(0);
    expect([...run.db.bills.keys()].sort()).toEqual(["119-hr-8552", "119-s-5"]);
  });
});

describe("failures", () => {
  it("keeps going past a bill that fails, retries it at the end, and reports one that still fails", async () => {
    const { routes } = fixtureCongress(3);
    let flaky = 0;
    routes["/bill/119/hr/1001"] = () => (flaky++ === 0 ? new Response("gone for now", { status: 404 }) : (syntheticBill(119, "hr", 1_001)["/bill/119/hr/1001"] as object));
    routes["/bill/119/hr/1002"] = () => new Response("broken", { status: 500 });
    const run = setup(routes);
    const { cursor, stats } = await backfillBills(run.ctx, newBillCursor(119, NOW), { save: run.save });

    expect(cursor).toMatchObject({ done: true, failed: ["119-hr-1002"] });
    // Failed bills don't trigger a second read of the listing: they're retried at the end instead.
    expect(stats.failed).toEqual(["119-hr-1001", "119-hr-1002", "119-hr-1002"]);
    expect(cursor.short).toEqual({});
    expect(listOffsets(run.web, "hr")).toEqual([0]);
    expect(run.db.bills.has("119-hr-1001")).toBe(true);
    expect(run.db.bills.has("119-hr-1003")).toBe(true);
    expect(run.ctx.fetchFailures).toEqual(["bill 119-hr-1002"]);
    // 500s are retried by the client (4 retries) on each of the two tries.
    expect(run.web.count("/bill/119/hr/1002")).toBe(10);
    // The failures were in the cursor before the end, so a stop there would still retry them.
    expect(run.saved.find((c) => c.type === "s")?.failed).toEqual(["119-hr-1001", "119-hr-1002"]);
  });

  it("drops a failed bill from the cursor once it reads fine later in the pass, so it isn't retried at the end", async () => {
    const { routes } = fixtureCongress(2);
    let flaky = 0;
    routes["/bill/119/hr/1001"] = () => (flaky++ === 0 ? new Response("gone for now", { status: 404 }) : (syntheticBill(119, "hr", 1_001)["/bill/119/hr/1001"] as object));
    // Listed one short, so the type is read again (the sweep), which reads H.R. 1001 again.
    routes["/bill/119/hr"] = () => ({ bills: [listEntry(119, "hr", 1_001), listEntry(119, "hr", 1_002)], pagination: { count: 3 } });
    const run = setup(routes);
    const { cursor, stats } = await backfillBills(run.ctx, newBillCursor(119, NOW), { save: run.save });
    expect(stats.failed).toEqual(["119-hr-1001"]);
    expect(run.saved.find((c) => c.type === "hr" && c.sweep && c.offset > 0)?.failed).toEqual([]);
    expect(cursor).toMatchObject({ done: true, failed: [] });
    expect(run.web.count("/bill/119/hr/1001")).toBe(2);
    expect(run.ctx.fetchFailures).toEqual([]);
  });

  it("stops a run when bills keep failing (a changed response shape), instead of spending its budget", async () => {
    const { routes } = fixtureCongress(60);
    for (let n = 1; n <= 60; n++) routes[`/bill/119/hr/${1_000 + n}`] = { bill: { congress: 119, type: "HR", number: String(1_000 + n) } };
    const run = setup(routes);
    await expect(backfillBills(run.ctx, newBillCursor(119, NOW), { save: run.save })).rejects.toThrow(/50 bills failed/);
  });

  it("refuses a page whose bills it can't read", async () => {
    const run = setup({ ...fixtureCongress().routes, "/bill/119/hr": { error: "something else" } });
    await expect(backfillBills(run.ctx, newBillCursor(119, NOW), { save: run.save })).rejects.toThrow(/has no bills/);
    expect(run.saved.at(-1)).toMatchObject({ type: "hr", offset: 0 });
  });
});

describe("completeness", () => {
  it("reads a type once more when fewer are stored than listed, and records it if still short", async () => {
    const { routes } = fixtureCongress(2);
    Object.assign(routes, syntheticBill(119, "hr", 1_003));
    const two = [listEntry(119, "hr", 1_001), listEntry(119, "hr", 1_002)];
    const three = [...two, listEntry(119, "hr", 1_003)];
    let reads = 0;
    // The first read misses H.R. 1003 (it moved between pages); the second finds it.
    routes["/bill/119/hr"] = (q: URLSearchParams) => {
      reads += 1;
      const all = reads <= 2 ? two : three;
      const offset = Number(q.get("offset"));
      return { bills: all.slice(offset, offset + 250), pagination: { count: 3 } };
    };
    const run = setup(routes);
    // A listing that says 3 but holds 2 needs a second, empty page to end.
    const { cursor, stats } = await backfillBills(run.ctx, newBillCursor(119, NOW), { save: run.save });
    expect(listOffsets(run.web, "hr")).toEqual([0, 2, 0]);
    expect(run.db.bills.has("119-hr-1003")).toBe(true);
    expect(cursor.short).toEqual({});
    expect(stats.skipped).toBe(2);
    expect(run.saved.some((c) => c.type === "hr" && c.sweep)).toBe(true);

    // A listing that's always one short: swept once, then recorded.
    const short = setup({ ...routes, "/bill/119/hr": () => ({ bills: two, pagination: { count: 3 } }) });
    const result = await backfillBills(short.ctx, newBillCursor(119, NOW), { save: short.save });
    expect(result.cursor.short).toEqual({ hr: { listed: 3, stored: 2 } });
    expect(listOffsets(short.web, "hr")).toEqual([0, 2, 0, 2]);
  });
});

describe("the backfill job", () => {
  it("skips the votes once they're done, runs the bills, and links votes", async () => {
    const db = new FakeBillsDb();
    db.cursors.backfill = { congress: 119, stage: "votes-done", offset: 0 } satisfies BackfillCursor;
    db.reconcile = [{ vote_id: "h-119-1-23", bill_id: "119-s-5", previous_bill_id: null }];
    const run = setup(fixtureCongress().routes, {}, db);
    const result = (await runBackfill(run.ctx)) as { cursor: BackfillCursor };
    expect(result.cursor).toMatchObject({ congress: 119, stage: "bills-done", bills: { done: true } });
    expect((run.ctx.saved as BackfillCursor[])[0]).toMatchObject({ stage: "bills", bills: { type: "hr", offset: 0 } });
    expect(run.ctx.changedTags.has("vote:h-119-1-23")).toBe(true);
    expect(run.ctx.summary.vote_bill_links).toMatchObject({ changed: 1 });
    expect(db.queries.some((q) => q.includes("from party_periods") || q.includes("from members"))).toBe(false);
  });

  it("resumes a bill pass from the saved cursor and still links after a stop", async () => {
    const db = new FakeBillsDb();
    const bills = { ...newBillCursor(119, NOW), type: "hres" as const };
    db.cursors.backfill = { congress: 119, stage: "bills", offset: 0, bills } satisfies BackfillCursor;
    const run = setup(fixtureCongress().routes, { budget: new RequestBudget(2) }, db);
    await expect(runBackfill(run.ctx)).rejects.toBeInstanceOf(RunStoppedError);
    expect(run.web.requested.map((r) => r.path)).toEqual(["/bill/119/hres", "/bill/119/hres/9"]);
    expect(db.queries.some((q) => q.includes("reconcile_vote_bills"))).toBe(true);
    expect((run.ctx.saved as BackfillCursor[]).at(-1)).toMatchObject({ stage: "bills", bills: { type: "hres", passStartedAt: NOW.toISOString() } });
  });

  // A hung connection, as Node's fetch reports it once AbortSignal.timeout fires.
  const timeout = () => {
    throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
  };

  it("ends a run Congress.gov doesn't answer as a clean source_unreachable stop, with the cursor kept", async () => {
    const db = new FakeBillsDb();
    db.cursors.backfill = { congress: 119, stage: "votes-done", offset: 0 } satisfies BackfillCursor;
    const run = setup({ ...fixtureCongress().routes, "/bill/119/hr": timeout }, {}, db);
    const error = await runBackfill(run.ctx).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RunStoppedError);
    expect(error).toMatchObject({ reason: "source_unreachable" });
    expect(db.queries.some((q) => q.includes("reconcile_vote_bills"))).toBe(true);
    expect((run.ctx.saved as BackfillCursor[]).at(-1)).toMatchObject({ stage: "bills", bills: { type: "hr", offset: 0 } });
  });

  it("stops the same way when bill after bill gets no answer, and still fails on bills that answer wrongly", async () => {
    const noAnswer = fixtureCongress(60);
    for (let n = 1; n <= 60; n++) noAnswer.routes[`/bill/119/hr/${1_000 + n}`] = timeout;
    const db = new FakeBillsDb();
    db.cursors.backfill = { congress: 119, stage: "votes-done", offset: 0 } satisfies BackfillCursor;
    const run = setup(noAnswer.routes, {}, db);
    await expect(runBackfill(run.ctx)).rejects.toMatchObject({ name: "RunStoppedError", reason: "source_unreachable" });

    const wrong = fixtureCongress(60);
    for (let n = 1; n <= 60; n++) wrong.routes[`/bill/119/hr/${1_000 + n}`] = { bill: { congress: 119, type: "HR", number: String(1_000 + n) } };
    const db2 = new FakeBillsDb();
    db2.cursors.backfill = { congress: 119, stage: "votes-done", offset: 0 } satisfies BackfillCursor;
    const error = await runBackfill(setup(wrong.routes, {}, db2).ctx).catch((e: unknown) => e);
    expect(error).not.toBeInstanceOf(RunStoppedError);
    expect(String(error)).toMatch(/50 bills failed/);
  });
});
