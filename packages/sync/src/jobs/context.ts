import { RequestBudget, type LedgerBudgetOptions } from "../budget.js";
import { createCongressGovClient, type CongressGovClient } from "../congress-gov/client.js";
import type { Sql } from "../db.js";
import type { SyncEnv } from "../env.js";
import { RunGuard } from "../guard.js";
import { Throttle } from "../http.js";

/** Everything a job needs, created once per run. */
export interface JobContext {
  env: SyncEnv;
  sql: Sql;
  budget: RequestBudget;
  congressGov: CongressGovClient;
  /** Time and database-size limits; long jobs call guard.checkpoint() before each batch. */
  guard: RunGuard;
  /** ~1 request/second for clerk.house.gov (no key, no published limit). */
  xmlThrottle: Throttle;
  /**
   * One request every 3 seconds for senate.gov. On Dec 1, 2026 it answered 403 after about 47
   * requests at one a second from a GitHub runner; its actual limit isn't published.
   */
  senateThrottle: Throttle;
  /** Cache tags to revalidate on the site after a successful run. */
  changedTags: Set<string>;
  /** Source files that kept failing (e.g. HTTP 500) and were skipped; the run ends as partial. */
  fetchFailures: string[];
  /** Facts about the run saved in sync_runs.summary, e.g. the database size. */
  summary: Record<string, unknown>;
  /** The clock; tests set it to rehearse the rollover to a new Congress. */
  now: () => Date;
  /** fetch for the House Clerk, senate.gov, congress-legislators and the bill sync; tests replace it. */
  fetchImpl: typeof fetch;
  /** Waits (retry backoff); tests replace it. */
  sleep: (ms: number) => Promise<void>;
  /**
   * Saves this run's cursor (sync_runs.cursor) part way, so a run that stops early or is killed
   * resumes from it. Set by the CLI once the run is recorded; absent in the setup check.
   */
  saveCursor?: (cursor: unknown) => Promise<void>;
}

export interface JobContextOptions {
  /** Per-run ceiling on Congress.gov requests. */
  requestLimit: number;
  /** The job's share of the shared hourly ledger; omitted for the setup check. */
  ledger?: LedgerBudgetOptions;
  guard: RunGuard;
}

export function createJobContext(env: SyncEnv, sql: Sql, options: JobContextOptions): JobContext {
  const budget = new RequestBudget(options.requestLimit, options.ledger);
  return {
    env,
    sql,
    budget,
    congressGov: createCongressGovClient({ apiKey: env.congressGovApiKey, budget }),
    guard: options.guard,
    xmlThrottle: new Throttle(1_000),
    senateThrottle: new Throttle(3_000),
    changedTags: new Set(),
    fetchFailures: [],
    summary: {},
    now: () => new Date(),
    fetchImpl: (input, init) => fetch(input, init),
    sleep: (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
  };
}
