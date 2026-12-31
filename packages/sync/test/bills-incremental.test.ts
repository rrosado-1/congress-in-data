/**
 * Bills in the 30-minute sync: the window from the watermark, listed per Congress, the watermark
 * moving only when a window is finished, listings read in time slices that fit on a page (their
 * order changes between pages), a stopped run keeping its window and slice, failed bills retried
 * on later runs, and the step's time limit.
 */
import { describe, expect, it } from "vitest";
import { RequestBudget, RunStoppedError } from "../src/budget.js";
import {
  BILL_STEP_MS,
  MAX_BILL_TRIES,
  MIN_SLICE_MS,
  WATERMARK_OVERLAP_MS,
  apiDateTime,
  billCongresses,
  nextWindow,
  readIncrementalCursor,
  syncRecentBills,
  type IncrementalBillCursor,
} from "../src/bills/incremental.js";
import { FakeBillsDb, FakeCongressGov, billContext, billFixture, fixtureBillRoutes, listEntry, syntheticBill, timedListing } from "./fake-bills.js";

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
  from, to, congresses: [119], congressIndex: 0, readTo: null, newest: null, ...more,
});
const serverError = () => new Response("busy", { status: 500 });

describe("the window", () => {
  it("starts an hour before the watermark and ends now; the first run looks back an hour", () => {
    expect(nextWindow(fresh("2026-12-02T11:00:00.000Z"), NOW)).toEqual(windowOf("2026-12-02T10:00:00.000Z", NOW.toISOString()));
    expect(nextWindow(fresh(null), NOW)).toEqual(windowOf(new Date(NOW.getTime() - WATERMARK_OVERLAP_MS).toISOString(), NOW.toISOString()));
    // An unfinished window goes on where it stopped.
    const unfinished = windowOf("2026-12-02T08:00:00.000Z", "2026-12-02T11:30:00.000Z", { congresses: [119, 120], congressIndex: 1, readTo: "2026-12-02T09:10:00.000Z", newest: "2026-12-02T09:00:00.000Z" });
    expect(nextWindow({ watermark: "2026-12-02T09:00:00.000Z", window: unfinished }, NOW)).toEqual(unfinished);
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
    expect(old.window).toEqual({ from: "2026-12-02T10:00:00Z", to: "2026-12-02T11:30:00Z", congresses: [], congressIndex: 0, readTo: null, newest: null });
    expect(nextWindow(old, NOW)).toEqual(windowOf("2026-12-02T10:00:00Z", "2026-12-02T11:30:00Z"));
    const placed = { from: "2026-12-02T10:00:00Z", to: "2026-12-02T11:30:00Z", congresses: [119, 120], congressIndex: 1, readTo: "2026-12-02T10:04:00Z", newest: "2026-12-02T10:05:00Z" };
    expect(readIncrementalCursor({ bills: { watermark: null, window: placed, retry: [] } }).window).toEqual(placed);
    // The window left unfinished from Dec 22, 2026, saved with a page offset: read from its start.
    const stuck = { from: "2026-12-17T18:39:27.000Z", to: "2026-12-22T08:26:33.515Z", newest: "2026-12-22T07:53:30.000Z", offset: 250, congresses: [119], congressIndex: 0 };
    expect(readIncrementalCursor({ bills: { watermark: "2026-12-17T19:39:27.000Z", window: stuck, retry: [] } }).window).toEqual({
      from: stuck.from, to: stuck.to, newest: stuck.newest, congresses: [119], congressIndex: 0, readTo: null,
    });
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
    // Saved again when the listing starts, and after it.
    expect(run.saved[1]!.window).toMatchObject({ congressIndex: 0, readTo: "2026-12-02T10:00:00.000Z" });
    expect(run.saved[2]!.window).toMatchObject({ congressIndex: 1, readTo: null, newest: "2026-10-22T21:23:22.000Z" });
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

  /** H.R. 1 to n, a minute apart from 11:00 (or at the times given). */
  const timed = (n: number, at: (i: number) => string = (i) => new Date(Date.UTC(2026, 11, 2, 11, i)).toISOString()) =>
    Array.from({ length: n }, (_, i) => ({ entry: listEntry(119, "hr", i + 1, "2026-12-02"), at: at(i) }));
  /**
   * Pages of 8 from a listing whose order differs by offset, as Congress.gov's does: the second
   * page repeats bills of the first and leaves others out, the same way every time it's asked.
   */
  const unstable = (matching: Record<string, unknown>[], q: URLSearchParams) => {
    const offset = Number(q.get("offset"));
    return (offset === 0 ? matching : [...matching].reverse()).slice(offset, offset + 8);
  };
  const lists = (run: ReturnType<typeof setup>, path = "/bill/119") => run.web.requested.filter((r) => r.path === path).map((r) => r.query);

  it("reads a window with more bills than a page in time slices, never by offset, though the order changes between pages", async () => {
    const run = setup([], { routes: { "/bill/119": timedListing(() => timed(20), unstable) } });
    const { cursor, stats } = await syncRecentBills(run.ctx, fresh("2026-12-02T11:00:00.000Z"), { save: run.save, pageSize: 8 });
    for (let n = 1; n <= 20; n++) expect(run.db.bills.has(`119-hr-${n}`), `hr ${n}`).toBe(true);
    expect(cursor.window).toBeNull();
    expect(lists(run).every((q) => q.get("offset") === "0")).toBe(true);
    expect(lists(run).length).toBeLessThan(15);
    expect(stats.fetched).toBe(20);
    expect(run.ctx.fetchFailures).toEqual([]);
  });

  it("covers the window without a gap: each slice starts before the last one's end", async () => {
    const run = setup([], { routes: { "/bill/119": timedListing(() => timed(20), unstable) } });
    await syncRecentBills(run.ctx, fresh("2026-12-02T11:00:00.000Z"), { save: run.save, pageSize: 8 });
    // The slices read are those whose answer fit on the page.
    const read = lists(run)
      .map((q) => ({ from: q.get("fromDateTime")!, to: q.get("toDateTime")! }))
      .filter(({ from, to }) => timed(20).filter((e) => Date.parse(e.at) >= Date.parse(from) && Date.parse(e.at) <= Date.parse(to)).length <= 8);
    expect(read[0]!.from).toBe("2026-12-02T10:00:00Z");
    for (let i = 1; i < read.length; i++) expect(Date.parse(read[i]!.from)).toBeLessThan(Date.parse(read[i - 1]!.to));
    expect(read[read.length - 1]!.to).toBe("2026-12-02T12:00:00Z");
  });

  it("finishes the window left unfinished since Dec 22, skipping what earlier runs read", async () => {
    const at = (i: number) => new Date(Date.UTC(2026, 11, 18, 0) + i * 4 * 3600_000).toISOString();
    const saved = readIncrementalCursor({
      bills: {
        watermark: "2026-12-17T19:39:27.000Z", retry: [],
        window: { from: "2026-12-17T18:39:27.000Z", to: "2026-12-22T08:26:33.515Z", newest: "2026-12-22T07:53:30.000Z", offset: 250, congresses: [119], congressIndex: 0 },
      },
    });
    const run = setup([], { now: new Date("2026-12-31T19:00:00Z"), routes: { "/bill/119": timedListing(() => timed(20, at), unstable) } });
    const { cursor } = await syncRecentBills(run.ctx, saved, { save: run.save, pageSize: 8 });
    expect(run.db.bills.size).toBe(20);
    expect(cursor).toEqual(fresh("2026-12-22T07:53:30.000Z"));
    // The next window goes on from there to now.
    expect(nextWindow(cursor, new Date("2026-12-31T19:30:00Z"))).toMatchObject({ from: "2026-12-22T06:53:30.000Z", to: "2026-12-31T19:30:00.000Z", readTo: null });
  });

  it("reads a second that holds more bills than a page by offset, until every bill was seen", async () => {
    let calls = 0;
    // The order changes with every request, so later rounds see what the first missed.
    const shuffled = (matching: Record<string, unknown>[], q: URLSearchParams) => {
      const by = matching.length ? (3 * calls++) % matching.length : 0;
      const offset = Number(q.get("offset"));
      return [...matching.slice(by), ...matching.slice(0, by)].slice(offset, offset + 8);
    };
    const run = setup([], { routes: { "/bill/119": timedListing(() => timed(12, () => "2026-12-02T11:20:00Z"), shuffled) } });
    const { cursor } = await syncRecentBills(run.ctx, fresh("2026-12-02T11:00:00.000Z"), { save: run.save, pageSize: 8 });
    expect(run.db.bills.size).toBe(12);
    expect(cursor.window).toBeNull();
    expect(run.ctx.fetchFailures).toEqual([]);
  });

  it("goes on past a second whose bills it can't all list, and says how many are missing", async () => {
    const entries = [...timed(18, () => "2026-12-02T11:20:00Z"), { entry: listEntry(119, "hr", 19, "2026-12-02"), at: "2026-12-02T11:50:00Z" }];
    // Every page of the crowded second is the same 8 bills.
    const run = setup([], { routes: { "/bill/119": timedListing(() => entries, (matching) => matching.slice(0, 8)) } });
    const { cursor } = await syncRecentBills(run.ctx, fresh("2026-12-02T11:00:00.000Z"), { save: run.save, pageSize: 8 });
    expect(cursor.window).toBeNull();
    expect(run.db.bills.has("119-hr-19")).toBe(true);
    expect(run.ctx.fetchFailures.length).toBeGreaterThan(0);
    for (const f of run.ctx.fetchFailures) expect(f).toMatch(/^10 of 18 bills listed for Congress 119 at 2026-12-02T11:(19:5\d|20:00)Z$/);
    const narrowest = Math.min(...lists(run).map((q) => Date.parse(q.get("toDateTime")!) - Date.parse(q.get("fromDateTime")!)));
    expect(narrowest).toBe(MIN_SLICE_MS);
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

  it("keeps the window when it stops on its budget; the next run goes on from the last finished slice, paying only for unread bills", async () => {
    const route = timedListing(() => timed(20), unstable);
    const first = setup([], { budget: new RequestBudget(30), routes: { "/bill/119": route } });
    await expect(syncRecentBills(first.ctx, fresh("2026-12-02T11:00:00.000Z"), { save: first.save, pageSize: 8 })).rejects.toBeInstanceOf(RunStoppedError);
    const kept = first.saved.at(-1)!;
    expect(kept.watermark).toBe("2026-12-02T11:00:00.000Z");
    expect(kept.window).toMatchObject({ from: "2026-12-02T10:00:00.000Z", to: NOW.toISOString(), congressIndex: 0 });
    expect(Date.parse(kept.window!.readTo!)).toBeGreaterThan(Date.parse("2026-12-02T11:00:00Z"));
    const readFirst = first.db.bills.size;
    expect(readFirst).toBeGreaterThan(0);
    expect(readFirst).toBeLessThan(20);
    expect(first.ctx.fetchFailures).toEqual([]);

    const second = setup([], { db: first.db, now: new Date("2026-12-02T12:30:00Z"), routes: { "/bill/119": route } });
    const { cursor, stats } = await syncRecentBills(second.ctx, kept, { save: second.save, pageSize: 8 });
    expect(Date.parse(lists(second)[0]!.get("fromDateTime")!)).toBe(Date.parse(kept.window!.readTo!));
    expect(lists(second)[0]!.get("toDateTime")).toBe("2026-12-02T12:00:00Z");
    // Bills read by the first run are skipped without a request.
    expect(stats.fetched).toBe(20 - readFirst);
    expect(first.db.bills.size).toBe(20);
    expect(cursor.window).toBeNull();
  });

  it("reads every bill of a window when others change again and leave its listing meanwhile", async () => {
    // Each time the listing is asked for, its earliest remaining bill changes again, after the window's end.
    let entries = timed(20);
    const listing = timedListing(() => entries, unstable);
    const left = new Set<string>();
    const run = setup([], {
      routes: {
        "/bill/119": (q: URLSearchParams) => {
          const page = listing(q);
          left.add(String(entries[0]!.entry.number));
          entries = entries.slice(1);
          return page;
        },
      },
    });
    const { cursor } = await syncRecentBills(run.ctx, fresh("2026-12-02T11:00:00.000Z"), { save: run.save, pageSize: 8 });
    expect(cursor.window).toBeNull();
    // Bills that left are the next window's; every other one was read.
    for (let n = 1; n <= 20; n++) if (!left.has(String(n))) expect(run.db.bills.has(`119-hr-${n}`), `hr ${n}`).toBe(true);
    expect(left.size).toBeLessThan(20);
  });

  it("stops itself at the bill step's time limit, keeping its window and slice", async () => {
    let clock = NOW.getTime();
    const route = timedListing(() => timed(20), unstable);
    let db: FakeBillsDb;
    const run = setup([], {
      now: () => new Date(clock),
      routes: {
        "/bill/119": (q: URLSearchParams) => {
          // The first listing after a finished slice comes 16 minutes in: none of its bills is started.
          if (db.bills.size > 0) clock += BILL_STEP_MS + 60_000;
          return route(q);
        },
      },
    });
    db = run.db;
    const stop = await syncRecentBills(run.ctx, fresh("2026-12-02T11:00:00.000Z"), { save: run.save, pageSize: 8 }).catch((e: unknown) => e);
    expect(stop).toBeInstanceOf(RunStoppedError);
    expect((stop as RunStoppedError).reason).toBe("time_limit");
    expect(run.db.bills.size).toBeGreaterThan(0);
    expect(run.db.bills.size).toBeLessThanOrEqual(8);
    expect(run.saved.at(-1)!.window).toMatchObject({ congressIndex: 0 });
    expect(Date.parse(run.saved.at(-1)!.window!.readTo!)).toBeGreaterThan(Date.parse("2026-12-02T10:00:00Z"));
  });

  it("lists the 120th as well from January 3, 2027", async () => {
    const jan4 = new Date("2027-01-04T12:00:00Z");
    const run = setup([listEntry(119, "hr", 1, "2027-01-04")], { now: jan4, listing120: [] });
    const { cursor } = await syncRecentBills(run.ctx, fresh("2027-01-04T11:00:00.000Z"), { save: run.save });
    expect(run.web.requested.filter((r) => /^\/bill\/\d+$/.test(r.path)).map((r) => r.path)).toEqual(["/bill/119", "/bill/120"]);
    expect(run.saved[0]!.window!.congresses).toEqual([119, 120]);
    expect(cursor.window).toBeNull();
  });

  it("reads all of the 120th's first bills on opening day, more than a page of them", async () => {
    const routes: Record<string, unknown> = {};
    const first = Array.from({ length: 30 }, (_, i) => {
      const at = new Date(Date.UTC(2027, 0, 3, 17, i)).toISOString();
      Object.assign(routes, syntheticBill(120, "hr", i + 1, at));
      return { entry: listEntry(120, "hr", i + 1, "2027-01-03"), at };
    });
    routes["/bill/120"] = timedListing(() => first, unstable);
    const run = setup([], { now: new Date("2027-01-03T18:07:00Z"), routes });
    const { cursor } = await syncRecentBills(run.ctx, fresh("2027-01-03T17:00:00.000Z"), { save: run.save, pageSize: 8 });
    expect([...run.db.bills.values()].filter((b) => b.congress === 120)).toHaveLength(30);
    expect(cursor.window).toBeNull();
  });

  it("isn't held up while Congress.gov doesn't list the 120th yet (404), then reads its bills from January 3", async () => {
    const notYet = () => new Response("Not Found", { status: 404 });
    const day3 = setup([listEntry(119, "hr", 1, "2027-01-03")], { now: new Date("2027-01-03T12:00:00Z"), routes: { "/bill/120": notYet } });
    const waiting = await syncRecentBills(day3.ctx, fresh("2027-01-03T11:00:00.000Z"), { save: day3.save });
    expect(waiting.cursor.window).toBeNull();
    expect(day3.ctx.fetchFailures).toEqual([]);

    // Listed on January 6: the bill dated January 4 is before the window, and still read.
    const late = { "/bill/120": timedListing(() => [{ entry: listEntry(120, "hr", 1, "2027-01-04"), at: "2027-01-04T15:00:00Z" }]) };
    const day6 = setup([], { db: day3.db, now: new Date("2027-01-06T12:00:00Z"), routes: { ...syntheticBill(120, "hr", 1, "2027-01-04T15:00:00Z"), ...late } });
    await syncRecentBills(day6.ctx, fresh("2027-01-06T11:00:00.000Z"), { save: day6.save });
    expect(lists(day6, "/bill/120")[0]!.get("fromDateTime")).toBe("2027-01-03T00:00:00Z");
    expect(day6.db.bills.has("120-hr-1")).toBe(true);

    // Once it has bills, its listing starts at the window like the 119th's.
    const day7 = setup([], { db: day3.db, now: new Date("2027-01-07T12:00:00Z"), routes: late });
    await syncRecentBills(day7.ctx, fresh("2027-01-07T11:00:00.000Z"), { save: day7.save });
    expect(lists(day7, "/bill/120")[0]!.get("fromDateTime")).toBe("2027-01-07T10:00:00Z");
  });

  it("keeps the window when the 120th's listing answers 404 after some of its bills are stored", async () => {
    const routes: Record<string, unknown> = {};
    const first = Array.from({ length: 30 }, (_, i) => {
      const at = new Date(Date.UTC(2027, 0, 3, 17, i)).toISOString();
      Object.assign(routes, syntheticBill(120, "hr", i + 1, at));
      return { entry: listEntry(120, "hr", i + 1, "2027-01-03"), at };
    });
    const listing = timedListing(() => first, unstable);
    let db: FakeBillsDb;
    // 404 for good once the first slice is stored.
    routes["/bill/120"] = (q: URLSearchParams) => (db.bills.size > 0 ? new Response("Not Found", { status: 404 }) : listing(q));
    const run = setup([], { now: new Date("2027-01-03T18:07:00Z"), routes });
    db = run.db;
    await expect(syncRecentBills(run.ctx, fresh("2027-01-03T17:00:00.000Z"), { save: run.save, pageSize: 8 })).rejects.toThrow("HTTP 404");
    const kept = run.saved.at(-1)!;
    expect(kept.window).toMatchObject({ congressIndex: 1 });

    const next = setup([], { db, now: new Date("2027-01-03T18:37:00Z"), routes: { ...routes, "/bill/120": listing } });
    await syncRecentBills(next.ctx, kept, { save: next.save, pageSize: 8 });
    expect(db.bills.size).toBe(30);
  });

  it("keeps the window on a 404 after the 120th's first bills were listed but failed", async () => {
    const first = Array.from({ length: 30 }, (_, i) => ({ entry: listEntry(120, "hr", i + 1, "2027-01-03"), at: new Date(Date.UTC(2027, 0, 3, 17, i)).toISOString() }));
    const listing = timedListing(() => first, unstable);
    let asked = false;
    const routes: Record<string, unknown> = {
      // Its bills' own pages aren't there yet either (404), so every one read goes to the retry list.
      "/bill/120": (q: URLSearchParams) => {
        const page = listing(q) as { bills: unknown[]; pagination: { count: number } };
        if (asked) return new Response("Not Found", { status: 404 });
        asked = page.bills.length > 0 && page.bills.length === page.pagination.count;
        return page;
      },
    };
    const run = setup([], { now: new Date("2027-01-03T18:07:00Z"), routes });
    await expect(syncRecentBills(run.ctx, fresh("2027-01-03T17:00:00.000Z"), { save: run.save, pageSize: 8 })).rejects.toThrow("HTTP 404");
    expect(run.db.bills.size).toBe(0);
    expect(run.saved.at(-1)!.retry.length).toBeGreaterThan(0);
    expect(run.saved.at(-1)!.window).not.toBeNull();
  });

  it("takes a short page as whole when the count is higher than what Congress.gov lists", async () => {
    const counting = (extra: number): Record<string, unknown> => {
      const listing = timedListing(() => timed(20), undefined);
      return { "/bill/119": (q: URLSearchParams) => {
        const page = listing(q) as { bills: unknown[]; pagination: { count: number } };
        return { ...page, pagination: { count: page.pagination.count + extra } };
      } };
    };
    const run = setup([], { routes: counting(1) });
    const { cursor } = await syncRecentBills(run.ctx, fresh("2026-12-02T11:00:00.000Z"), { save: run.save });
    expect(lists(run).map((q) => q.get("offset"))).toEqual(["0", "20"]);
    expect(run.db.bills.size).toBe(20);
    expect(cursor.window).toBeNull();
    expect(run.ctx.fetchFailures).toEqual([]);
    expect(run.ctx.summary.bills).toMatchObject({ shortListings: 1 });
  });

  it("splits a short page after all when asking for the rest shows more bills (pages smaller than 250)", async () => {
    const run = setup([], { routes: { "/bill/119": timedListing(() => timed(20), unstable) } });
    await syncRecentBills(run.ctx, fresh("2026-12-02T11:00:00.000Z"), { save: run.save });
    expect(run.db.bills.size).toBe(20);
  });

  it("doesn't take a missing listing of the 119th for an empty one", async () => {
    const run = setup([], { routes: { "/bill/119": () => new Response("Not Found", { status: 404 }) } });
    await expect(syncRecentBills(run.ctx, fresh("2026-12-02T11:00:00.000Z"), { save: run.save })).rejects.toThrow("HTTP 404");
    expect(run.saved.at(-1)!.window).not.toBeNull();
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
