/**
 * Incremental sync, every 30 minutes (cron at :07 and :37).
 *
 * Phase 1 (votes):
 *  - Senate: fetch the session's vote menu; fetch new vote numbers, and re-fetch votes from the last 3 days.
 *  - House: request roll{NNN}.xml from the Clerk until a 404; re-fetch the last 3 days.
 *  - Validate before commit (positions sum to official totals, every voter maps to a bioguide ID);
 *    replace each vote's member_votes in one transaction; quarantine failures.
 * Phase 2 (bills): /bill?fromDateTime={last success - 1h}, then item, actions, cosponsors (+ subjects).
 */
import { lastSuccess } from "../sync-runs.js";
import { log } from "../log.js";
import type { JobContext } from "./context.js";

export async function runIncremental(ctx: JobContext): Promise<{ cursor?: unknown }> {
  const previous = await lastSuccess(ctx.sql, "incremental");
  const since = previous ? new Date(previous.startedAt.getTime() - 60 * 60 * 1000) : null;
  log("info", "incremental: nothing to sync yet (Phase 0 skeleton)", { since: since?.toISOString() ?? null });
  return {};
}
