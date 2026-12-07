/**
 * Counts Congress.gov API requests against the key's quota (5,000 an hour).
 *
 * Two limits apply to every run:
 *  - a per-run ceiling (SYNC_REQUEST_BUDGET, or the job's default), counted here;
 *  - the job's hourly share, drawn from a ledger shared by every job (the api_requests table),
 *    so a long backfill and the 30-minute sync can't spend more than the key allows between them.
 * Requests are taken from the ledger in chunks, so a run makes one database round trip per chunk
 * rather than one per request. When the hour's share is spent, a job either waits for the next
 * hour (the backfill, while it has time left) or stops cleanly (everything else).
 */
import { log } from "./log.js";

/**
 * source_unreachable: Congress.gov didn't answer a request (timeouts or network errors on every
 * retry). Only the backfill stops this way, so the hourly schedule resumes it from the saved cursor
 * instead of the run ending as failed and the chain stopping until someone runs it again.
 */
export type StopReason = "request_budget" | "hourly_quota" | "time_limit" | "size_limit" | "source_unreachable";

/** A run stopped early but cleanly: it ends as 'partial' with this reason in sync_runs. */
export class RunStoppedError extends Error {
  constructor(
    readonly reason: StopReason,
    message: string,
  ) {
    super(message);
    this.name = "RunStoppedError";
  }
}

export class BudgetExhaustedError extends RunStoppedError {
  constructor(
    readonly limit: number,
    reason: "request_budget" | "hourly_quota" = "request_budget",
    message = `Request budget of ${limit} is spent`,
  ) {
    super(reason, message);
    this.name = "BudgetExhaustedError";
  }
}

/** The shared ledger. sqlLedger (ledger.ts) is the real one; tests use an in-memory one. */
export interface RequestLedger {
  /** Grants up to n requests to `job` for the current UTC hour; 0 when its share or the total is spent. */
  take(job: string, n: number, jobCap: number, totalCap: number): Promise<number>;
}

/** The key's hourly limit, shared by all jobs. */
export const HOURLY_TOTAL = 5_000;
/** Requests taken from the ledger per round trip. */
export const DEFAULT_CHUNK = 25;
const HOUR_MS = 3_600_000;
/** Wait a few seconds past the hour, in case the database clock is a little behind ours. */
const NEXT_HOUR_MARGIN_MS = 5_000;
/** After waking into a new hour and still getting nothing, try again this often. */
const RETRY_AFTER_WAKE_MS = 60_000;

export interface LedgerBudgetOptions {
  ledger: RequestLedger;
  job: string;
  /** The job's share of each hour. */
  hourlyCap: number;
  totalCap?: number;
  chunk?: number;
  /** When the hour's share is spent: wait for the next hour, or stop the run. */
  whenHourSpent: "wait" | "stop";
  /** Epoch ms the run has to end by; a wait that would run past it stops instead. */
  deadline?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export class RequestBudget {
  private used = 0;
  /** Requests granted by the ledger and not used yet, valid for poolHour only. */
  private pool = 0;
  private poolHour = -1;
  private wokeIntoHour = -1;
  private roundTrips = 0;
  /** Serializes take() so concurrent callers share one chunk instead of each asking the ledger. */
  private queue: Promise<void> = Promise.resolve();

  constructor(
    readonly limit: number,
    private readonly shared?: LedgerBudgetOptions,
  ) {
    if (!Number.isInteger(limit) || limit < 0) throw new RangeError("limit must be a non-negative integer");
    if (shared && (!Number.isInteger(shared.hourlyCap) || shared.hourlyCap < 0)) throw new RangeError("hourlyCap must be a non-negative integer");
  }

  get requestsUsed(): number {
    return this.used;
  }

  get remaining(): number {
    return Math.max(0, this.limit - this.used);
  }

  /** How many times the ledger was asked (for logs and tests). */
  get ledgerRoundTrips(): number {
    return this.roundTrips;
  }

  /** Reserve one request. Rejects with BudgetExhaustedError when none are left. */
  take(): Promise<void> {
    const next = this.queue.then(() => this.takeOne());
    this.queue = next.catch(() => {});
    return next;
  }

  private async takeOne(): Promise<void> {
    if (this.used >= this.limit) throw new BudgetExhaustedError(this.limit);
    const shared = this.shared;
    if (!shared) {
      this.used += 1;
      return;
    }
    const now = shared.now ?? Date.now;
    const sleep = shared.sleep ?? defaultSleep;
    const chunk = Math.max(1, shared.chunk ?? DEFAULT_CHUNK);

    for (;;) {
      // Checked per request, not only before a wait: a wait can end just short of the deadline,
      // and the next batch checkpoint may be a whole session away.
      if (shared.deadline !== undefined && now() >= shared.deadline) {
        throw new RunStoppedError("time_limit", "stopped at the run's time limit; the next run resumes");
      }
      const hour = Math.floor(now() / HOUR_MS);
      if (hour !== this.poolHour) {
        // A grant counts toward the hour it was made in; don't carry it into the next one.
        this.pool = 0;
        this.poolHour = hour;
      }
      if (this.pool > 0) {
        this.pool -= 1;
        this.used += 1;
        return;
      }

      const ask = Math.min(chunk, this.limit - this.used);
      const granted = await shared.ledger.take(shared.job, ask, shared.hourlyCap, shared.totalCap ?? HOURLY_TOTAL);
      this.roundTrips += 1;
      if (granted > 0) {
        this.pool = Math.min(granted, ask);
        continue;
      }

      const message = `${shared.job}: this hour's ${shared.hourlyCap} Congress.gov requests are spent`;
      if (shared.whenHourSpent === "stop") throw new BudgetExhaustedError(this.limit, "hourly_quota", message);

      const nextHour = (hour + 1) * HOUR_MS + NEXT_HOUR_MARGIN_MS;
      const wakeAt = this.wokeIntoHour === hour ? Math.min(now() + RETRY_AFTER_WAKE_MS, nextHour) : nextHour;
      if (shared.deadline !== undefined && wakeAt >= shared.deadline) {
        throw new BudgetExhaustedError(this.limit, "hourly_quota", `${message}, and the run has no time left to wait for the next hour`);
      }
      log("info", "hourly request quota spent; waiting", { job: shared.job, until: new Date(wakeAt).toISOString(), used: this.used });
      await sleep(Math.max(0, wakeAt - now()));
      this.wokeIntoHour = Math.floor(now() / HOUR_MS);
    }
  }
}
