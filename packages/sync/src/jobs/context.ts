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
  /** ~1 request/second for senate.gov and clerk.house.gov (no key, no published limit). */
  xmlThrottle: Throttle;
  /** Cache tags to revalidate on the site after a successful run. */
  changedTags: Set<string>;
}

export function createJobContext(env: SyncEnv, sql: Sql, requestBudget: number): JobContext {
  const budget = new RequestBudget(requestBudget);
  return {
    env,
    sql,
    budget,
    congressGov: createCongressGovClient({ apiKey: env.congressGovApiKey, budget }),
    xmlThrottle: new Throttle(1_000),
    changedTags: new Set(),
  };
}
