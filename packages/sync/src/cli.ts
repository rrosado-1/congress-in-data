/**
 * Entry point: tsx src/cli.ts <check|incremental|nightly|backfill>
 *
 * Exit codes: 0 success (or skipped because secrets aren't set yet), 1 failure.
 */
import { BudgetExhaustedError } from "./budget.js";
import { connect } from "./db.js";
import { MissingEnvError, readEnv } from "./env.js";
import { log } from "./log.js";
import { revalidate } from "./revalidate.js";
import { finishRun, startRun, type JobName } from "./sync-runs.js";
import { runBackfill } from "./jobs/backfill.js";
import { runCheck } from "./jobs/check.js";
import { createJobContext, type JobContext } from "./jobs/context.js";
import { runIncremental } from "./jobs/incremental.js";
import { runNightly } from "./jobs/nightly.js";

const jobs: Record<JobName, (ctx: JobContext) => Promise<{ cursor?: unknown }>> = {
  incremental: runIncremental,
  nightly: runNightly,
  backfill: runBackfill,
};

/** Leave headroom under the 5,000/hour key quota. Override with SYNC_REQUEST_BUDGET. */
const DEFAULT_REQUEST_BUDGET = 4_500;

async function main(argv: string[]): Promise<number> {
  const command = argv[0];
  if (command !== "check" && !(command && command in jobs)) {
    console.error("usage: cli.ts <check|incremental|nightly|backfill>");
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

  const budgetOverride = Number(process.env.SYNC_REQUEST_BUDGET);
  const budget = Number.isInteger(budgetOverride) && budgetOverride > 0 ? budgetOverride : DEFAULT_REQUEST_BUDGET;
  const sql = connect(env.databaseUrl);
  const ctx = createJobContext(env, sql, budget);

  try {
    if (command === "check") return (await runCheck(ctx)) ? 0 : 1;

    const job = command as JobName;
    const run = await startRun(sql, job);
    log("info", `${job}: started`, { run: run.id, budget });
    try {
      const { cursor } = await jobs[job](ctx);
      const status = ctx.budget.remaining === 0 || ctx.fetchFailures.length > 0 ? "partial" : "succeeded";
      const skipped = ctx.fetchFailures.length > 0 ? `skipped after repeated errors: ${ctx.fetchFailures.slice(0, 20).join(", ")}` : undefined;
      await finishRun(sql, run, { status, requestsUsed: ctx.budget.requestsUsed, cursor, ...(skipped ? { error: skipped } : {}) });
      await revalidate([...ctx.changedTags], env.revalidateUrl, env.revalidateSecret);
      log("info", `${job}: ${status}`, { run: run.id, requestsUsed: ctx.budget.requestsUsed, changedTags: ctx.changedTags.size });
      return 0;
    } catch (error) {
      const exhausted = error instanceof BudgetExhaustedError;
      const message = error instanceof Error ? error.message : String(error);
      await finishRun(sql, run, { status: exhausted ? "partial" : "failed", requestsUsed: ctx.budget.requestsUsed, error: message });
      log(exhausted ? "warn" : "error", `${job}: ${exhausted ? "stopped at request budget" : "failed"}`, { run: run.id, error: message });
      return exhausted ? 0 : 1;
    }
  } finally {
    await sql.end({ timeout: 5 });
  }
}

process.exitCode = await main(process.argv.slice(2));
