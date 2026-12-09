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
 *
 * Bill summaries and topic tags (Dec 9, 2026): after the bills, the summaries Congress.gov listed
 * since the last ones stored, then the subjects of up to 300 bills that are due (never read,
 * changed since, or, for the current Congress, read over two weeks ago), within what's left of the run's requests and
 * EXTRAS_STEP_MS (see bills/extras.ts).
 */
import { RunStoppedError } from "../budget.js";
import { createBillApi } from "../bills/api.js";
import { refreshSubjects, subjectsLimit, syncSummaries } from "../bills/extras.js";
import { billCongresses, FIRST_BILL_CONGRESS, readIncrementalCursor, syncRecentBills } from "../bills/incremental.js";
import { linkVotesToBills } from "../bills/link.js";
import { log } from "../log.js";
import { latestCursor } from "../sync-runs.js";
import type { JobContext } from "./context.js";
import { memberIndex, retryNewMembersVotes, syncRecentVotes, type RetryStats } from "./votes.js";
import { brief } from "../votes/ingest.js";

/** The summary and subject steps' time limit within one 30-minute run. */
export const EXTRAS_STEP_MS = 8 * 60_000;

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

  // Summaries and subjects, unless the bill step already stopped on the run's budget or time. Each
  // has its own error handling, so one failing doesn't skip the other.
  if (!stopped) {
    const deadline = ctx.now().getTime() + EXTRAS_STEP_MS;
    const api = createBillApi(ctx, { deadline });
    const congresses = billCongresses(ctx.now());
    try {
      ctx.summary.bill_summaries = await syncSummaries(ctx, api, congresses, { deadline });
      log("info", "incremental: summaries", { summaries: ctx.summary.bill_summaries });
    } catch (error) {
      if (error instanceof RunStoppedError) stopped = error;
      else if (notMigrated(error)) ctx.summary.bill_summaries = skippedStep("summaries", error);
      else {
        log("error", "incremental: summaries failed", { error: error instanceof Error ? error.message : String(error) });
        ctx.summary.bill_summaries = { error: error instanceof Error ? error.message : String(error) };
        errors.push(error);
      }
    }
    if (!stopped) {
      try {
        const subjects = await refreshSubjects(ctx, api, {
          limit: subjectsLimit(ctx.budget.remaining),
          minCongress: FIRST_BILL_CONGRESS,
          recheckFrom: congresses[congresses.length - 1]!,
          deadline,
        });
        const { stopped: subjectStop, failed, ...counts } = subjects;
        ctx.summary.bill_subjects = {
          ...counts,
          failed: failed.length,
          failedIds: failed.slice(0, 20),
          ...(subjectStop ? { stopped: subjectStop === "failures" ? "failures" : subjectStop.reason } : {}),
        };
        log("info", "incremental: subjects", { subjects: ctx.summary.bill_subjects });
        if (subjectStop instanceof RunStoppedError) stopped = subjectStop;
      } catch (error) {
        if (notMigrated(error)) ctx.summary.bill_subjects = skippedStep("subjects", error);
        else {
          log("error", "incremental: subjects failed", { error: error instanceof Error ? error.message : String(error) });
          ctx.summary.bill_subjects = { error: error instanceof Error ? error.message : String(error) };
          errors.push(error);
        }
      }
    }
  }

  if (errors.length > 0) throw errors[0];
  if (stopped) throw stopped;
  return {};
}

/**
 * A missing table or column (42P01, 42703): a run that starts after a deploy but before the
 * summaries migration is applied skips the step rather than failing.
 */
function notMigrated(error: unknown): boolean {
  const code = typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;
  return code === "42P01" || code === "42703";
}

/** Logs a step skipped for a missing table or column, and what the run summary records for it. */
function skippedStep(step: string, error: unknown): { skipped: string; error: string } {
  const message = error instanceof Error ? error.message : String(error);
  log("warn", `incremental: ${step} skipped (missing table or column; is the summaries migration applied?)`, { error: message });
  return { skipped: "missing table or column", error: message };
}
