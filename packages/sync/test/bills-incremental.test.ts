/**
 * Bills in the 30-minute sync: the window from the watermark, listed per Congress, the watermark
 * moving only when a window is finished, a stopped run keeping its window and page, a listing
 * that moves between its pages, failed bills retried on later runs, and the step's time limit.
 */
import { describe, expect, it } from "vitest";
import { RequestBudget, RunStoppedError } from "../src/budget.js";
import {
  BILL_STEP_MS,
  MAX_BILL_TRIES,
  WATERMARK_OVERLAP_MS,
  apiDateTime,
  billCongresses,
  nextWindow,
  readIncrementalCursor,
  syncRecentBills,
  type IncrementalBillCursor,
} from "../src/bills/incremental.js";
import { FakeBillsDb, FakeCongressGov, billContext, billFixture, fixtureBillRoutes, listEntry, syntheticBill } from "./fake-bills.js";

const NOW = new Date("2026-12-02T12:00:00Z");

type SetupOptions = { budget?: RequestBudget; db?: FakeBillsDb; now?: Date | (() => Date); pageSize?: number; routes?: Record<string, unknown>; listing120?: Record<string, unknown>[] };

function setup(listing: Record<string, unknown>[], options: SetupOptions = {}) {
  const routes: Record<string, unknown> = {
    ...fixtureBillRoutes("real", 119, "s", 5),
    ...fixtureBillRoutes("real", 119, "hres", 9),
  };
  for (let n = 1; n <= 20; n++) Object.assign(routes, syntheticBill(119, "hr", n, "2026-12-02T10:00:00Z"));
  const db = options.db ?? new FakeBillsDb();
  const web = new FakeCongressGov(routes);
  web.latency = async () => {};
  const listingOf = (entries: Record<string, unknown>[]) => (q: URLSearchParams) => {
    const offset = Number(q.get("offset") ?? 0);
    const limit = Math.min(Number(q.get("limit")), options.pageSize ?? 250);
    return { bills: entries.slice(offset, offset + limit), pagination: { count: entries.length } };
  };
  routes["/bill/119"] = listingOf(listing);
  routes["/bill/120"] = listingOf(options.listing120 ?? []);
  Object.assign(routes, options.routes ?? {});
  const now = options.now;
  const ctx = billContext(db, web, { now: typeof now === "function" ? now : () => now ?? NOW, budget: options.budget });
  const saved: IncrementalBillCursor[] = [];
  return { db, web, ctx, saved, save: async (c: IncrementalBillCursor) => void saved.push(structuredClone(c)) };
}

/** Two real 119th Congress bills, listed (as real listings do) with bare dates. */
const updatedListing = () => [listEntry(119, "s", 5, "2026-12-02"), listEntry(119, "hres", 9, "2026-12-02")];

const fresh = (watermark: string | null): IncrementalBillCursor => ({ watermark, window: null, retry: [] });
const windowOf = (from: string, to: string, more: Partial<IncrementalBillCursor["window"] & object> = {}) => ({
  from, to, congresses: [119], congressIndex: 0, offset: 0, newest: null, ...more,
});
const serverError = () => new Response("busy", { status: 500 });

describe("the window", () => {
  it("starts an hour before the watermark and ends now; the first run looks back an hour", () => {
    expect(nextWindow(fresh("2026-12-02T11:00:00.000Z"), NOW)).toEqual(windowOf("2026-12-02T10:00:00.000Z", NOW.toISOString()));
    expect(nextWindow(fresh(null), NOW)).toEqual(windowOf(new Date(NOW.getTime() - WATERMARK_OVERLAP_MS).toISOString(), NOW.toISOString()));
    // An unfinished window goes on at its listing, from that listing's first page.
    const unfinished = windowOf("2026-12-02T08:00:00.000Z", "2026-12-02T11:30:00.000Z", { congresses: [119, 120], congressIndex: 1, offset: 250, newest: "2026-12-02T09:00:00.000Z" });
    expect(nextWindow({ watermark: "2026-12-02T09:00:00.000Z", window: unfinished }, NOW)).toEqual({ ...unfinished, offset: 0 });
    expect(apiDateTime("2026-12-02T08:00:00.123Z")).toBe("2026-12-02T08:00:00Z");
  });

  it("lists the 119th, and the 120th too from January 3, 2027", () => {
    expect(billCongresses(NOW)).toEqual([119]);
    expect(billCongresses(new Date("2027-01-02T23:00:00Z"))).toEqual([119]);
    expect(billCongresses(new Date("2027-01-03T01:00:00Z"))).toEqual([119, 120]);
    expect(billCongresses(new Date("2027-06-01T00:00:00Z"))).toEqual([119, 120]);
  });

  it("reads the cursor from the incremental's saved cursor, ignoring anything malformed", () => {
    expect(readIncrementalCursor(null)).toEqual(fresh(null));
    expect(readIncrementalCursor({ bills: { watermark: "nope", window: { from: "2025-01-01T00:00:00Z" }, retry: [{ id: "x" }, { id: "119-hr-1", tries: 2 }] } })).toEqual({
      watermark: null, window: null, retry: [{ id: "119-hr-1", tries: 2 }],
    });
    // A window saved before it had a position is read from its start, with this run's Congresses.
    const old = readIncrementalCursor({ bills: { watermark: "2026-12-02T11:00:00Z", window: { from: "2026-12-02T10:00:00Z", to: "2026-12-02T11:30:00Z" } } });
    expect(old.window).toEqual({ from: "2026-12-02T10:00:00Z", to: "2026-12-02T11:30:00Z", congresses: [], congressIndex: 0, offset: 0, newest: null });
    expect(nextWindow(old, NOW)).toEqual(windowOf("2026-12-02T10:00:00Z", "2026-12-02T11:30:00Z"));
    const placed = { from: "2026-12-02T10:00:00Z", to: "2026-12-02T11:30:00Z", congresses: [119, 120], congressIndex: 1, offset: 250, newest: "2026-12-02T10:05:00Z" };
    expect(readIncrementalCursor({ bills: { watermark: null, window: placed, retry: [] } }).window).toEqual(placed);
  });
});

describe("syncRecentBills", () => {
  it("reads the 119th Congress's changed bills from its own listing, and keeps the watermark when nothing newer was read", async () => {
    const run = setup(updatedListing());
    const { cursor, stats } = await syncRecentBills(run.ctx, fresh("2026-12-02T11:00:00.000Z"), { save: run.save });

    const list = run.web.requested.find((r) => r.path === "/bill/119")!;
    expect(list.query.get("fromDateTime")).toBe("2026-12-02T10:00:00Z");
    expect(list.query.get("toDateTime")).toBe("2026-12-02T12:00:00Z");
    expect(list.query.get("limit")).toBe("250");
    expect([...run.db.bills.keys()].sort()).toEqual(["119-hres-9", "119-s-5"]);
    expect(run.web.requested.filter((r) => /^\/bill(\/\d+)?$/.test(r.path)).map((r) => r.path)).toEqual(["/bill/119"]);
    expect(stats).toMatchObject({ listed: 2, fetched: 2, written: 2 });
    // The items' updateDates (October and September) are older than the watermark: it stays.
    expect(cursor).toEqual(fresh("2026-12-02T11:00:00.000Z"));
    expect(run.saved[0]).toEqual({ watermark: "2026-12-02T11:00:00.000Z", window: windowOf("2026-12-02T10:00:00.000Z", NOW.toISOString()), retry: [] });
    // Saved again after the page, with the position past the listing's end.
    expect(run.saved[1]!.window).toMatchObject({ congressIndex: 1, offset: 0, newest: "2026-10-22T21:23:22.000Z" });
    expect(run.ctx.fetchFailures).toEqual([]);
    expect(run.ctx.changedTags.has("bill:119-s-5")).toBe(true);
    expect(run.ctx.summary.bills).toMatchObject({ window: { from: "2026-12-02T10:00:00.000Z" }, fetched: 2 });
  });

  it("moves the watermark forward to the newest update read, never past the window's end", async () => {
    const listing = [listEntry(119, "hr", 1, "2026-12-02")];
    const run = setup(listing);
    const { cursor } = await syncRecentBills(run.ctx, fresh("2026-12-02T09:00:00.000Z"), { save: run.save });
    expect(cursor.watermark).toBe("2026-12-02T10:00:00.000Z");

    const future = setup([listEntry(119, "hr", 2, "2026-12-02")], { now: new Date("2026-12-02T09:30:00Z") });
    const clamped = await syncRecentBills(future.ctx, fresh("2026-12-02T09:00:00.000Z"), { save: future.save });
    expect(clamped.cursor.watermark).toBe("2026-12-02T09:30:00.000Z");
  });

  it("reads every page of the window", async () => {
    const listing = Array.from({ length: 20 }, (_, i) => listEntry(119, "hr", i + 1, "2026-12-02"));
    const run = setup(listing, { pageSize: 8 });
    const { stats } = await syncRecentBills(run.ctx, fresh("2026-12-02T11:00:00.000Z"), { save: run.save });
    // Each later page starts on the last entry already read (8 a page: offsets 0, 7, 14).
    expect(run.web.requested.filter((r) => r.path === "/bill/119").map((r) => r.query.get("offset"))).toEqual(["0", "7", "14"]);
    expect(stats.fetched).toBe(20);
  });

  it("reads only the item of a bill listed again in the next, overlapping window when it hasn't changed", async () => {
    const db = new FakeBillsDb();
    const first = setup(updatedListing(), { db });
    await syncRecentBills(first.ctx, fresh(null), { save: first.save });
    // Half an hour later the same day: the listing only says "changed on Dec 2", so both are read
    // again, but their items still have the stored updateDate.
    const later = new Date("2026-12-02T12:30:00Z");
    const second = setup(updatedListing(), { db, now: later });
    const { stats } = await syncRecentBills(second.ctx, fresh("2026-12-02T11:00:00.000Z"), { save: second.save });
    expect(stats).toMatchObject({ listed: 2, skipped: 0, unchanged: 2, fetched: 0, requests: 2 });
    expect(second.web.requested.map((r) => r.path).sort()).toEqual(["/bill/119", "/bill/119/hres/9", "/bill/119/s/5"]);
    expect(db.bills.get("119-s-5")!.fetched_at).toEqual(later);
    expect(second.ctx.changedTags.size).toBe(0);
  });

  it("skips a bill already read since the window's end", async () => {
    const db = new FakeBillsDb();
    const first = setup(updatedListing(), { db, now: new Date("2026-12-02T12:30:00Z") });
    await syncRecentBills(first.ctx, fresh(null), { save: first.save });
    const second = setup(updatedListing(), { db });
    const { stats } = await syncRecentBills(second.ctx, fresh("2026-12-02T11:00:00.000Z"), { save: second.save });
    expect(stats).toMatchObject({ listed: 2, skipped: 2, fetched: 0 });
    expect(second.web.requested.map((r) => r.path)).toEqual(["/bill/119"]);
  });

  it("keeps the window when it stops on its budget; the next run reads its listing again from the start, paying only for unread bills", async () => {
    const listing = Array.from({ length: 20 }, (_, i) => listEntry(119, "hr", i + 1, "2026-12-02"));
    const first = setup(listing, { budget: new RequestBudget(30), pageSize: 8 });
    await expect(syncRecentBills(first.ctx, fresh("2026-12-02T11:00:00.000Z"), { save: first.save })).rejects.toBeInstanceOf(RunStoppedError);
    const kept = first.saved.at(-1)!;
    // Page 1 (8 bills, 2 requests each) and its listing fit; page 2 stopped part way.
    expect(kept).toEqual({ watermark: "2026-12-02T11:00:00.000Z", window: windowOf("2026-12-02T10:00:00.000Z", NOW.toISOString(), { offset: 8, newest: "2026-12-02T10:00:00.000Z" }), retry: [] });
    const readFirst = first.db.bills.size;
    expect(readFirst).toBeGreaterThan(8);
    expect(first.ctx.fetchFailures).toEqual([]);

    const later = new Date("2026-12-02T12:30:00Z");
    const second = setup(listing, { db: first.db, now: later, pageSize: 8 });
    const { cursor, stats } = await syncRecentBills(second.ctx, kept, { save: second.save });
    const lists = second.web.requested.filter((r) => r.path === "/bill/119");
    expect(lists.map((r) => r.query.get("offset"))).toEqual(["0", "7", "14"]);
    expect(lists[0]!.query.get("toDateTime")).toBe("2026-12-02T12:00:00Z");
    // Bills read by the first run are skipped without a request.
    expect(stats.skipped).toBe(readFirst);
    expect(stats.fetched).toBe(20 - readFirst);
    expect(first.db.bills.size).toBe(20);
    expect(cursor).toEqual(fresh("2026-12-02T11:00:00.000Z"));
  });

  it("reads every bill of a resumed window when an entry has left the listing between runs (the offsets moved)", async () => {
    // The reviewer's case: window 09:00-12:00, 8 a page, a stop after page 1; then H.R. 3 changes
    // again after 12:00 and leaves the window's listing, so every later entry moves up one place.
    const all = Array.from({ length: 20 }, (_, i) => listEntry(119, "hr", i + 1, "2026-12-02"));
    const first = setup(all, { budget: new RequestBudget(18), pageSize: 8 });
    const start = { ...fresh("2026-12-02T10:00:00.000Z") };
    await expect(syncRecentBills(first.ctx, start, { save: first.save })).rejects.toBeInstanceOf(RunStoppedError);
    const kept = first.saved.at(-1)!;
    expect(kept.window).toMatchObject({ from: "2026-12-02T09:00:00.000Z", offset: 8 });
    expect([...first.db.bills.keys()].sort()).toEqual(Array.from({ length: 8 }, (_, i) => `119-hr-${i + 1}`).sort());

    const without3 = all.filter((e) => e.number !== "3");
    const second = setup(without3, { db: first.db, now: new Date("2026-12-02T12:30:00Z"), pageSize: 8 });
    await syncRecentBills(second.ctx, kept, { save: second.save });
    // H.R. 9 is now 8th in the listing: an offset of 8 would have skipped it.
    for (let n = 1; n <= 20; n++) expect(first.db.bills.has(`119-hr-${n}`), `hr ${n}`).toBe(true);
    expect(second.web.requested.filter((r) => r.path === "/bill/119").map((r) => r.query.get("offset"))).toEqual(["0", "7", "14"]);
  });

  it("reads a listing again from the start when its count changes between its pages in one run", async () => {
    const all = Array.from({ length: 20 }, (_, i) => listEntry(119, "hr", i + 1, "2026-12-02"));
    let entries = all;
    const run = setup([], { pageSize: 8 });
    run.web.routes["/bill/119"] = (q: URLSearchParams) => {
      const offset = Number(q.get("offset"));
      const page = { bills: entries.slice(offset, offset + 8), pagination: { count: entries.length } };
      // After the first page is listed, H.R. 3 leaves the listing.
      if (offset === 0) entries = all.filter((e) => e.number !== "3");
      return page;
    };
    await syncRecentBills(run.ctx, fresh("2026-12-02T11:00:00.000Z"), { save: run.save });
    expect(run.web.requested.filter((r) => r.path === "/bill/119").map((r) => r.query.get("offset"))).toEqual(["0", "7", "0", "7", "14"]);
    for (let n = 1; n <= 20; n++) expect(run.db.bills.has(`119-hr-${n}`), `hr ${n}`).toBe(true);
  });

  it("reads a listing again from the start when an entry leaves and another arrives between its pages (the count stays the same)", async () => {
    // The reviewer's case: after page 1, H.R. 3 leaves the listing and H.R. 21 arrives at its end.
    // The count is still 20, but every entry after H.R. 3 moved up one place.
    const all = Array.from({ length: 20 }, (_, i) => listEntry(119, "hr", i + 1, "2026-12-02"));
    const swapped = [...all.filter((e) => e.number !== "3"), listEntry(119, "hr", 21, "2026-12-02")];
    let entries = all;
    const run = setup([], { pageSize: 8, routes: syntheticBill(119, "hr", 21, "2026-12-02T10:00:00Z") });
    run.web.routes["/bill/119"] = (q: URLSearchParams) => {
      const offset = Number(q.get("offset"));
      const page = { bills: entries.slice(offset, offset + 8), pagination: { count: entries.length } };
      if (offset === 0) entries = swapped;
      return page;
    };
    const { cursor } = await syncRecentBills(run.ctx, fresh("2026-12-02T11:00:00.000Z"), { save: run.save });
    // Page 2 started at 7 found H.R. 9 where H.R. 8 was, so the listing was read again from 0.
    expect(run.web.requested.filter((r) => r.path === "/bill/119").map((r) => r.query.get("offset"))).toEqual(["0", "7", "0", "7", "14"]);
    expect(run.db.bills.has("119-hr-9")).toBe(true);
    for (let n = 1; n <= 21; n++) expect(run.db.bills.has(`119-hr-${n}`), `hr ${n}`).toBe(true);
    expect(cursor.window).toBeNull();
  });

  it("stops cleanly, keeping its window, when a listing moves again after it was read again", async () => {
    const all = Array.from({ length: 20 }, (_, i) => listEntry(119, "hr", i + 1, "2026-12-02"));
    let entries = all;
    let firstPages = 0;
    const run = setup([], { pageSize: 8 });
    run.web.routes["/bill/119"] = (q: URLSearchParams) => {
      const offset = Number(q.get("offset"));
      const page = { bills: entries.slice(offset, offset + 8), pagination: { count: entries.length } };
      // Each time the first page is listed, the listing's earliest remaining entry leaves it.
      if (offset === 0) entries = entries.slice(1).concat(listEntry(119, "hr", 100 + ++firstPages, "2026-12-02"));
      return page;
    };
    const stop = await syncRecentBills(run.ctx, fresh("2026-12-02T11:00:00.000Z"), { save: run.save }).catch((e: unknown) => e);
    expect(stop).toBeInstanceOf(RunStoppedError);
    expect((stop as RunStoppedError).reason).toBe("time_limit");
    expect(run.web.requested.filter((r) => r.path === "/bill/119").map((r) => r.query.get("offset"))).toEqual(["0", "7", "0", "7"]);
    const kept = run.saved.at(-1)!;
    expect(kept.watermark).toBe("2026-12-02T11:00:00.000Z");
    expect(kept.window).toMatchObject({ from: "2026-12-02T10:00:00.000Z", congressIndex: 0 });
    expect(run.ctx.fetchFailures).toEqual([]);
  });

  it("stops itself at the bill step's time limit, keeping its window and page", async () => {
    const listing = Array.from({ length: 20 }, (_, i) => listEntry(119, "hr", i + 1, "2026-12-02"));
    let clock = NOW.getTime();
    const run = setup(listing, { now: () => new Date(clock), pageSize: 8 });
    const route = run.web.routes["/bill/119"] as (q: URLSearchParams) => unknown;
    run.web.routes["/bill/119"] = (q: URLSearchParams) => {
      // The second page is listed 16 minutes in: none of its bills is started.
      if (q.get("offset") === "7") clock += BILL_STEP_MS + 60_000;
      return route(q);
    };
    const stop = await syncRecentBills(run.ctx, fresh("2026-12-02T11:00:00.000Z"), { save: run.save }).catch((e: unknown) => e);
    expect(stop).toBeInstanceOf(RunStoppedError);
    expect((stop as RunStoppedError).reason).toBe("time_limit");
    expect(run.db.bills.size).toBe(8);
    expect(run.saved.at(-1)!.window).toMatchObject({ congressIndex: 0, offset: 8 });
  });

  it("lists the 120th as well from January 3, 2027", async () => {
    const jan4 = new Date("2027-01-04T12:00:00Z");
    const run = setup([listEntry(119, "hr", 1, "2027-01-04")], { now: jan4, listing120: [] });
    const { cursor } = await syncRecentBills(run.ctx, fresh("2027-01-04T11:00:00.000Z"), { save: run.save });
    expect(run.web.requested.filter((r) => /^\/bill\/\d+$/.test(r.path)).map((r) => r.path)).toEqual(["/bill/119", "/bill/120"]);
    expect(run.saved[0]!.window!.congresses).toEqual([119, 120]);
    expect(cursor.window).toBeNull();
  });
});

describe("failed bills in the 30-minute sync", () => {
  const listing = [listEntry(119, "hr", 1, "2026-12-02"), listEntry(119, "hr", 2, "2026-12-02")];

  it("lists a failed bill (the run ends partial), keeps it for retry, and still finishes the window", async () => {
    const run = setup(listing, { routes: { "/bill/119/hr/1": serverError } });
    const { cursor } = await syncRecentBills(run.ctx, fresh("2026-12-02T11:00:00.000Z"), { save: run.save });
    expect(run.ctx.fetchFailures).toEqual(["bill 119-hr-1"]);
    expect(cursor).toEqual({ watermark: "2026-12-02T11:00:00.000Z", window: null, retry: [{ id: "119-hr-1", tries: 1 }] });
    expect(run.db.bills.has("119-hr-2")).toBe(true);
    expect(run.ctx.summary.bills).toMatchObject({ failed: 1, retry: 1 });
  });

  it("reads it again, whole, at the start of the next runs until it works", async () => {
    const db = new FakeBillsDb();
    const later = new Date("2026-12-02T12:30:00Z");
    // Still failing: tried again first, even though the next window doesn't list it.
    const second = setup([], { db, now: later, routes: { "/bill/119/hr/1": serverError } });
    const failing = await syncRecentBills(second.ctx, { ...fresh("2026-12-02T11:00:00.000Z"), retry: [{ id: "119-hr-1", tries: 1 }] }, { save: second.save });
    expect(second.web.requested[0]!.path).toBe("/bill/119/hr/1");
    expect(second.ctx.fetchFailures).toEqual(["bill 119-hr-1"]);
    expect(failing.cursor.retry).toEqual([{ id: "119-hr-1", tries: 2 }]);

    // Working again: stored, and off the list.
    const third = setup([], { db, now: new Date("2026-12-02T13:00:00Z") });
    const ok = await syncRecentBills(third.ctx, failing.cursor, { save: third.save });
    expect(third.ctx.fetchFailures).toEqual([]);
    expect(ok.cursor.retry).toEqual([]);
    expect(db.bills.has("119-hr-1")).toBe(true);
    expect(third.ctx.changedTags.has("bill:119-hr-1")).toBe(true);
  });

  it("gives a bill up after its last try, and says so", async () => {
    const run = setup([], { routes: { "/bill/119/hr/1": serverError } });
    const { cursor } = await syncRecentBills(run.ctx, { ...fresh("2026-12-02T11:00:00.000Z"), retry: [{ id: "119-hr-1", tries: MAX_BILL_TRIES - 1 }] }, { save: run.save });
    expect(cursor.retry).toEqual([]);
    expect(run.ctx.fetchFailures).toEqual([`bill 119-hr-1 (given up after ${MAX_BILL_TRIES} tries)`]);
    expect(run.ctx.summary.bills).toMatchObject({ gaveUp: ["119-hr-1"] });
  });

  it("gives up a failed bill that doesn't fit in the retry list, and says so", async () => {
    const run = setup(listing, { routes: { "/bill/119/hr/1": serverError, "/bill/119/hr/2": serverError } });
    const { cursor } = await syncRecentBills(run.ctx, fresh("2026-12-02T11:00:00.000Z"), { save: run.save, maxRetryKept: 1 });
    expect(cursor.retry).toEqual([{ id: "119-hr-1", tries: 1 }]);
    expect(run.ctx.fetchFailures).toEqual(["bill 119-hr-1", "bill 119-hr-2 (given up: retry list full)"]);
    expect(run.ctx.summary.bills).toMatchObject({ gaveUp: ["119-hr-2"] });
  });

  it("keeps the retry list when a run stops before reaching it", async () => {
    const run = setup(listing, { budget: new RequestBudget(0), routes: { "/bill/119/hr/1": serverError } });
    const retry = [{ id: "119-hr-1", tries: 3 }];
    await expect(syncRecentBills(run.ctx, { ...fresh("2026-12-02T11:00:00.000Z"), retry }, { save: run.save })).rejects.toBeInstanceOf(RunStoppedError);
    expect(run.saved.at(-1)!.retry).toEqual(retry);
    expect(run.ctx.fetchFailures).toEqual([]);
  });
});
