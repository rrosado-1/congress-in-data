/**
 * Entry point: tsx src/cli.ts <check|incremental|nightly|backfill|maintenance>
 *
 * Exit codes: 0 success, or a clean early stop (request budget, hourly quota, time or size
 * limit: the run ends as 'partial'); 1 failure.
 */
import { RunStoppedError, type StopReason } from "./budget.js";
import { connect } from "./db.js";
import { MissingEnvError, readEnv } from "./env.js";
import { guardLimits, databaseSizeBytes, RunGuard } from "./guard.js";
import { HOURLY_TOTAL, JOB_QUOTAS, requestLimit, sqlLedger } from "./ledger.js";
import { log } from "./log.js";
import { revalidate, SYNC_STATUS_TAG } from "./revalidate.js";
import { finishRun, startRun, type JobName, type RunStatus } from "./sync-runs.js";
import { runBackfill } from "./jobs/backfill.js";
import { runCheck } from "./jobs/check.js";
import { createJobContext, type JobContext } from "./jobs/context.js";
import { runIncremental } from "./jobs/incremental.js";
import { runMaintenance } from "./jobs/maintenance.js";
import { runNightly } from "./jobs/nightly.js";

const jobs: Record<JobName, (ctx: JobContext) => Promise<{ cursor?: unknown }>> = {
  incremental: runIncremental,
  nightly: runNightly,
  backfill: runBackfill,
};

async function main(argv: string[]): Promise<number> {
  const command = argv[0];
  if (command !== "check" && command !== "maintenance" && !(command && command in jobs)) {
    console.error("usage: cli.ts <check|incremental|nightly|backfill|maintenance>");
    return 1;
  }

  let env;
  try {
    env = readEnv();
  } catch (error) {
    if (error instanceof MissingEnvError) {
      log("error", error.message + ". See README > Setup.");
      return 1;
    }
    throw error;
  }

  const startedAt = Date.now();
  const sql = connect(env.databaseUrl);
  const limits = guardLimits(process.env, startedAt);
  const guard = new RunGuard({ sizeBytes: () => databaseSizeBytes(sql), ...limits });

  try {
    if (command === "check") {
      const ctx = createJobContext(env, sql, { requestLimit: requestLimit("check"), guard });
      return (await runCheck(ctx)) ? 0 : 1;
    }
    if (command === "maintenance") {
      await runMaintenance(sql);
      return 0;
    }

    const job = command as JobName;
    const quota = JOB_QUOTAS[job];
    const ctx = createJobContext(env, sql, {
      requestLimit: requestLimit(job),
      guard,
      ledger: {
        ledger: sqlLedger(sql),
        job,
        hourlyCap: quota.hourlyCap,
        totalCap: HOURLY_TOTAL,
        whenHourSpent: quota.whenHourSpent,
        deadline: limits.deadline,
      },
    });
    const run = await startRun(sql, job);
    log("info", `${job}: started`, { run: run.id, requestLimit: ctx.budget.limit, hourlyCap: quota.hourlyCap });

    let status: RunStatus;
    let stopReason: StopReason | undefined;
    let error: string | undefined;
    let cursor: unknown;
    try {
      ({ cursor } = await jobs[job](ctx));
      const spent = ctx.budget.remaining === 0;
      status = spent || ctx.fetchFailures.length > 0 ? "partial" : "succeeded";
      if (spent) stopReason = "request_budget";
      if (ctx.fetchFailures.length > 0) error = `skipped after repeated errors: ${ctx.fetchFailures.slice(0, 20).join(", ")}`;
    } catch (caught) {
      error = caught instanceof Error ? caught.message : String(caught);
      if (caught instanceof RunStoppedError) {
        status = "partial";
        stopReason = caught.reason;
      } else status = "failed";
    }

    if (guard.lastSizeBytes !== null) ctx.summary.database_size_bytes ??= guard.lastSizeBytes;
    await finishRun(sql, run, { status, requestsUsed: ctx.budget.requestsUsed, cursor, error, stopReason, summary: ctx.summary });
    const fields = { run: run.id, requestsUsed: ctx.budget.requestsUsed, ledgerRoundTrips: ctx.budget.ledgerRoundTrips, stopReason, error, summary: ctx.summary };
    if (status === "failed") log("error", `${job}: failed`, fields);
    else log(stopReason ? "warn" : "info", `${job}: ${status}${stopReason ? ` (stopped: ${stopReason})` : ""}`, { ...fields, changedTags: ctx.changedTags.size });

    // Every run moves the site's "Updated" stamps (sync-status), even when no votes changed.
    let revalidated = true;
    try {
      await revalidate([...ctx.changedTags, SYNC_STATUS_TAG], env.revalidateUrl, env.revalidateSecret);
    } catch (caught) {
      revalidated = false;
      log("error", "revalidation failed", { run: run.id, error: caught instanceof Error ? caught.message : String(caught) });
    }
    return status === "failed" || !revalidated ? 1 : 0;
  } finally {
    await sql.end({ timeout: 5 });
  }
}

process.exitCode = await main(process.argv.slice(2));
