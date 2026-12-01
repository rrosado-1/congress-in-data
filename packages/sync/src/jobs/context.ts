import { RequestBudget } from "../budget.js";
import { createCongressGovClient, type CongressGovClient } from "../congress-gov/client.js";
import type { Sql } from "../db.js";
import type { SyncEnv } from "../env.js";
import { Throttle } from "../http.js";

/** Everything a job needs, created once per run. */
export interface JobContext {
  env: SyncEnv;
  sql: Sql;
  budget: RequestBudget;
  congressGov: CongressGovClient;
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
}

export function createJobContext(env: SyncEnv, sql: Sql, requestBudget: number): JobContext {
  const budget = new RequestBudget(requestBudget);
  return {
    env,
    sql,
    budget,
    congressGov: createCongressGovClient({ apiKey: env.congressGovApiKey, budget }),
    xmlThrottle: new Throttle(1_000),
    senateThrottle: new Throttle(3_000),
    changedTags: new Set(),
    fetchFailures: [],
  };
}
