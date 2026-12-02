import { describe, expect, it } from "vitest";
import { BudgetExhaustedError, RequestBudget, RunStoppedError, type RequestLedger } from "../src/budget.js";
import { RunGuard, guardLimits, positiveLimit } from "../src/guard.js";
import { JOB_QUOTAS, requestLimit } from "../src/ledger.js";

const HOUR = 3_600_000;

/** In-memory stand-in for take_api_requests(): same caps, same per-UTC-hour rows. */
class FakeLedger implements RequestLedger {
  readonly rows = new Map<string, number>();
  calls = 0;
  constructor(private readonly now: () => number) {}

  async take(job: string, n: number, jobCap: number, totalCap: number): Promise<number> {
    this.calls += 1;
    const hour = Math.floor(this.now() / HOUR);
    const key = (j: string) => `${hour}:${j}`;
    let total = 0;
    for (const [k, used] of this.rows) if (k.startsWith(`${hour}:`)) total += used;
    const mine = this.rows.get(key(job)) ?? 0;
    const granted = Math.max(0, Math.min(n, jobCap - mine, totalCap - total));
    if (granted > 0) this.rows.set(key(job), mine + granted);
    return granted;
  }

  used(job: string, at: number): number {
    return this.rows.get(`${Math.floor(at / HOUR)}:${job}`) ?? 0;
  }
}

/** A clock that only moves when the budget sleeps. */
function clock(start = Date.UTC(2026, 11, 3, 10, 0, 0)) {
  let t = start;
  const sleeps: number[] = [];
  return {
    now: () => t,
    sleep: async (ms: number) => {
      sleeps.push(ms);
      t += ms;
    },
    advance: (ms: number) => void (t += ms),
    sleeps,
  };
}

async function spend(budget: RequestBudget, n: number): Promise<number> {
  let taken = 0;
  for (let i = 0; i < n; i++) {
    try {
      await budget.take();
      taken += 1;
    } catch (error) {
      if (error instanceof BudgetExhaustedError) return taken;
      throw error;
    }
  }
  return taken;
}

describe("RequestBudget with the shared ledger", () => {
  it("takes requests in chunks, one ledger round trip per chunk", async () => {
    const c = clock();
    const ledger = new FakeLedger(c.now);
    const budget = new RequestBudget(1_000, { ledger, job: "backfill", hourlyCap: 3_500, whenHourSpent: "stop", chunk: 25, now: c.now, sleep: c.sleep });
    expect(await spend(budget, 100)).toBe(100);
    expect(ledger.calls).toBe(4);
    expect(budget.ledgerRoundTrips).toBe(4);
    expect(ledger.used("backfill", c.now())).toBe(100);
  });

  it("never asks the ledger for more than the run has left", async () => {
    const c = clock();
    const ledger = new FakeLedger(c.now);
    const budget = new RequestBudget(30, { ledger, job: "incremental", hourlyCap: 1_400, whenHourSpent: "stop", chunk: 25, now: c.now });
    expect(await spend(budget, 100)).toBe(30);
    expect(ledger.used("incremental", c.now())).toBe(30);
    await expect(budget.take()).rejects.toMatchObject({ reason: "request_budget" });
  });

  it("stops the incremental sync when its hourly share is spent", async () => {
    const c = clock();
    const ledger = new FakeLedger(c.now);
    const first = new RequestBudget(700, { ledger, job: "incremental", hourlyCap: 1_000, whenHourSpent: "stop", now: c.now });
    expect(await spend(first, 700)).toBe(700);
    const second = new RequestBudget(700, { ledger, job: "incremental", hourlyCap: 1_000, whenHourSpent: "stop", now: c.now });
    expect(await spend(second, 700)).toBe(300);
    const error = await second.take().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(BudgetExhaustedError);
    expect(error).toMatchObject({ reason: "hourly_quota" });
    expect(c.sleeps).toEqual([]);
  });

  it("lets the backfill wait for the next hour when it has time left", async () => {
    const c = clock(Date.UTC(2026, 11, 3, 10, 50, 0));
    const ledger = new FakeLedger(c.now);
    const budget = new RequestBudget(10_000, {
      ledger,
      job: "backfill",
      hourlyCap: 100,
      whenHourSpent: "wait",
      deadline: c.now() + 5 * HOUR,
      now: c.now,
      sleep: c.sleep,
    });
    expect(await spend(budget, 150)).toBe(150);
    expect(c.sleeps).toHaveLength(1);
    // Slept to just past 11:00 UTC, then took the rest from the new hour.
    expect(new Date(c.now()).toISOString()).toBe("2026-12-03T11:00:05.000Z");
    expect(ledger.used("backfill", Date.UTC(2026, 11, 3, 10, 59))).toBe(100);
    expect(ledger.used("backfill", c.now())).toBe(50);
  });

  it("stops the backfill instead of waiting past its deadline", async () => {
    const c = clock(Date.UTC(2026, 11, 3, 10, 50, 0));
    const ledger = new FakeLedger(c.now);
    const budget = new RequestBudget(10_000, {
      ledger,
      job: "backfill",
      hourlyCap: 100,
      whenHourSpent: "wait",
      deadline: c.now() + 5 * 60_000,
      now: c.now,
      sleep: c.sleep,
    });
    expect(await spend(budget, 150)).toBe(100);
    await expect(budget.take()).rejects.toMatchObject({ reason: "hourly_quota" });
    expect(c.sleeps).toEqual([]);
  });

  // The fake ledger grants atomically, so this checks the caps, not a race. Atomicity under
  // concurrent clients is tested against Postgres by supabase/tests/api_requests_concurrency.sh.
  it("holds two jobs on one ledger to their own shares and to the total", async () => {
    const c = clock();
    const ledger = new FakeLedger(c.now);
    const backfill = new RequestBudget(10_000, { ledger, job: "backfill", hourlyCap: 3_500, totalCap: 4_000, whenHourSpent: "stop", now: c.now });
    const incremental = new RequestBudget(10_000, { ledger, job: "incremental", hourlyCap: 1_400, totalCap: 4_000, whenHourSpent: "stop", now: c.now });
    const results = await Promise.all([spend(backfill, 5_000), spend(incremental, 5_000)]);
    expect(results[0]).toBeLessThanOrEqual(3_500);
    expect(results[1]).toBeLessThanOrEqual(1_400);
    expect(results[0] + results[1]).toBe(4_000);
  });

  it("stops at the deadline even after a wait that ended just short of it", async () => {
    const c = clock(Date.UTC(2026, 11, 3, 10, 50, 0));
    const ledger = new FakeLedger(c.now);
    // The wait ends at 11:00:05; the deadline is a minute later.
    const deadline = Date.UTC(2026, 11, 3, 11, 1, 5);
    const budget = new RequestBudget(10_000, { ledger, job: "backfill", hourlyCap: 100, whenHourSpent: "wait", deadline, now: c.now, sleep: c.sleep });
    expect(await spend(budget, 110)).toBe(110);
    expect(c.sleeps).toHaveLength(1);
    expect(c.now()).toBeLessThan(deadline);
    await budget.take(); // still inside the run's time, from the pool granted after the wait
    c.advance(60_000);
    const error = await budget.take().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RunStoppedError);
    expect(error).toMatchObject({ reason: "time_limit" });
    expect(budget.requestsUsed).toBe(111);
  });

  it("shares one chunk between concurrent callers", async () => {
    const c = clock();
    const ledger = new FakeLedger(c.now);
    const budget = new RequestBudget(1_000, { ledger, job: "backfill", hourlyCap: 3_500, whenHourSpent: "stop", chunk: 25, now: c.now });
    await Promise.all(Array.from({ length: 50 }, () => budget.take()));
    expect(budget.requestsUsed).toBe(50);
    expect(ledger.calls).toBe(2);
  });

  it("drops a grant left over from the previous hour", async () => {
    const c = clock(Date.UTC(2026, 11, 3, 10, 59, 0));
    const ledger = new FakeLedger(c.now);
    const budget = new RequestBudget(1_000, { ledger, job: "backfill", hourlyCap: 3_500, whenHourSpent: "stop", chunk: 25, now: c.now });
    await budget.take();
    c.advance(2 * 60_000);
    await budget.take();
    expect(ledger.calls).toBe(2);
    expect(ledger.used("backfill", c.now())).toBe(25);
  });
});

describe("job quotas", () => {
  it("add up to the key's 5,000 an hour", () => {
    const { backfill, incremental, nightly } = JOB_QUOTAS;
    expect(backfill.hourlyCap + incremental.hourlyCap + nightly.hourlyCap).toBe(5_000);
    expect(incremental.runLimit).toBe(700);
    expect(backfill.whenHourSpent).toBe("wait");
    expect(incremental.whenHourSpent).toBe("stop");
    expect(nightly.whenHourSpent).toBe("stop");
  });

  it("takes SYNC_REQUEST_BUDGET as the per-run ceiling when set", () => {
    expect(requestLimit("incremental", {})).toBe(700);
    expect(requestLimit("backfill", { SYNC_REQUEST_BUDGET: "" })).toBe(21_000);
    expect(requestLimit("backfill", { SYNC_REQUEST_BUDGET: "4500" })).toBe(4_500);
    expect(requestLimit("nightly", { SYNC_REQUEST_BUDGET: "abc" })).toBe(100);
    expect(requestLimit("check", {})).toBe(10);
  });
});

describe("RunGuard", () => {
  const MB = 1024 * 1024;

  it("stops at the size limit", async () => {
    let size = 400 * MB;
    const guard = new RunGuard({ sizeBytes: async () => size, sizeLimitBytes: 430 * MB });
    await guard.checkpoint();
    expect(guard.lastSizeBytes).toBe(400 * MB);
    size = 430 * MB;
    await expect(guard.checkpoint()).rejects.toMatchObject({ reason: "size_limit" });
  });

  it("stops at the time limit without asking the database", async () => {
    let now = 0;
    let asked = 0;
    const guard = new RunGuard({ sizeBytes: async () => (asked++, 1), sizeLimitBytes: 430 * MB, deadline: 1_000, now: () => now });
    await guard.checkpoint();
    now = 1_000;
    await expect(guard.checkpoint()).rejects.toMatchObject({ reason: "time_limit" });
    expect(asked).toBe(1);
  });

  it("reads its limits from the environment", () => {
    expect(guardLimits({}, 0)).toEqual({ sizeLimitBytes: 430 * MB, deadline: 330 * 60_000 });
    expect(guardLimits({ SYNC_SIZE_LIMIT_MB: "100", SYNC_TIME_LIMIT_MINUTES: "10" }, 5)).toEqual({ sizeLimitBytes: 100 * MB, deadline: 5 + 600_000 });
    expect(guardLimits({ SYNC_SIZE_LIMIT_MB: "-1" }, 0).sizeLimitBytes).toBe(430 * MB);
  });

  it("treats anything but a plain positive number as unset, like the workflow's resume check", () => {
    for (const raw of [undefined, "", " ", "0", "0.0", "-1", "-0.5", "abc", "1e3", "2 50", "430MB", "Infinity", "0x10"]) {
      expect(positiveLimit(raw, 430)).toBe(430);
    }
    expect(positiveLimit("100", 430)).toBe(100);
    expect(positiveLimit(" 250.5 ", 430)).toBe(250.5);
  });
});
