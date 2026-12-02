/**
 * Bills in the 30-minute sync: the window from the watermark, earlier Congresses skipped, the
 * watermark moving only when a window is finished, and a stopped run keeping its window.
 */
import { describe, expect, it } from "vitest";
import { RequestBudget, RunStoppedError } from "../src/budget.js";
import {
  WATERMARK_OVERLAP_MS,
  apiDateTime,
  nextWindow,
  readIncrementalCursor,
  syncRecentBills,
  type IncrementalBillCursor,
} from "../src/bills/incremental.js";
import { FakeBillsDb, FakeCongressGov, billContext, billFixture, fixtureBillRoutes, listEntry, syntheticBill } from "./fake-bills.js";

const NOW = new Date("2025-10-03T12:00:00Z");

function setup(listing: Record<string, unknown>[], options: { budget?: RequestBudget; db?: FakeBillsDb; now?: Date; pageSize?: number } = {}) {
  const routes: Record<string, unknown> = {
    ...fixtureBillRoutes(119, "s", 202),
    ...fixtureBillRoutes(119, "hres", 55),
    // An earlier Congress's bill: listed, never read.
    "/bill/118/hr/9999": { bill: {} },
  };
  for (let n = 1; n <= 20; n++) Object.assign(routes, syntheticBill(119, "hr", n, "2025-10-03T10:00:00Z"));
  const db = options.db ?? new FakeBillsDb();
  const web = new FakeCongressGov(routes);
  web.latency = async () => {};
  routes["/bill"] = (q: URLSearchParams) => {
    const offset = Number(q.get("offset") ?? 0);
    const limit = Math.min(Number(q.get("limit")), options.pageSize ?? 250);
    return { bills: listing.slice(offset, offset + limit), pagination: { count: listing.length } };
  };
  const ctx = billContext(db, web, { now: () => options.now ?? NOW, budget: options.budget });
  const saved: IncrementalBillCursor[] = [];
  return { db, web, ctx, saved, save: async (c: IncrementalBillCursor) => void saved.push(structuredClone(c)) };
}

const updatedListing = () => (billFixture("list-updated") as { bills: Record<string, unknown>[] }).bills;

describe("the window", () => {
  it("starts an hour before the watermark and ends now; the first run looks back an hour", () => {
    expect(nextWindow({ watermark: "2025-10-03T11:00:00.000Z", window: null }, NOW)).toEqual({ from: "2025-10-03T10:00:00.000Z", to: NOW.toISOString() });
    expect(nextWindow({ watermark: null, window: null }, NOW)).toEqual({ from: new Date(NOW.getTime() - WATERMARK_OVERLAP_MS).toISOString(), to: NOW.toISOString() });
    const unfinished = { from: "2025-10-03T08:00:00.000Z", to: "2025-10-03T11:30:00.000Z" };
    expect(nextWindow({ watermark: "2025-10-03T09:00:00.000Z", window: unfinished }, NOW)).toEqual(unfinished);
    expect(apiDateTime("2025-10-03T08:00:00.123Z")).toBe("2025-10-03T08:00:00Z");
  });

  it("reads the cursor from the incremental's saved cursor, ignoring anything malformed", () => {
    expect(readIncrementalCursor(null)).toEqual({ watermark: null, window: null });
    expect(readIncrementalCursor({ bills: { watermark: "nope", window: { from: "2025-01-01T00:00:00Z" } } })).toEqual({ watermark: null, window: null });
    expect(readIncrementalCursor({ bills: { watermark: "2025-10-03T11:00:00Z", window: { from: "2025-10-03T10:00:00Z", to: "2025-10-03T11:30:00Z" } } })).toEqual({
      watermark: "2025-10-03T11:00:00Z",
      window: { from: "2025-10-03T10:00:00Z", to: "2025-10-03T11:30:00Z" },
    });
  });
});

describe("syncRecentBills", () => {
  it("reads the 119th Congress's changed bills, skips earlier Congresses, and moves the watermark to the newest update", async () => {
    const run = setup(updatedListing());
    const saved = { watermark: "2025-10-03T11:00:00.000Z", window: null };
    const { cursor, stats } = await syncRecentBills(run.ctx, saved, { save: run.save });

    const list = run.web.requested.find((r) => r.path === "/bill")!;
    expect(list.query.get("fromDateTime")).toBe("2025-10-03T10:00:00Z");
    expect(list.query.get("toDateTime")).toBe("2025-10-03T12:00:00Z");
    expect(list.query.get("limit")).toBe("250");
    expect([...run.db.bills.keys()].sort()).toEqual(["119-hres-55", "119-s-202"]);
    expect(run.web.count("/bill/118/hr/9999")).toBe(0);
    expect(stats).toMatchObject({ listed: 2, fetched: 2, written: 2 });
    // The newest item updateDate read: S. 202's 2025-10-03T09:12:44Z, held at the old watermark.
    expect(cursor).toEqual({ watermark: "2025-10-03T11:00:00.000Z", window: null });
    expect(run.saved[0]).toEqual({ watermark: "2025-10-03T11:00:00.000Z", window: { from: "2025-10-03T10:00:00.000Z", to: NOW.toISOString() } });
    expect(run.ctx.changedTags.has("bill:119-s-202")).toBe(true);
    expect(run.ctx.summary.bills).toMatchObject({ window: { from: "2025-10-03T10:00:00.000Z" }, fetched: 2 });
  });

  it("moves the watermark forward to the newest update read, never past the window's end", async () => {
    const listing = [listEntry(119, "hr", 1, "2025-10-03", "2025-10-03T10:00:00Z")];
    const run = setup(listing);
    const { cursor } = await syncRecentBills(run.ctx, { watermark: "2025-10-03T09:00:00.000Z", window: null }, { save: run.save });
    expect(cursor.watermark).toBe("2025-10-03T10:00:00.000Z");

    const future = setup([listEntry(119, "hr", 2, "2025-10-03", "2025-10-03T10:00:00Z")], { now: new Date("2025-10-03T09:30:00Z") });
    const clamped = await syncRecentBills(future.ctx, { watermark: "2025-10-03T09:00:00.000Z", window: null }, { save: future.save });
    expect(clamped.cursor.watermark).toBe("2025-10-03T09:30:00.000Z");
  });

  it("reads every page of the window", async () => {
    const listing = Array.from({ length: 20 }, (_, i) => listEntry(119, "hr", i + 1, "2025-10-03", "2025-10-03T10:00:00Z"));
    const run = setup(listing, { pageSize: 8 });
    const { stats } = await syncRecentBills(run.ctx, { watermark: "2025-10-03T11:00:00.000Z", window: null }, { save: run.save });
    expect(run.web.requested.filter((r) => r.path === "/bill").map((r) => r.query.get("offset"))).toEqual(["0", "8", "16"]);
    expect(stats.fetched).toBe(20);
  });

  it("skips a bill already read since the window's end", async () => {
    const db = new FakeBillsDb();
    const first = setup(updatedListing(), { db });
    await syncRecentBills(first.ctx, { watermark: null, window: null }, { save: first.save });
    const second = setup(updatedListing(), { db, now: new Date("2025-10-03T12:30:00Z") });
    const { stats } = await syncRecentBills(second.ctx, { watermark: "2025-10-03T11:00:00.000Z", window: null }, { save: second.save });
    expect(stats).toMatchObject({ listed: 2, skipped: 2, fetched: 0 });
    expect(second.web.requested.map((r) => r.path)).toEqual(["/bill"]);
  });

  it("keeps the window when it stops on its budget, and the next run reads the same window without paying twice", async () => {
    const listing = Array.from({ length: 20 }, (_, i) => listEntry(119, "hr", i + 1, "2025-10-03", "2025-10-03T10:00:00Z"));
    const first = setup(listing, { budget: new RequestBudget(15) });
    const saved = { watermark: "2025-10-03T11:00:00.000Z", window: null };
    await expect(syncRecentBills(first.ctx, saved, { save: first.save })).rejects.toBeInstanceOf(RunStoppedError);
    const kept = first.saved.at(-1)!;
    expect(kept).toEqual({ watermark: "2025-10-03T11:00:00.000Z", window: { from: "2025-10-03T10:00:00.000Z", to: NOW.toISOString() } });
    const readFirst = first.db.bills.size;
    expect(readFirst).toBeGreaterThan(0);

    const later = new Date("2025-10-03T12:30:00Z");
    const second = setup(listing, { db: first.db, now: later });
    const { cursor, stats } = await syncRecentBills(second.ctx, kept, { save: second.save });
    expect(second.web.requested[0]!.query.get("toDateTime")).toBe("2025-10-03T12:00:00Z");
    expect(stats.skipped).toBe(readFirst);
    expect(first.db.bills.size).toBe(20);
    // Finished: the window is cleared and the watermark is the newest update read.
    expect(cursor).toEqual({ watermark: "2025-10-03T11:00:00.000Z", window: null });
  });
});
