/**
 * Congress.gov reads for the bill sync: several requests in flight at once, an even pace, and a
 * shared pause when Congress.gov answers 429.
 *
 * - Every request still goes through the run's RequestBudget (per-run ceiling and the shared hourly
 *   ledger), so the backfill and the 30-minute sync can't overspend between them; when the job's
 *   share of the hour is spent the budget waits for the next hour (backfill) or stops the run.
 * - At most `concurrency` requests are in flight (4 by default). Phase 1's cross-check managed
 *   about 5 votes a minute one request at a time; 3,500 requests an hour needs about one a second.
 * - `minIntervalMs` spaces request starts (the backfill uses 3,600,000 / 3,500, about 1 second, so
 *   its hourly share is spread over the hour instead of spent in a burst).
 * - A 429 pauses every worker until its Retry-After (60 seconds when it gives none), not only the
 *   one that got it; that request is then retried by fetchWithRetry as before.
 * - With a deadline, a request cut there is a clean stop (RunStoppedError "time_limit"), whether
 *   the cut lands while waiting for the answer or while its body is read.
 */
import { RunStoppedError } from "../budget.js";
import { createCongressGovClient } from "../congress-gov/client.js";
import { Throttle } from "../http.js";
import type { JobContext } from "../jobs/context.js";
import type { Json } from "./parse.js";

/** Without a Retry-After header, a 429 pauses every worker this long. */
export const DEFAULT_429_PAUSE_MS = 60_000;

export class CongressGovHttpError extends Error {
  constructor(
    readonly path: string,
    readonly status: number,
  ) {
    super(`Congress.gov ${path}: HTTP ${status}`);
    this.name = "CongressGovHttpError";
  }
}

/** Lets one waiter at a time past each of `size` slots. */
export class Gate {
  private active = 0;
  private readonly waiting: (() => void)[] = [];
  constructor(readonly size: number) {
    if (!Number.isInteger(size) || size < 1) throw new RangeError("gate size must be a positive integer");
  }

  get inFlight(): number {
    return this.active;
  }

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.size) await new Promise<void>((resolve) => this.waiting.push(resolve));
    else this.active += 1;
    try {
      return await fn();
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.active -= 1;
    }
  }
}

/** A pause shared by every worker: set by a 429, waited out before each request. */
export class SharedPause {
  private until = 0;
  constructor(
    private readonly now: () => number,
    private readonly sleep: (ms: number) => Promise<void>,
  ) {}

  get pausedUntil(): number {
    return this.until;
  }

  hold(ms: number): void {
    this.until = Math.max(this.until, this.now() + ms);
  }

  async wait(): Promise<void> {
    for (;;) {
      const left = this.until - this.now();
      if (left <= 0) return;
      await this.sleep(left);
    }
  }
}

export function retryAfterMs(header: string | null): number {
  const seconds = header === null ? Number.NaN : Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const at = header ? Date.parse(header) : Number.NaN;
  if (!Number.isNaN(at)) return Math.max(0, at - Date.now());
  return DEFAULT_429_PAUSE_MS;
}

export interface BillApiOptions {
  concurrency?: number;
  minIntervalMs?: number;
  /** Clock for the 429 pause and the pacing (tests). */
  now?: () => number;
  /** Epoch ms on ctx.now(): no request attempt starts after it, and one in flight is cut there (RunStoppedError). */
  deadline?: number;
  /** Per-attempt timeout (the client's REQUEST_TIMEOUT_MS by default). */
  timeoutMs?: number;
}

export interface BillApi {
  /** GET a Congress.gov path (e.g. /bill/119/hr/1/actions) as JSON. Throws CongressGovHttpError on a non-2xx answer. */
  get(path: string, query?: Record<string, string | number>): Promise<Json>;
  readonly gate: Gate;
  readonly pause: SharedPause;
}

export function createBillApi(ctx: JobContext, options: BillApiOptions = {}): BillApi {
  const now = options.now ?? Date.now;
  const gate = new Gate(options.concurrency ?? 4);
  const pause = new SharedPause(now, ctx.sleep);
  const pace = new Throttle(Math.max(0, options.minIntervalMs ?? 0), ctx.sleep, now);
  const pausingFetch: typeof fetch = async (input, init) => {
    const response = await ctx.fetchImpl(input, init);
    if (response.status === 429) pause.hold(retryAfterMs(response.headers.get("retry-after")));
    return response;
  };
  const client = createCongressGovClient({
    apiKey: ctx.env.congressGovApiKey,
    budget: ctx.budget,
    retry: { fetchImpl: pausingFetch, sleep: ctx.sleep },
    // The pause is waited out before the attempt's timeout starts, so waiting doesn't use it up.
    beforeAttempt: () => pause.wait(),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.deadline !== undefined ? { deadline: { at: options.deadline, now: () => ctx.now().getTime() } } : {}),
  });
  // The generated spec doesn't describe the bill response wrappers, so the call is untyped.
  const untypedGet = client.GET as unknown as (path: string, init: unknown) => Promise<{ data?: Json; error?: unknown; response: Response }>;

  return {
    gate,
    pause,
    get: (path, query = {}) =>
      gate.run(async () => {
        await pace.wait();
        let result: Awaited<ReturnType<typeof untypedGet>>;
        try {
          result = await untypedGet(path, { params: { query } });
        } catch (thrown) {
          // openapi-fetch reads the body after the attempt has returned, outside the client's own
          // check, so a body cut at the deadline lands here: a clean stop, like a cut attempt.
          if (!(thrown instanceof RunStoppedError) && options.deadline !== undefined && ctx.now().getTime() >= options.deadline) {
            throw new RunStoppedError("time_limit", "reached the step's time limit while reading a response; the next run picks up where it stopped");
          }
          throw thrown;
        }
        const { data, error, response } = result;
        if (error !== undefined || !response.ok || !data) throw new CongressGovHttpError(path, response.status);
        return data;
      }),
  };
}
