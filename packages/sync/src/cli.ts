/**
 * Entry point: tsx src/cli.ts <check|incremental|nightly|backfill|maintenance|status [congress]|health>
 *
 * `status` recomputes every stored bill's derived status from the stored actions (no Congress.gov
 * requests), e.g. after the patterns in bills/status.ts change; like maintenance, it records no run.
 *
 * `health` reads sync_runs and a few counts in a read-only transaction, writes a table to the job
 * summary ($GITHUB_STEP_SUMMARY when set) and exits 1 when any check is a problem. It needs only
 * SUPABASE_DB_URL. See health.ts.
 *
 * Exit codes: 0 success, or a clean early stop (request budget, hourly quota, time or size
 * limit: the run ends as 'partial'); 1 failure.
 */
import { connect } from "./db.js";
import { MissingEnvError, readEnv } from "./env.js";
import { guardLimits, databaseSizeBytes, RunGuard } from "./guard.js";
import { HOURLY_TOTAL, JOB_QUOTAS, requestLimit, sqlLedger } from "./ledger.js";
import { log } from "./log.js";
import { runHealth } from "./health-run.js";
import { revalidate, SYNC_STATUS_TAG } from "./revalidate.js";
import { MAX_BILL_TAGS } from "./bills/ingest.js";
import { recomputeBillStatuses } from "./bills/status-run.js";
import { refreshFeedForRun } from "./feed.js";
import { refreshPartyStatsForRun } from "./party-stats.js";
import { runOutcome } from "./outcome.js";
import { finishRun, saveRunCursor, startRun, type JobName } from "./sync-runs.js";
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
  if (command === "health") return runHealth(process.env);
  if (command !== "check" && command !== "maintenance" && command !== "status" && !(command && command in jobs)) {
    console.error("usage: cli.ts <check|incremental|nightly|backfill|maintenance|status [congress]|health>");
    return 1;
  }
  const congressArg = command === "status" && argv[1] !== undefined ? Number(argv[1]) : undefined;
  if (congressArg !== undefined && !(Number.isInteger(congressArg) && congressArg > 0)) {
    console.error(`status: "${argv[1]}" isn't a Congress number`);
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
      try {
        await runMaintenance(sql);
        return 0;
      } catch (caught) {
        log("error", "maintenance: failed", { error: caught instanceof Error ? caught.message : String(caught) });
        return 1;
      }
    }

    if (command === "status") {
      try {
        const changed: string[] = [];
        const summary = await recomputeBillStatuses(sql, { congress: congressArg, onChanged: (id) => changed.push(id) });
        log("info", "status: done", { ...summary });
        if (changed.length > 0) {
          const tags = ["bills", ...changed.slice(0, MAX_BILL_TAGS).map((id) => `bill:${id}`)];
          tags.push(...(await refreshFeedForRun(sql, { changedTags: tags })));
          await revalidate(tags, env.revalidateUrl, env.revalidateSecret);
        }
        return 0;
      } catch (caught) {
        log("error", "status: failed", { error: caught instanceof Error ? caught.message : String(caught) });
        return 1;
      }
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
    ctx.saveCursor = (cursor) => saveRunCursor(sql, run, cursor);
    log("info", `${job}: started`, { run: run.id, requestLimit: ctx.budget.limit, hourlyCap: quota.hourlyCap });

    let cursor: unknown;
    let thrown: unknown;
    try {
      ({ cursor } = await jobs[job](ctx));
    } catch (caught) {
      thrown = caught ?? new Error("job threw without an error");
    }
    const { status, stopReason, error } = runOutcome({ thrown, budgetRemaining: ctx.budget.remaining, fetchFailures: ctx.fetchFailures });

    // The home page's feed, after any run that changed votes or bills, and the party statistics,
    // after any run that changed votes (both on every nightly run too, which retries a refresh that
    // failed). A failed refresh is logged and recorded, never the run's failure.
    const changedBeforeRefresh = [...ctx.changedTags];
    for (const tag of await refreshFeedForRun(sql, { changedTags: changedBeforeRefresh, force: job === "nightly", summary: ctx.summary })) {
      ctx.changedTags.add(tag);
    }
    for (const tag of await refreshPartyStatsForRun(sql, { changedTags: changedBeforeRefresh, force: job === "nightly", summary: ctx.summary })) {
      ctx.changedTags.add(tag);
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
