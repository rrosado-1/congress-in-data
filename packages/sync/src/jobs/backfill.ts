/**
 * Backfill, run by hand (workflow_dispatch).
 *
 * Phase 1: members, then every House and Senate roll call of the 119th Congress, then the
 * House cross-check against Congress.gov. Vote files come from the House Clerk and senate.gov
 * (no API quota); the cross-check spends about two Congress.gov requests per House vote.
 * Unchanged source files are skipped, so a re-run is cheap and safe.
 * Phase 2 adds bills for the 118th and 117th Congresses, resuming from the cursor.
 */
import { latestBackfillCursor } from "../sync-runs.js";
import { log } from "../log.js";
import { indexFromData, loadMembers } from "../members.js";
import type { JobContext } from "./context.js";
import { syncCongressVotes } from "./votes.js";

export const BACKFILL_CONGRESSES = [119, 118, 117] as const;
export const VOTE_BACKFILL_CONGRESSES = [119] as const;

export interface BackfillCursor {
  congress: number;
  stage: string;
  offset: number;
}

export async function runBackfill(ctx: JobContext): Promise<{ cursor?: unknown }> {
  const saved = (await latestBackfillCursor(ctx.sql)) as BackfillCursor | null;
  log("info", "backfill: starting", { saved, budget: ctx.budget.remaining });
  const index = indexFromData(await loadMembers(ctx));
  for (const congress of VOTE_BACKFILL_CONGRESSES) await syncCongressVotes(ctx, congress, index);
  const cursor: BackfillCursor = { congress: VOTE_BACKFILL_CONGRESSES.at(-1)!, stage: "votes-done", offset: 0 };
  return { cursor };
}
