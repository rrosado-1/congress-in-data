/**
 * The shared request ledger in Postgres (api_requests, take_api_requests), and the job settings
 * that decide each job's share of the key's 5,000 requests an hour.
 */
import { HOURLY_TOTAL, type RequestLedger } from "./budget.js";
import type { Sql } from "./db.js";
import type { JobName } from "./sync-runs.js";

export interface JobQuota {
  /** The job's share of each hour, drawn from the shared ledger. */
  hourlyCap: number;
  /** Default per-run ceiling; SYNC_REQUEST_BUDGET overrides it. */
  runLimit: number;
  /** When the hour's share is spent: the backfill waits for the next hour, the others stop. */
  whenHourSpent: "wait" | "stop";
}

/**
 * Hourly shares add up to the key's 5,000: the backfill 3,500, the 30-minute sync 700 a run
 * (1,400 an hour at most), the nightly job 100. Unspent requests aren't lent to other jobs,
 * so the backfill and the 30-minute sync can never crowd each other out.
 */
export const JOB_QUOTAS: Record<JobName, JobQuota> = {
  backfill: { hourlyCap: 3_500, runLimit: 3_500 * 6, whenHourSpent: "wait" },
  incremental: { hourlyCap: 1_400, runLimit: 700, whenHourSpent: "stop" },
  nightly: { hourlyCap: 100, runLimit: 100, whenHourSpent: "stop" },
};

export { HOURLY_TOTAL };

/** The setup check spends one request. */
const CHECK_REQUEST_LIMIT = 10;

/** SYNC_REQUEST_BUDGET, when set to a positive whole number, replaces the job's per-run ceiling. */
export function requestLimit(job: JobName | "check", source: NodeJS.ProcessEnv = process.env): number {
  const override = Number(source.SYNC_REQUEST_BUDGET);
  if (Number.isInteger(override) && override > 0) return override;
  return job === "check" ? CHECK_REQUEST_LIMIT : JOB_QUOTAS[job].runLimit;
}

/** The ledger in Postgres: one take_api_requests() call per chunk of requests. */
export function sqlLedger(sql: Sql): RequestLedger {
  return {
    async take(job, n, jobCap, totalCap) {
      const [row] = await sql<{ granted: number }[]>`
        select take_api_requests(${job}::text, ${n}::int, ${jobCap}::int, ${totalCap}::int) as granted`;
      return Number(row?.granted ?? 0);
    },
  };
}
