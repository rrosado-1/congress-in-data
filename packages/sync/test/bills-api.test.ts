/**
 * The bill sync's Congress.gov client: 4 in flight, even pacing, a 429 pausing every worker, and
 * every request counted against the run's budget.
 */
import { describe, expect, it } from "vitest";
import { BudgetExhaustedError, RequestBudget, RunStoppedError } from "../src/budget.js";
import { CongressGovHttpError, DEFAULT_429_PAUSE_MS, Gate, SharedPause, createBillApi, retryAfterMs } from "../src/bills/api.js";
import { createCongressGovClient, stripApiKey } from "../src/congress-gov/client.js";
import { FakeBillsDb, FakeCongressGov, billContext } from "./fake-bills.js";

/** A virtual clock: sleep moves it forward instead of waiting. */
function virtualClock(start = 0) {
  let now = start;
  const sleeps: number[] = [];
  return {
    now: () => now,
    sleeps,
    sleep: async (ms: number) => {
      sleeps.push(ms);
      now += ms;
      await Promise.resolve();
    },
  };
}

describe("Gate", () => {
  it("lets at most `size` run at once and runs everything", async () => {
    const gate = new Gate(4);
    let active = 0;
    let most = 0;
    const done: number[] = [];
    await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        gate.run(async () => {
          active += 1;
          most = Math.max(most, active);
          await new Promise((r) => setTimeout(r, 1));
          active -= 1;
          done.push(i);
        }),
      ),
    );
    expect(most).toBe(4);
    expect(done).toHaveLength(20);
    expect(gate.inFlight).toBe(0);
  });

  it("frees the slot when a call throws", async () => {
    const gate = new Gate(1);
    await expect(gate.run(async () => Promise.reject(new Error("boom")))).rejects.toThrow("boom");
    await expect(gate.run(async () => 1)).resolves.toBe(1);
  });

  it("refuses a size below 1", () => {
    expect(() => new Gate(0)).toThrow(RangeError);
  });
});

describe("SharedPause and Retry-After", () => {
  it("holds until the latest pause and waits it out", async () => {
    const clock = virtualClock(1_000);
    const pause = new SharedPause(clock.now, clock.sleep);
    pause.hold(5_000);
    pause.hold(2_000);
    expect(pause.pausedUntil).toBe(6_000);
    await pause.wait();
    expect(clock.now()).toBe(6_000);
  });

  it("reads seconds or a date, else a minute", () => {
    expect(retryAfterMs("30")).toBe(30_000);
    expect(retryAfterMs(null)).toBe(DEFAULT_429_PAUSE_MS);
    expect(retryAfterMs("soon")).toBe(DEFAULT_429_PAUSE_MS);
    const inTenSeconds = new Date(Date.now() + 10_000).toUTCString();
    expect(retryAfterMs(inTenSeconds)).toBeGreaterThan(8_000);
  });
});

describe("createBillApi", () => {
  it("keeps 4 requests in flight at most, sends the key as a header only, and asks for JSON", async () => {
    const routes = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`/bill/119/hr/${i}`, { bill: { n: i } }]));
    const web = new FakeCongressGov(routes);
    web.latency = () => new Promise((r) => setTimeout(r, 2));
    const ctx = billContext(new FakeBillsDb(), web);
    const api = createBillApi(ctx);
    const answers = await Promise.all(Array.from({ length: 12 }, (_, i) => api.get(`/bill/119/hr/${i}`)));
    expect(answers.map((a) => (a.bill as { n: number }).n)).toEqual([...Array(12).keys()]);
    expect(web.maxInFlight).toBe(4);
    expect(web.requested.every((r) => r.apiKey === "test-key" && !r.query.has("api_key") && r.query.get("format") === "json")).toBe(true);
    expect(ctx.budget.requestsUsed).toBe(12);
  });

  it("spaces request starts by minIntervalMs", async () => {
    // A stopped clock: each request's wait is how far after the first it may start.
    const waits: number[] = [];
    const web = new FakeCongressGov({ "/x": { ok: true } });
    web.latency = async () => {};
    const ctx = { ...billContext(new FakeBillsDb(), web), sleep: async (ms: number) => void waits.push(ms) };
    const api = createBillApi(ctx, { minIntervalMs: 1_000, now: () => 0 });
    await Promise.all([api.get("/x"), api.get("/x"), api.get("/x")]);
    expect(waits).toEqual([1_000, 2_000]);
    expect(web.requested).toHaveLength(3);
  });

  it("pauses every worker on a 429 until its Retry-After, then retries", async () => {
    const clock = virtualClock();
    const seen: { path: string; at: number }[] = [];
    let limited = false;
    const web = new FakeCongressGov({
      "/a": () => {
        seen.push({ path: "/a", at: clock.now() });
        if (!limited) {
          limited = true;
          return new Response("slow down", { status: 429, headers: { "retry-after": "30" } });
        }
        return { a: 1 };
      },
      "/b": () => (seen.push({ path: "/b", at: clock.now() }), { b: 1 }),
    });
    web.latency = async () => {};
    const ctx = { ...billContext(new FakeBillsDb(), web), sleep: clock.sleep };
    const api = createBillApi(ctx, { now: clock.now });
    await api.get("/a");
    await api.get("/b");
    expect(seen).toEqual([
      { path: "/a", at: 0 },
      { path: "/a", at: 30_000 },
      { path: "/b", at: 30_000 },
    ]);
    expect(api.pause.pausedUntil).toBe(30_000);
    // The 429 counts against the budget like any request.
    expect(ctx.budget.requestsUsed).toBe(3);
  });

  it("throws CongressGovHttpError on a 404, after no retries", async () => {
    const web = new FakeCongressGov({});
    const ctx = billContext(new FakeBillsDb(), web);
    const api = createBillApi(ctx);
    await expect(api.get("/bill/119/hr/404")).rejects.toMatchObject({ name: "CongressGovHttpError", status: 404, path: "/bill/119/hr/404" });
    expect(web.requested).toHaveLength(1);
    expect(new CongressGovHttpError("/p", 500).message).toBe("Congress.gov /p: HTTP 500");
  });

  it("stops with the budget's error when the run's requests are spent", async () => {
    const web = new FakeCongressGov({ "/x": { ok: true } });
    const ctx = billContext(new FakeBillsDb(), web, { budget: new RequestBudget(1) });
    const api = createBillApi(ctx);
    await api.get("/x");
    await expect(api.get("/x")).rejects.toBeInstanceOf(BudgetExhaustedError);
    expect(web.requested).toHaveLength(1);
  });
});

describe("Congress.gov request timeout", () => {
  it("aborts an attempt that hangs, retries it, then fails the request", async () => {
    let attempts = 0;
    const hang: typeof fetch = (_input, init) =>
      new Promise((_resolve, reject) => {
        attempts += 1;
        init?.signal?.addEventListener("abort", () => reject(init.signal!.reason));
      });
    const client = createCongressGovClient({ apiKey: "k", budget: new RequestBudget(10), timeoutMs: 20, retry: { fetchImpl: hang, retries: 1, sleep: async () => {} } });
    const error = await (client.GET as unknown as (p: string, i: unknown) => Promise<unknown>)("/bill/119", {}).catch((e: unknown) => e);
    expect((error as Error).name).toBe("TimeoutError");
    expect(attempts).toBe(2);
  });
});

describe("waits and deadlines around an attempt", () => {
  const hangUntilAbort = (onAbort: () => void = () => {}): typeof fetch => (_input, init) =>
    new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        onAbort();
        reject(init.signal!.reason);
      });
    });

  it("starts the attempt's timeout after the wait before it (the 429 pause), so the wait doesn't use it up", async () => {
    let aborted: boolean | undefined;
    const ok: typeof fetch = async (_input, init) => {
      aborted = init?.signal?.aborted;
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    };
    const client = createCongressGovClient({
      apiKey: "k", budget: new RequestBudget(10), timeoutMs: 20, retry: { fetchImpl: ok, retries: 0 },
      beforeAttempt: () => new Promise((resolve) => setTimeout(resolve, 60)),
    });
    const result = (await (client.GET as unknown as (p: string, i: unknown) => Promise<{ response: Response }>)("/bill/119", {})) as { response: Response };
    expect(result.response.ok).toBe(true);
    expect(aborted).toBe(false);
  });

  it("the bill api waits out a 429 pause before the timeout starts", async () => {
    let calls = 0;
    const web = new FakeCongressGov({});
    const ctx = {
      ...billContext(new FakeBillsDb(), web),
      sleep: (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
      fetchImpl: (async (_input: unknown, init?: RequestInit) => {
        calls += 1;
        if (init?.signal?.aborted) throw new Error("started already timed out");
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
      }) as typeof fetch,
    };
    const api = createBillApi(ctx, { timeoutMs: 20 });
    api.pause.hold(60);
    expect(await api.get("/x")).toEqual({ ok: true });
    expect(calls).toBe(1);
  });

  it("starts no attempt past the deadline, and takes nothing from the budget", async () => {
    const web = new FakeCongressGov({ "/x": { ok: true } });
    const ctx = billContext(new FakeBillsDb(), web, { now: () => new Date(1_000) });
    const api = createBillApi(ctx, { deadline: 1_000 });
    const stop = await api.get("/x").catch((e: unknown) => e);
    expect(stop).toBeInstanceOf(RunStoppedError);
    expect((stop as RunStoppedError).reason).toBe("time_limit");
    expect(web.requested).toEqual([]);
    expect(ctx.budget.requestsUsed).toBe(0);
  });

  it("cuts the attempt in flight at the deadline, as a clean stop rather than a failure to retry", async () => {
    let clock = 0;
    let attempts = 0;
    const web = new FakeCongressGov({});
    const ctx = {
      ...billContext(new FakeBillsDb(), web, { now: () => new Date(clock) }),
      fetchImpl: ((input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        attempts += 1;
        // The deadline is 30 ms away; when the attempt is cut there, the clock has reached it.
        return hangUntilAbort(() => (clock = 30))(input, init);
      }) as typeof fetch,
    };
    const api = createBillApi(ctx, { deadline: 30 });
    const stop = await api.get("/x").catch((e: unknown) => e);
    expect(stop).toBeInstanceOf(RunStoppedError);
    expect((stop as RunStoppedError).reason).toBe("time_limit");
    expect(attempts).toBe(1);
  });

  it("treats a body cut at the deadline as a clean stop too (openapi-fetch reads the body outside the attempt)", async () => {
    let clock = 0;
    const web = new FakeCongressGov({});
    const ctx = {
      ...billContext(new FakeBillsDb(), web, { now: () => new Date(clock) }),
      // The headers arrive in time; the body stops part way and is cut at the deadline (30 ms).
      fetchImpl: (async (_input: unknown, init?: RequestInit) => {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"bills": ['));
            init?.signal?.addEventListener("abort", () => {
              clock = 30;
              controller.error(init.signal!.reason);
            });
          },
        });
        return new Response(body, { status: 200, headers: { "content-type": "application/json" } });
      }) as typeof fetch,
    };
    const api = createBillApi(ctx, { deadline: 30 });
    const stop = await api.get("/x").catch((e: unknown) => e);
    expect(stop).toBeInstanceOf(RunStoppedError);
    expect((stop as RunStoppedError).reason).toBe("time_limit");
  });

  it("still fails a body that breaks before the deadline", async () => {
    const web = new FakeCongressGov({});
    const ctx = {
      ...billContext(new FakeBillsDb(), web, { now: () => new Date(0) }),
      fetchImpl: (async () => {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"bills": ['));
            controller.error(new Error("connection reset"));
          },
        });
        return new Response(body, { status: 200, headers: { "content-type": "application/json" } });
      }) as typeof fetch,
    };
    const api = createBillApi(ctx, { deadline: 30 });
    const failure = await api.get("/x").catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(Error);
    expect(failure).not.toBeInstanceOf(RunStoppedError);
  });
});

describe("stripApiKey", () => {
  it("removes the key from a URL, keeping the other parameters", () => {
    expect(stripApiKey("https://api.congress.gov/v3/bill/119/hr?api_key=SECRET&format=json")).toBe("https://api.congress.gov/v3/bill/119/hr?format=json");
    expect(stripApiKey("https://api.congress.gov/v3/bill?offset=250&api_key=SECRET")).toBe("https://api.congress.gov/v3/bill?offset=250");
    expect(stripApiKey("https://api.congress.gov/v3/bill?offset=250&api_key=SECRET&limit=250")).toBe("https://api.congress.gov/v3/bill?offset=250&limit=250");
    expect(stripApiKey("https://api.congress.gov/v3/bill?API_KEY=SECRET")).toBe("https://api.congress.gov/v3/bill");
  });

  it("removes it from every URL in a saved response", () => {
    const body = JSON.stringify({ pagination: { next: "https://api.congress.gov/v3/bill?offset=250&api_key=SECRET" }, url: "https://x.test/a?api_key=SECRET" });
    expect(stripApiKey(body)).not.toContain("SECRET");
    expect(JSON.parse(stripApiKey(body))).toEqual({ pagination: { next: "https://api.congress.gov/v3/bill?offset=250" }, url: "https://x.test/a" });
  });

  it("leaves text without a key alone", () => {
    const text = '{"url":"https://api.congress.gov/v3/bill/119/hr/1?format=json","note":"a & b ? c"}';
    expect(stripApiKey(text)).toBe(text);
  });
});
