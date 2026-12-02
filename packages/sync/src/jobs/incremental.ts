/**
 * Incremental sync, every 30 minutes (cron at :07 and :37).
 *
 * Votes:
 *  - House: ask the Clerk for the next roll numbers until several in a row are missing; re-fetch the last 3 days
 *    and up to 20 roll numbers that were missing or failing when the walk passed them in the last week.
 *  - Senate: read the session's vote menu; fetch numbers we don't have, and re-fetch the last 3 days.
 *  - Each vote is validated before commit and written in one transaction; failures are quarantined.
 *  - For 7 days after a session boundary (a new Congress on January 3 of odd years, the second
 *    session on January 3 of even years) both the outgoing and the incoming session are read, a
 *    new session's missing indexes count as "no votes yet", and quarantined votes of those sessions
 *    are retried, with a refresh of current members at most every 3 hours when a voter is unknown
 *    (see sessions.ts and jobs/votes.ts).
 *
 * Bills (Phase 2): bills that failed on earlier runs, then every bill of the 119th Congress (and
 * the 120th from January 3, 2027) updated since the watermark, from
 * /bill/{congress}?fromDateTime={watermark - 1h}&toDateTime={now}, then each changed bill's item,
 * actions, cosponsors and committees, within the run's 700 requests and 15 minutes (see
 * bills/incremental.ts); then votes are linked to the bills whose actions cite them. Bills run
 * after the votes, so a busy day of new bills never holds up a roll call.
 */
import { RunStoppedError } from "../budget.js";
import { readIncrementalCursor, syncRecentBills } from "../bills/incremental.js";
import { linkVotesToBills } from "../bills/link.js";
import { log } from "../log.js";
import { latestCursor } from "../sync-runs.js";
import type { JobContext } from "./context.js";
import { memberIndex, retryNewMembersVotes, syncRecentVotes, type RetryStats } from "./votes.js";
import { brief } from "../votes/ingest.js";

export async function runIncremental(ctx: JobContext): Promise<{ cursor?: unknown }> {
  const index = await memberIndex(ctx);
  const { plan, house, senate, errors, senateBlocked } = await syncRecentVotes(ctx, index);
  // New members' votes are retried even when a source failed above: a senate.gov outage on
  // January 3 mustn't hold back the House's new members. The run still ends failed.
  let retried: RetryStats | null = null;
  try {
    retried = await retryNewMembersVotes(ctx, index, plan, { houseOnly: senateBlocked });
  } catch (error) {
    if (error instanceof RunStoppedError) throw error;
    log("error", "retrying quarantined votes failed", { error: error instanceof Error ? error.message : String(error) });
    errors.push(error);
  }
  log("info", "incremental: votes", {
    sessions: ctx.summary.vote_sessions,
    house: brief(house),
    senate: brief(senate),
    ...(retried ? { retriedQuarantined: { ...brief(retried), considered: retried.considered, gaveUp: retried.gaveUp } } : {}),
  });

  // Bills. A clean stop (the run's 700 requests, the hourly quota) is thrown after the votes'
  // errors, so a failed vote source still fails the run.
  let stopped: RunStoppedError | null = null;
  try {
    const saved = readIncrementalCursor(await latestCursor(ctx.sql, "incremental"));
    await syncRecentBills(ctx, saved, { save: async (bills) => void (await ctx.saveCursor?.({ bills })) });
  } catch (error) {
    if (error instanceof RunStoppedError) stopped = error;
    else {
      log("error", "incremental: bills failed", { error: error instanceof Error ? error.message : String(error) });
      errors.push(error);
    }
  }
  try {
    await linkVotesToBills(ctx);
  } catch (error) {
    log("error", "linking votes to bills failed", { error: error instanceof Error ? error.message : String(error) });
    errors.push(error);
  }

  if (errors.length > 0) throw errors[0];
  if (stopped) throw stopped;
  return {};
}
