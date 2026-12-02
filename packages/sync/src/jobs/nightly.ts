/**
 * Nightly reconcile.
 *
 * Phase 1:
 *  - Members and party/caucus periods from congress-legislators.
 *  - Re-fetch the last 7 days of votes (both sessions during the week after a session boundary),
 *    and retry quarantined votes against the fresh member data, each at most
 *    MAX_QUARANTINE_RETRIES times (see jobs/votes.ts).
 *  - Cross-check House votes against Congress.gov /house-vote (totals by party, member positions);
 *    any mismatch quarantines the vote.
 * Phase 2: records the database size in the run summary, so growth toward the free 500 MB is visible,
 * and re-links every vote to the bills whose actions cite it, listing disagreements between a
 * vote file's bill and the actions', roll calls cited by actions but not stored, and votes naming
 * a bill that isn't stored (sync_runs.summary.vote_bill_links). Uses no Congress.gov requests.
 * Later phases: committees, /member?fromDateTime.
 */
import { databaseSizeBytes, formatMb } from "../guard.js";
import { linkVotesToBills } from "../bills/link.js";
import { failStaleRuns } from "../sync-runs.js";
import { log } from "../log.js";
import { indexFromData, loadMembers } from "../members.js";
import type { JobContext } from "./context.js";
import { reconcileVotes } from "./votes.js";

export async function runNightly(ctx: JobContext): Promise<{ cursor?: unknown }> {
  const abandoned = await failStaleRuns(ctx.sql);
  if (abandoned.length > 0) log("warn", "marked abandoned runs as failed", { ids: abandoned });
  // Measured first, so it's in the summary even if the run stops on its request budget later.
  const size = await databaseSizeBytes(ctx.sql);
  ctx.summary.database_size_bytes = size;
  log("info", "database size", { bytes: size, size: formatMb(size), limit: formatMb(ctx.guard.sizeLimitBytes) });
  const index = indexFromData(await loadMembers(ctx));
  try {
    await reconcileVotes(ctx, index);
  } catch (error) {
    // Link anyway: the links only read what's stored. The vote step's error is the run's error.
    await linkVotesToBills(ctx).catch((linkError: unknown) =>
      log("error", "linking votes to bills failed", { error: linkError instanceof Error ? linkError.message : String(linkError) }),
    );
    throw error;
  }
  await linkVotesToBills(ctx);
  return {};
}
