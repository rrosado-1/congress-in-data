/**
 * Nightly reconcile.
 *
 * Phase 1:
 *  - Members and party/caucus periods from congress-legislators.
 *  - Re-fetch the last 7 days of votes, and retry quarantined votes against the fresh member data.
 *  - Cross-check House votes against Congress.gov /house-vote (totals by party, member positions);
 *    any mismatch quarantines the vote.
 * Later phases: committees, /member?fromDateTime.
 */
import { failStaleRuns } from "../sync-runs.js";
import { log } from "../log.js";
import { indexFromData, loadMembers } from "../members.js";
import type { JobContext } from "./context.js";
import { reconcileVotes } from "./votes.js";

export async function runNightly(ctx: JobContext): Promise<{ cursor?: unknown }> {
  const abandoned = await failStaleRuns(ctx.sql);
  if (abandoned > 0) log("warn", "marked abandoned runs as failed", { count: abandoned });
  const index = indexFromData(await loadMembers(ctx));
  await reconcileVotes(ctx, index);
  return {};
}
