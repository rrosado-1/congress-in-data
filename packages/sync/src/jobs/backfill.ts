/**
 * Backfill, run by hand (workflow_dispatch) and resumed by the hourly schedule.
 *
 * Stage 1 (Phase 1), votes: members, then every House and Senate roll call of the 119th Congress,
 * then the House cross-check against Congress.gov. Done once: when the saved cursor says the votes
 * are done, later runs go straight to the bills (the 30-minute and nightly syncs keep votes current).
 * Stage 2 (Phase 2, PR 5), bills: every bill and resolution of the 119th Congress from
 * Congress.gov, resuming from the cursor (see bills/backfill.ts), then the votes are linked to the
 * bills whose actions cite them. A finished pass started again by hand reads the listings once
 * more and only the bills that changed.
 *
 * Before each batch the run checks its time limit and the database size (ctx.guard), and stops
 * cleanly at either; Congress.gov requests come from the backfill's 3,500-an-hour share of the
 * shared ledger, waiting for the next hour when it's spent. A run that stops this way ends as
 * 'partial' with the reason in sync_runs.stop_reason, and the hourly "resume backfill" schedule
 * starts the next one (see backfill_pending()). The cursor is saved after every page of bills, so
 * a run that's killed resumes too. When Congress.gov stops answering (every retry of a request
 * timed out or hit a network error), the run also stops cleanly, as 'source_unreachable', and the
 * hourly schedule resumes it later.
 */
import { RunStoppedError } from "../budget.js";
import { isNoAnswerError } from "../http.js";
import { TooManyBillFailuresError } from "../bills/ingest.js";
import { backfillBills, backfillPacing, resumeBillCursor, type BillBackfillCursor } from "../bills/backfill.js";
import { linkVotesToBills } from "../bills/link.js";
import { JOB_QUOTAS } from "../ledger.js";
import { latestBackfillCursor } from "../sync-runs.js";
import { log } from "../log.js";
import { indexFromData, loadMembers } from "../members.js";
import type { JobContext } from "./context.js";
import { syncCongressVotes } from "./votes.js";

export const VOTE_BACKFILL_CONGRESSES = [119] as const;
/** The plan's backfill: the 119th Congress only (the 117th and 118th were dropped on Dec 2). */
export const BILL_BACKFILL_CONGRESS = 119;

export interface BackfillCursor {
  congress: number;
  /** votes-done: Phase 1's stage; bills: a bill pass under way; bills-done: the pass finished. */
  stage: "votes-done" | "bills" | "bills-done" | string;
  offset: number;
  bills?: BillBackfillCursor;
}

export function votesDone(saved: BackfillCursor | null): boolean {
  return saved?.stage === "votes-done" || saved?.stage === "bills" || saved?.stage === "bills-done";
}

export async function runBackfill(ctx: JobContext): Promise<{ cursor?: unknown }> {
  const saved = (await latestBackfillCursor(ctx.sql)) as BackfillCursor | null;
  log("info", "backfill: starting", { saved: saved ? { congress: saved.congress, stage: saved.stage } : null, budget: ctx.budget.remaining });
  const save = async (cursor: BackfillCursor) => {
    if (ctx.saveCursor) await ctx.saveCursor(cursor);
  };
  await ctx.guard.checkpoint();

  if (!votesDone(saved)) {
    const index = indexFromData(await loadMembers(ctx));
    for (const congress of VOTE_BACKFILL_CONGRESSES) {
      await syncCongressVotes(ctx, congress, index, { beforeBatch: () => ctx.guard.checkpoint() });
    }
    await save({ congress: VOTE_BACKFILL_CONGRESSES.at(-1)!, stage: "votes-done", offset: 0 });
  } else {
    log("info", "backfill: votes already loaded; the 30-minute and nightly syncs keep them current");
  }

  const bills = resumeBillCursor(saved?.stage === "bills" ? saved.bills : null, BILL_BACKFILL_CONGRESS, ctx.now());
  const cursorFor = (b: BillBackfillCursor): BackfillCursor => ({ congress: b.congress, stage: b.done ? "bills-done" : "bills", offset: 0, bills: b });
  try {
    const { cursor } = await backfillBills(ctx, bills, {
      save: (b) => save(cursorFor(b)),
      apiOptions: { minIntervalMs: backfillPacing(JOB_QUOTAS.backfill.hourlyCap) },
    });
    return { cursor: cursorFor(cursor) };
  } catch (error) {
    throw sourceUnreachableStop(error);
  } finally {
    // Link whatever is loaded, even when the run stopped part way.
    try {
      await linkVotesToBills(ctx);
    } catch (error) {
      log("error", "linking votes to bills failed; the nightly run tries again", { error: error instanceof Error ? error.message : String(error) });
    }
  }
}

/**
 * A request Congress.gov never answered becomes a clean stop the hourly schedule resumes; anything
 * else is passed on unchanged. The cursor was saved after the last full page, so nothing is lost.
 */
export function sourceUnreachableStop(error: unknown): unknown {
  // Too many bills failed, every one of them for want of an answer: the same outage, bill by bill.
  const billsUnanswered = error instanceof TooManyBillFailuresError && error.noAnswer;
  if (!billsUnanswered && !isNoAnswerError(error)) return error;
  const message = error instanceof Error ? error.message : String(error);
  return new RunStoppedError("source_unreachable", `Congress.gov didn't answer (${message}); the next hourly run picks up where this one stopped`);
}
