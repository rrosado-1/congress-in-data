/**
 * Nightly reconcile.
 *
 * Phase 1:
 *  - Members, party periods and committee membership from congress-legislators.
 *  - /member?fromDateTime for Congress.gov member updates.
 *  - Cross-check House votes against Congress.gov /house-vote (roll numbers, totals, positions);
 *    any mismatch quarantines the vote.
 *  - Recount the last 7 days of votes against official tallies.
 */
import { failStaleRuns } from "../sync-runs.js";
import { log } from "../log.js";
import type { JobContext } from "./context.js";

export async function runNightly(ctx: JobContext): Promise<{ cursor?: unknown }> {
  const abandoned = await failStaleRuns(ctx.sql);
  if (abandoned > 0) log("warn", "marked abandoned runs as failed", { count: abandoned });
  log("info", "nightly: nothing to reconcile yet (Phase 0 skeleton)");
  return {};
}
