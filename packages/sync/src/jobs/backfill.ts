/**
 * Backfill, run by hand (workflow_dispatch). Resumable: it reads the newest backfill cursor
 * from sync_runs, spends at most the request budget (~4,500 of the 5,000/hour quota), saves
 * its cursor and stops cleanly. Order is newest first: 119th, then 118th, then 117th.
 *
 * Phase 1: votes for the 119th Congress (XML sources, no API quota).
 * Phase 2: bills for the 118th and 117th Congresses.
 */
import { latestBackfillCursor } from "../sync-runs.js";
import { log } from "../log.js";
import type { JobContext } from "./context.js";

export const BACKFILL_CONGRESSES = [119, 118, 117] as const;

export interface BackfillCursor {
  congress: number;
  /** Where within the congress to resume; shape is defined per data type in Phase 1 and 2. */
  stage: string;
  offset: number;
}

export async function runBackfill(ctx: JobContext): Promise<{ cursor?: unknown }> {
  const saved = (await latestBackfillCursor(ctx.sql)) as BackfillCursor | null;
  const cursor: BackfillCursor = saved ?? { congress: BACKFILL_CONGRESSES[0], stage: "votes", offset: 0 };
  log("info", "backfill: nothing to backfill yet (Phase 0 skeleton)", { cursor, budget: ctx.budget.remaining });
  return { cursor };
}
