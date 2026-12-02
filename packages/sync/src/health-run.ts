/**
 * `health`: gathers the facts in a read-only transaction, judges them, writes the table to the job
 * summary and stdout, and returns the exit code (1 when any check is a problem or the database
 * can't be read).
 */
import { appendFileSync } from "node:fs";
import { connect, type Queryable, type Sql } from "./db.js";
import { evaluateHealth, gatherHealth, healthOptions, renderSummary, renderUnreadable } from "./health.js";
import { log } from "./log.js";

export interface HealthRunDeps {
  connect?: (url: string) => Sql;
  /** Appends the Markdown summary; defaults to $GITHUB_STEP_SUMMARY when it's set. */
  writeSummary?: (markdown: string) => void;
  now?: () => Date;
}

export async function runHealth(env: NodeJS.ProcessEnv, deps: HealthRunDeps = {}): Promise<number> {
  const url = env.SUPABASE_DB_URL?.trim();
  if (!url) {
    log("error", "Missing required environment variables: SUPABASE_DB_URL. See README > Setup.");
    return 1;
  }
  const summaryPath = env.GITHUB_STEP_SUMMARY?.trim();
  const write =
    deps.writeSummary ??
    ((markdown: string) => {
      if (summaryPath) appendFileSync(summaryPath, markdown + "\n");
    });
  const now = (deps.now ?? (() => new Date()))();
  const options = healthOptions(env);

  const sql = (deps.connect ?? connect)(url);
  try {
    const facts = await sql.begin("read only", (tx) => gatherHealth(tx as unknown as Queryable, now, options.stuckAfterMinutes));
    const results = evaluateHealth(facts, options);
    const markdown = renderSummary(results, facts.checkedAt);
    write(markdown);
    console.log(markdown);
    const problems = results.filter((r) => r.status === "problem").map((r) => r.check);
    log(problems.length > 0 ? "error" : "info", problems.length > 0 ? "health: problems found" : "health: all checks pass", { problems });
    return problems.length > 0 ? 1 : 0;
  } catch (error) {
    const markdown = renderUnreadable(error, now.toISOString());
    write(markdown);
    log("error", "health: couldn't read the database", { error: error instanceof Error ? error.message : String(error) });
    return 1;
  } finally {
    await sql.end({ timeout: 5 });
  }
}
