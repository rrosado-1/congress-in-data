/**
 * Incremental sync, every 30 minutes (cron at :07 and :37).
 *
 * Votes:
 *  - House: ask the Clerk for the next roll numbers until several in a row are missing; re-fetch the last 3 days.
 *  - Senate: read the session's vote menu; fetch numbers we don't have, and re-fetch the last 3 days.
 *  - Each vote is validated before commit and written in one transaction; failures are quarantined.
 *  - For 7 days after a session boundary (a new Congress on January 3 of odd years, the second
 *    session on January 3 of even years) both the outgoing and the incoming session are read, a
 *    new session's missing indexes count as "no votes yet", and quarantined votes of those sessions
 *    are retried, with a refresh of current members at most once a day when a voter is unknown
 *    (see sessions.ts and jobs/votes.ts).
 * Phase 2 (bills): /bill?fromDateTime={last success - 1h}, then item, actions, cosponsors (+ subjects).
 */
import { log } from "../log.js";
import type { JobContext } from "./context.js";
import { memberIndex, retryNewMembersVotes, syncRecentVotes } from "./votes.js";
import { brief } from "../votes/ingest.js";

export async function runIncremental(ctx: JobContext): Promise<{ cursor?: unknown }> {
  const index = await memberIndex(ctx);
  const { plan, house, senate } = await syncRecentVotes(ctx, index);
  const retried = await retryNewMembersVotes(ctx, index, plan);
  log("info", "incremental: votes", {
    sessions: ctx.summary.vote_sessions,
    house: brief(house),
    senate: brief(senate),
    ...(retried ? { retriedQuarantined: { ...brief(retried), considered: retried.considered, gaveUp: retried.gaveUp } } : {}),
  });
  return {};
}
