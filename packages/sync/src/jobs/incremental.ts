/**
 * Incremental sync, every 30 minutes (cron at :07 and :37).
 *
 * Phase 1 (votes):
 *  - House: ask the Clerk for the next roll numbers until several in a row are missing; re-fetch the last 3 days.
 *  - Senate: read the session's vote menu; fetch numbers we don't have, and re-fetch the last 3 days.
 *  - Each vote is validated before commit and written in one transaction; failures are quarantined.
 * Phase 2 (bills): /bill?fromDateTime={last success - 1h}, then item, actions, cosponsors (+ subjects).
 */
import { log } from "../log.js";
import type { JobContext } from "./context.js";
import { memberIndex, syncRecentVotes } from "./votes.js";

export async function runIncremental(ctx: JobContext): Promise<{ cursor?: unknown }> {
  const index = await memberIndex(ctx);
  const { house, senate } = await syncRecentVotes(ctx, index);
  log("info", "incremental: votes", {
    house: { ...house, quarantinedIds: house.quarantinedIds.slice(0, 20) },
    senate: { ...senate, quarantinedIds: senate.quarantinedIds.slice(0, 20) },
  });
  return {};
}
